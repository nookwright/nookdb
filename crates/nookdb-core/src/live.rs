//! Reactive subsystem: recompute `live()` queries on matching commits.
//!
//! `LiveEngine::new` registers ONE `CommitObserver` on the database's
//! `Notifier` and spawns a single worker thread (`std::thread` +
//! `std::sync`, zero `unsafe`). `on_commit` only marks matching subs
//! dirty + wakes the worker (it runs on the committing thread and must
//! return fast). Only subscriptions on a collection the commit touched
//! are marked. The worker drains+dedupes the dirty set, recomputes each
//! via the authoritative `Collection` query path, and emits a JSON
//! envelope through `EmitSink` only when it differs from the last one
//! the subscription delivered, so a commit that leaves a query's result
//! unchanged emits nothing. A subscription is one of four [`LiveKind`]s:
//! the matching documents (`List`), the first match or `null` (`One`), or
//! the number of matches (`Count`, computed without shipping documents), or
//! the rows of an aggregation (`Aggregate`). Coalescing is the natural consequence of
//! draining the dirty set before recompute + the fresh MVCC read always
//! observing the latest committed state.
use std::collections::{BTreeSet, HashMap};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, Weak};
use std::thread::JoinHandle;

use serde_json::Value;

use crate::collection::Collection;
use crate::database::Database;
use crate::notify::{CommitEvent, CommitObserver, ObserverHandle};
use crate::schema::ir::SchemaIr;

/// Identifies one live subscription within a [`LiveEngine`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct SubId(u64);

/// The core ↔ binding emit boundary. `nookdb-napi`'s `TsfnSink`
/// implements this over a `ThreadsafeFunction`; core never sees `napi`.
pub trait EmitSink: Send + Sync {
    /// Delivers one envelope (`{"ok":true,"value":[…]}` or
    /// `{"ok":false,"error":"[kind] message"}`).
    ///
    /// Called on the single live worker thread; an implementation MUST be
    /// cheap and non-blocking — a blocking `emit` stalls delivery for every
    /// other subscription.
    fn emit(&self, envelope_json: &str);
    /// Returns `true` once the JS side has gone away; the worker then
    /// drops the subscription.
    fn is_closed(&self) -> bool;
}

/// What a live subscription computes, and so the shape of the `value` in
/// its envelopes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
#[non_exhaustive]
pub enum LiveKind {
    /// Every matching document, after sort / offset / limit: a JSON array.
    #[default]
    List,
    /// The first matching document after sort / offset, or `null`.
    One,
    /// The number of matching documents: a JSON number. Documents are
    /// only decoded when the filter cannot be answered from the index or
    /// the id alone.
    Count,
    /// The rows of an aggregation (see
    /// [`AggregateSpec`](crate::collection::AggregateSpec)): a JSON array.
    /// Registered with [`LiveEngine::register_aggregate`].
    Aggregate,
    /// Full-text search results (`[{doc, score}, …]`, best first). Emits
    /// only when the documents or their order change, not when only the
    /// scores move. Registered with [`LiveEngine::register_search`].
    Search,
}

impl LiveKind {
    /// Parses the wire name (`"list"`, `"one"`, `"count"`, `"aggregate"`,
    /// `"search"`).
    ///
    /// # Errors
    ///
    /// `NookError::InvalidArg` for any other name.
    pub fn parse(name: &str) -> Result<Self, crate::error::NookError> {
        match name {
            "list" => Ok(Self::List),
            "one" => Ok(Self::One),
            "count" => Ok(Self::Count),
            "aggregate" => Ok(Self::Aggregate),
            "search" => Ok(Self::Search),
            other => Err(crate::error::NookError::InvalidArg {
                msg: format!(
                    "unknown live query kind '{other}' (expected list, one, count, aggregate or search)"
                ),
            }),
        }
    }

    /// The wire name of this kind.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::List => "list",
            Self::One => "one",
            Self::Count => "count",
            Self::Aggregate => "aggregate",
            Self::Search => "search",
        }
    }
}

/// The query a subscription recomputes.
#[derive(Clone)]
struct LiveSpec {
    collection: String,
    kind: LiveKind,
    filter: Value,
    options: crate::query::QueryOptions,
    /// The collections whose commits can change the result: the queried
    /// one, plus the target of every included relation. Filled in by
    /// `register_spec`.
    watched: Vec<String>,
    /// The aggregation of a [`LiveKind::Aggregate`] subscription.
    aggregate: Option<Arc<crate::collection::AggregateSpec>>,
    /// Query text and options of a [`LiveKind::Search`] (its `filter`
    /// field is the search filter).
    search: Option<Arc<(String, crate::search::SearchOptions)>>,
}

/// The collections a query on `collection` reads: `collection` itself and,
/// unless the query is a count, the targets of the relations it includes.
fn watched_collections(
    schema: &SchemaIr,
    collection: &str,
    kind: LiveKind,
    include: &[String],
) -> Vec<String> {
    let mut out = vec![collection.to_string()];
    if kind == LiveKind::Count {
        return out;
    }
    if let Some(c) = schema.collection(collection) {
        for name in include {
            if let Some((_, r)) = c.relation(name) {
                if !out.contains(&r.collection) {
                    out.push(r.collection.clone());
                }
            }
        }
    }
    out
}

struct LiveSub {
    spec: LiveSpec,
    sink: Arc<dyn EmitSink>,
    dirty: bool,
    /// `false` while `register` is still computing the initial snapshot.
    /// The worker leaves such a sub alone (its dirty flag is kept), so no
    /// recompute is emitted ahead of the initial snapshot.
    ready: bool,
    /// What the last delivered envelope is compared by (the envelope
    /// itself, except for a search: see [`recompute_envelope`]). A
    /// recompute with an equal key is not emitted.
    last: Arc<str>,
}

struct LiveShared {
    db: Arc<Database>,
    schema: Arc<SchemaIr>,
    subs: Mutex<HashMap<u64, LiveSub>>,
    /// Set when any sub is dirty or on shutdown; pairs with `cv`.
    wake: Mutex<bool>,
    cv: Condvar,
    shutdown: AtomicBool,
    next_id: AtomicU64,
    /// Test-only seam: runs once right after `register` has computed the
    /// initial snapshot, to deterministically land a commit in that window.
    #[cfg(test)]
    after_initial_snapshot: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl LiveShared {
    fn wake_worker(&self) {
        *self
            .wake
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = true;
        self.cv.notify_one();
    }
}

/// The single registered observer. Holds a `Weak<LiveShared>` to break
/// the `Database → Notifier → observer → LiveShared → Database` cycle.
struct ReactiveObserver {
    shared: Weak<LiveShared>,
}

impl CommitObserver for ReactiveObserver {
    fn on_commit(&self, ev: &CommitEvent) {
        let Some(shared) = self.shared.upgrade() else {
            return;
        };
        let touched = ev.touched_collections();
        let mut any = false;
        if let Ok(mut subs) = shared.subs.lock() {
            for s in subs.values_mut() {
                if s.spec.watched.iter().any(|c| touched.contains(c.as_str())) {
                    s.dirty = true;
                    any = true;
                }
            }
        }
        if any {
            shared.wake_worker();
        }
    }
}

/// Owns the reactive worker + the observer registration. Drop joins
/// the worker and unregisters the observer (via the [`ObserverHandle`]).
pub struct LiveEngine {
    shared: Arc<LiveShared>,
    worker: Option<JoinHandle<()>>,
    _obs: ObserverHandle,
}

impl LiveEngine {
    /// Builds the engine, registers the reactive observer on `db`'s
    /// notifier, and spawns the worker.
    // `db`/`schema` are taken by owned `Arc` (not `&Arc`) on purpose:
    // this is the stable surface the NAPI binding
    // constructs from the opened DB + compiled IR and then *moves*
    // ownership of into the engine (the worker outlives the call).
    #[allow(clippy::needless_pass_by_value)]
    #[must_use]
    pub fn new(db: Arc<Database>, schema: Arc<SchemaIr>) -> Arc<Self> {
        let shared = Arc::new(LiveShared {
            db: db.clone(),
            schema,
            subs: Mutex::new(HashMap::new()),
            wake: Mutex::new(false),
            cv: Condvar::new(),
            shutdown: AtomicBool::new(false),
            next_id: AtomicU64::new(0),
            #[cfg(test)]
            after_initial_snapshot: Mutex::new(None),
        });
        let obs = db.add_observer(Arc::new(ReactiveObserver {
            shared: Arc::downgrade(&shared),
        }));
        let worker = {
            let shared = shared.clone();
            std::thread::spawn(move || worker_loop(&shared))
        };
        Arc::new(Self {
            shared,
            worker: Some(worker),
            _obs: obs,
        })
    }

    /// Registers a [`LiveKind::List`] live query. Same as
    /// [`register_kind`](Self::register_kind) with `LiveKind::List`.
    #[must_use]
    pub fn register(
        &self,
        collection: &str,
        filter: Value,
        options: crate::query::QueryOptions,
        sink: Arc<dyn EmitSink>,
    ) -> (SubId, String) {
        self.register_kind(collection, LiveKind::List, filter, options, sink)
    }

    /// Registers a live query of `kind`. Returns its id and the
    /// **synchronously computed** initial snapshot envelope (so `.value` is
    /// populated without waiting for the first commit).
    ///
    /// The subscription is inserted into the registry *before* the initial
    /// snapshot is computed, so a commit that lands while the snapshot is
    /// being computed marks it dirty instead of being missed. A commit is
    /// visible to reads before its observers run, so any commit whose
    /// notification preceded the insert is already in the snapshot. The
    /// sub stays "not ready" until the snapshot exists; if it was marked
    /// dirty meanwhile, the worker is woken to emit a fresh recompute.
    ///
    /// A [`LiveKind::Aggregate`] needs its aggregation and a
    /// [`LiveKind::Search`] its query: register them with
    /// [`register_aggregate`](Self::register_aggregate) and
    /// [`register_search`](Self::register_search) (here they get an error
    /// envelope).
    #[must_use]
    pub fn register_kind(
        &self,
        collection: &str,
        kind: LiveKind,
        filter: Value,
        options: crate::query::QueryOptions,
        sink: Arc<dyn EmitSink>,
    ) -> (SubId, String) {
        self.register_spec(
            LiveSpec {
                collection: collection.to_string(),
                kind,
                filter,
                options,
                watched: Vec::new(),
                aggregate: None,
                search: None,
            },
            sink,
        )
    }

    /// Registers a live aggregation ([`LiveKind::Aggregate`]): its value is
    /// the rows of `spec`, recomputed on every commit that touches
    /// `collection` and emitted only when they change. Returns the id and
    /// the initial snapshot envelope, as [`register_kind`](Self::register_kind).
    #[must_use]
    pub fn register_aggregate(
        &self,
        collection: &str,
        spec: crate::collection::AggregateSpec,
        sink: Arc<dyn EmitSink>,
    ) -> (SubId, String) {
        self.register_spec(
            LiveSpec {
                collection: collection.to_string(),
                kind: LiveKind::Aggregate,
                filter: Value::Null,
                options: crate::query::QueryOptions::default(),
                watched: Vec::new(),
                aggregate: Some(Arc::new(spec)),
                search: None,
            },
            sink,
        )
    }

    /// Registers a live full-text search ([`LiveKind::Search`]) for `query`
    /// with `options` (its `filter` included). Same contract as
    /// [`register_kind`](Self::register_kind).
    #[must_use]
    pub fn register_search(
        &self,
        collection: &str,
        query: String,
        options: crate::search::SearchOptions,
        sink: Arc<dyn EmitSink>,
    ) -> (SubId, String) {
        self.register_spec(
            LiveSpec {
                collection: collection.to_string(),
                kind: LiveKind::Search,
                filter: options.filter.clone(),
                options: crate::query::QueryOptions::default(),
                watched: Vec::new(),
                aggregate: None,
                search: Some(Arc::new((query, options))),
            },
            sink,
        )
    }

    fn register_spec(&self, spec: LiveSpec, sink: Arc<dyn EmitSink>) -> (SubId, String) {
        let id = self.shared.next_id.fetch_add(1, Ordering::Relaxed);
        let spec = LiveSpec {
            watched: watched_collections(
                &self.shared.schema,
                &spec.collection,
                spec.kind,
                &spec.options.include,
            ),
            ..spec
        };
        if let Ok(mut subs) = self.shared.subs.lock() {
            subs.insert(
                id,
                LiveSub {
                    spec: spec.clone(),
                    sink,
                    dirty: false,
                    ready: false,
                    last: Arc::from(""),
                },
            );
        }
        let (initial, key) = recompute_envelope(&self.shared, &spec);
        #[cfg(test)]
        self.run_after_initial_snapshot_hook();
        let mut wake = false;
        if let Ok(mut subs) = self.shared.subs.lock() {
            if let Some(sub) = subs.get_mut(&id) {
                sub.ready = true;
                sub.last = key;
                wake = sub.dirty;
            }
        }
        if wake {
            self.shared.wake_worker();
        }
        (SubId(id), initial)
    }

    #[cfg(test)]
    fn run_after_initial_snapshot_hook(&self) {
        let hook = self.shared.after_initial_snapshot.lock().unwrap().take();
        if let Some(hook) = hook {
            hook();
        }
    }

    /// Cancels a subscription; no further emissions for it.
    pub fn cancel(&self, sub: SubId) {
        if let Ok(mut subs) = self.shared.subs.lock() {
            subs.remove(&sub.0);
        }
    }
}

impl Drop for LiveEngine {
    fn drop(&mut self) {
        self.shared.shutdown.store(true, Ordering::SeqCst);
        self.shared.wake_worker();
        if let Some(j) = self.worker.take() {
            let _ = j.join();
        }
    }
}

/// Runs the query through the authoritative `Collection` path against a
/// fresh MVCC read and serialises the envelope: `value` is a JSON array
/// (`List`, `Aggregate`, `Search`), a document or `null` (`One`), or a
/// number (`Count`). Any error
/// becomes an `{"ok":false,"error":"[kind] message"}` envelope (the
/// `[kind]` convention shared with the NAPI error mapping).
///
/// Also returns the key the result is compared by to decide whether it
/// changed: the envelope itself, except for a search, whose key leaves the
/// scores out (see [`Collection::search_live`]).
fn recompute_envelope(shared: &LiveShared, spec: &LiveSpec) -> (String, Arc<str>) {
    let run = || -> Result<(String, Option<String>), crate::error::NookError> {
        let coll = Collection::new(&shared.db, &shared.schema, &spec.collection)?;
        let value = match spec.kind {
            LiveKind::List => coll.find_json_with(&spec.filter, &spec.options)?,
            LiveKind::One => coll
                .find_one_json_with(&spec.filter, &spec.options)?
                .unwrap_or_else(|| "null".to_string()),
            LiveKind::Count => coll.count_with(&spec.filter, &spec.options)?.to_string(),
            LiveKind::Aggregate => {
                let Some(agg) = spec.aggregate.as_ref() else {
                    return Err(crate::error::NookError::InvalidArg {
                        msg: "a live aggregate needs its aggregation; use register_aggregate"
                            .to_string(),
                    });
                };
                coll.aggregate_json(agg)?
            }
            LiveKind::Search => {
                let Some(search) = spec.search.as_deref() else {
                    return Err(crate::error::NookError::InvalidArg {
                        msg: "a live search needs a query".to_string(),
                    });
                };
                let (value, key) = coll.search_live(&search.0, &search.1)?;
                return Ok((value, Some(key)));
            }
        };
        Ok((value, None))
    };
    let envelope = match catch_unwind(AssertUnwindSafe(run)) {
        Ok(Ok((value, key))) => {
            let envelope = format!(r#"{{"ok":true,"value":{value}}}"#);
            let key = key.map_or_else(
                || Arc::from(envelope.as_str()),
                |k| Arc::from(format!("search:{k}")),
            );
            return (envelope, key);
        }
        Ok(Err(e)) => serde_json::json!({
            "ok": false,
            "error": format!("[{}] {}", e.kind().as_str(), e)
        })
        .to_string(),
        Err(_) => serde_json::json!({
            "ok": false,
            "error": "[storage] live recompute panicked"
        })
        .to_string(),
    };
    let key = Arc::from(envelope.as_str());
    (envelope, key)
}

/// One dirty subscription snapshotted for lock-free recompute.
type WorkItem = (u64, LiveSpec, Arc<dyn EmitSink>);

fn worker_loop(shared: &LiveShared) {
    loop {
        // Wait until woken (dirty sub or shutdown).
        {
            let mut woke = shared
                .wake
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            while !*woke && !shared.shutdown.load(Ordering::SeqCst) {
                woke = shared
                    .cv
                    .wait(woke)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
            }
            *woke = false;
        }
        if shared.shutdown.load(Ordering::SeqCst) {
            return;
        }
        // Snapshot the dirty subs' descriptors under a short lock, clear
        // their dirty flags (coalesce), then recompute lock-free.
        let work: Vec<WorkItem> = {
            let Ok(mut subs) = shared.subs.lock() else {
                continue;
            };
            subs.iter_mut()
                .filter(|(_, s)| s.dirty && s.ready)
                .map(|(id, s)| {
                    s.dirty = false;
                    (*id, s.spec.clone(), s.sink.clone())
                })
                .collect()
        };
        let mut dead: BTreeSet<u64> = BTreeSet::new();
        for (id, spec, sink) in work {
            if sink.is_closed() {
                dead.insert(id);
                continue;
            }
            // Skip if cancelled between snapshot and now.
            if shared.subs.lock().map_or(true, |s| !s.contains_key(&id)) {
                continue;
            }
            let (env, key) = recompute_envelope(shared, &spec);
            // Deliver only a changed result. This worker is the only writer
            // of `last` once a sub is ready, so the comparison is not racy.
            let changed = shared.subs.lock().is_ok_and(|mut subs| {
                subs.get_mut(&id).is_some_and(|s| {
                    if s.last == key {
                        false
                    } else {
                        s.last = key;
                        true
                    }
                })
            });
            if changed {
                sink.emit(&env);
            }
        }
        if !dead.is_empty() {
            if let Ok(mut subs) = shared.subs.lock() {
                for id in dead {
                    subs.remove(&id);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::Database;
    use crate::schema::ir::SchemaIr;
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    fn setup() -> (Arc<Database>, Arc<SchemaIr>) {
        let db = Arc::new(Database::open_in_memory().unwrap());
        let ir = Arc::new(
            SchemaIr::compile(
                r#"{"u":{"idField":"id","fields":[
                  {"name":"id","type":"id"},
                  {"name":"role","type":"enum","variants":["admin","user"]},
                  {"name":"n","type":"number","optional":true}],
                  "indexes":[{"field":"role","unique":false}]}}"#,
            )
            .unwrap(),
        );
        (db, ir)
    }

    /// Test sink: records every emitted envelope string.
    #[derive(Default)]
    struct VecSink(Mutex<Vec<String>>);
    impl EmitSink for VecSink {
        fn emit(&self, envelope_json: &str) {
            self.0.lock().unwrap().push(envelope_json.to_string());
        }
        fn is_closed(&self) -> bool {
            false
        }
    }

    fn wait_until<F: Fn() -> bool>(f: F) {
        let start = Instant::now();
        while !f() {
            assert!(
                start.elapsed() < Duration::from_secs(5),
                "live emission timed out"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    fn insert(db: &Database, ir: &SchemaIr, doc: &serde_json::Value) {
        crate::collection::Collection::new(db, ir, "u")
            .unwrap()
            .insert(doc)
            .unwrap();
    }

    #[test]
    fn register_returns_initial_snapshot_then_emits_on_matching_commit() {
        let (db, ir) = setup();
        insert(&db, &ir, &serde_json::json!({"id":"1","role":"admin"}));
        let engine = LiveEngine::new(db.clone(), ir.clone());
        let sink = Arc::new(VecSink::default());
        let (_sub, initial) = engine.register(
            "u",
            serde_json::json!({"role":"admin"}),
            crate::query::QueryOptions::default(),
            sink.clone(),
        );
        assert!(initial.contains("\"ok\":true"));
        assert!(
            initial.contains("\"1\""),
            "initial snapshot has the existing admin"
        );

        insert(&db, &ir, &serde_json::json!({"id":"2","role":"admin"}));
        wait_until(|| !sink.0.lock().unwrap().is_empty());
        let last = sink.0.lock().unwrap().last().unwrap().clone();
        assert!(last.contains("\"ok\":true") && last.contains("\"2\""));
    }

    #[test]
    fn a_commit_landing_while_register_computes_the_snapshot_is_not_lost() {
        let (db, ir) = setup();
        let engine = LiveEngine::new(db.clone(), ir.clone());
        *engine.shared.after_initial_snapshot.lock().unwrap() = Some(Box::new(move || {
            insert(&db, &ir, &serde_json::json!({"id":"late","role":"admin"}));
        }));
        let sink = Arc::new(VecSink::default());
        let (_sub, initial) = engine.register(
            "u",
            serde_json::json!({"role":"admin"}),
            crate::query::QueryOptions::default(),
            sink.clone(),
        );
        assert!(
            !initial.contains("\"late\""),
            "the hook commits after the initial snapshot was taken"
        );
        // Without any further commit, the subscription must still converge
        // on the state that includes the racing write.
        wait_until(|| {
            sink.0
                .lock()
                .unwrap()
                .last()
                .is_some_and(|s| s.contains("\"late\""))
        });
    }

    fn ids_of_last(sink: &VecSink) -> Option<Vec<String>> {
        let last = sink.0.lock().unwrap().last().cloned()?;
        let v: serde_json::Value = serde_json::from_str(&last).ok()?;
        let mut ids: Vec<String> = v["value"]
            .as_array()?
            .iter()
            .map(|d| d["id"].as_str().unwrap().to_string())
            .collect();
        ids.sort();
        Some(ids)
    }

    #[test]
    fn live_queries_refresh_after_restore() {
        let (db, ir) = setup();
        let d = tempfile::tempdir().unwrap();
        // Backup source: two admins.
        let src = Database::open_in_memory().unwrap();
        insert(&src, &ir, &serde_json::json!({"id":"r1","role":"admin"}));
        insert(&src, &ir, &serde_json::json!({"id":"r2","role":"admin"}));
        crate::index::sync_indexes(&src, &ir).unwrap();
        let snap = d.path().join("snap.nbkp");
        crate::backup::backup_to_path(&src, &snap, None).unwrap();

        // Target: one pre-existing doc that the overwrite removes.
        crate::index::sync_indexes(&db, &ir).unwrap();
        insert(&db, &ir, &serde_json::json!({"id":"old","role":"admin"}));
        let engine = LiveEngine::new(db.clone(), ir.clone());
        let all = Arc::new(VecSink::default());
        let admins = Arc::new(VecSink::default());
        let (_a, _) = engine.register(
            "u",
            serde_json::json!({}),
            crate::query::QueryOptions::default(),
            all.clone(),
        );
        // `role` is indexed: this query goes through the index, which the
        // restore empties and the index sync then rebuilds.
        let (_b, _) = engine.register(
            "u",
            serde_json::json!({"role":"admin"}),
            crate::query::QueryOptions::default(),
            admins.clone(),
        );

        crate::backup::restore_from_path(
            &db,
            &snap,
            crate::backup::RestoreOptions {
                allow_overwrite: true,
                ..Default::default()
            },
        )
        .unwrap();
        crate::index::sync_indexes(&db, &ir).unwrap();

        let want = Some(vec!["r1".to_string(), "r2".to_string()]);
        wait_until(|| ids_of_last(&all) == want);
        wait_until(|| ids_of_last(&admins) == want);
    }

    #[test]
    fn indexed_live_query_never_shows_an_empty_result_after_a_schema_aware_restore() {
        let (db, ir) = setup();
        let d = tempfile::tempdir().unwrap();
        let src = Database::open_in_memory().unwrap();
        insert(&src, &ir, &serde_json::json!({"id":"r1","role":"admin"}));
        insert(&src, &ir, &serde_json::json!({"id":"r2","role":"admin"}));
        let snap = d.path().join("snap.nbkp");
        crate::backup::backup_to_path(&src, &snap, None).unwrap();

        crate::index::sync_indexes(&db, &ir).unwrap();
        insert(&db, &ir, &serde_json::json!({"id":"old","role":"admin"}));
        let engine = LiveEngine::new(db.clone(), ir.clone());
        let admins = Arc::new(VecSink::default());
        let (_b, _) = engine.register(
            "u",
            serde_json::json!({"role":"admin"}),
            crate::query::QueryOptions::default(),
            admins.clone(),
        );

        // The indexes are rebuilt in the restore's own transaction, so the
        // first recompute after it already reads the rebuilt index.
        crate::backup::restore_from_path_with_schema(
            &db,
            &snap,
            crate::backup::RestoreOptions {
                allow_overwrite: true,
                ..Default::default()
            },
            Some(&ir),
        )
        .unwrap();

        let want = Some(vec!["r1".to_string(), "r2".to_string()]);
        wait_until(|| !admins.0.lock().unwrap().is_empty());
        let emitted = admins.0.lock().unwrap().clone();
        let first: serde_json::Value = serde_json::from_str(&emitted[0]).unwrap();
        let mut ids: Vec<String> = first["value"]
            .as_array()
            .unwrap()
            .iter()
            .map(|d| d["id"].as_str().unwrap().to_string())
            .collect();
        ids.sort();
        assert_eq!(Some(ids), want, "first emission after restore: {emitted:?}");
    }

    #[test]
    fn register_with_options_sorts_and_limits_initial_and_recompute() {
        let (db, ir) = setup();
        for (id, n) in [("a", 3), ("b", 1), ("c", 2)] {
            insert(
                &db,
                &ir,
                &serde_json::json!({"id": id, "role": "user", "n": n}),
            );
        }
        let engine = LiveEngine::new(db.clone(), ir.clone());
        let sink = Arc::new(VecSink::default());
        let opts =
            crate::query::QueryOptions::parse(Some(r#"{"sort":[["n","asc"]],"limit":2}"#)).unwrap();
        let (_sub, initial) =
            engine.register("u", serde_json::json!({"role":"user"}), opts, sink.clone());
        let v: serde_json::Value = serde_json::from_str(&initial).unwrap();
        let ids: Vec<_> = v["value"]
            .as_array()
            .unwrap()
            .iter()
            .map(|d| d["id"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(ids, vec!["b", "c"]);

        insert(&db, &ir, &serde_json::json!({"id":"d","role":"user","n":0}));
        wait_until(|| !sink.0.lock().unwrap().is_empty());
        let last = sink.0.lock().unwrap().last().unwrap().clone();
        let last_v: serde_json::Value = serde_json::from_str(&last).unwrap();
        let last_ids: Vec<_> = last_v["value"]
            .as_array()
            .unwrap()
            .iter()
            .map(|d| d["id"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(last_ids, vec!["d", "b"]);
    }

    #[test]
    fn a_commit_to_an_unrelated_collection_does_not_emit() {
        let (db, ir) = setup();
        let engine = LiveEngine::new(db.clone(), ir);
        let sink = Arc::new(VecSink::default());
        let (_s, _i) = engine.register(
            "u",
            serde_json::json!({}),
            crate::query::QueryOptions::default(),
            sink.clone(),
        );
        // write to a different collection through the bytes API
        db.write(|tx| tx.put("other", b"x", b"y")).unwrap();
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(sink.0.lock().unwrap().len(), 0);
    }

    #[test]
    fn a_commit_that_leaves_the_result_unchanged_does_not_emit() {
        let (db, ir) = setup();
        insert(&db, &ir, &serde_json::json!({"id":"a1","role":"admin"}));
        let engine = LiveEngine::new(db.clone(), ir.clone());
        let sink = Arc::new(VecSink::default());
        let (_s, _i) = engine.register(
            "u",
            serde_json::json!({"role":"admin"}),
            crate::query::QueryOptions::default(),
            sink.clone(),
        );
        // Same collection, but no admin changes: the result is unchanged.
        insert(&db, &ir, &serde_json::json!({"id":"u1","role":"user"}));
        // A later change that does alter the result is still delivered, and
        // is the first emission.
        insert(&db, &ir, &serde_json::json!({"id":"a2","role":"admin"}));
        wait_until(|| !sink.0.lock().unwrap().is_empty());
        std::thread::sleep(Duration::from_millis(50));
        let got = sink.0.lock().unwrap().clone();
        assert_eq!(got.len(), 1, "only the changed result is emitted: {got:?}");
        assert!(got[0].contains("\"a2\""));
    }

    #[test]
    fn a_matching_document_outside_a_limited_result_does_not_emit() {
        let (db, ir) = setup();
        insert(
            &db,
            &ir,
            &serde_json::json!({"id":"low","role":"user","n":1}),
        );
        let engine = LiveEngine::new(db.clone(), ir.clone());
        let sink = Arc::new(VecSink::default());
        let opts =
            crate::query::QueryOptions::parse(Some(r#"{"sort":[["n","asc"]],"limit":1}"#)).unwrap();
        let (_s, _i) = engine.register("u", serde_json::json!({}), opts, sink.clone());
        // Matches the filter but sorts after the limit: result unchanged.
        insert(
            &db,
            &ir,
            &serde_json::json!({"id":"high","role":"user","n":9}),
        );
        // Sorts first: the result changes.
        insert(
            &db,
            &ir,
            &serde_json::json!({"id":"lowest","role":"user","n":0}),
        );
        wait_until(|| !sink.0.lock().unwrap().is_empty());
        std::thread::sleep(Duration::from_millis(50));
        let got = sink.0.lock().unwrap().clone();
        assert_eq!(got.len(), 1, "{got:?}");
        assert!(got[0].contains("\"lowest\"") && !got[0].contains("\"high\""));
    }

    #[test]
    fn cancel_stops_further_emissions() {
        let (db, ir) = setup();
        let engine = LiveEngine::new(db.clone(), ir.clone());
        let sink = Arc::new(VecSink::default());
        let (sub, _i) = engine.register(
            "u",
            serde_json::json!({}),
            crate::query::QueryOptions::default(),
            sink.clone(),
        );
        engine.cancel(sub);
        insert(&db, &ir, &serde_json::json!({"id":"9","role":"user"}));
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(sink.0.lock().unwrap().len(), 0, "no emission after cancel");
    }

    #[test]
    fn rapid_commits_coalesce_to_a_snapshot_with_the_final_state() {
        let (db, ir) = setup();
        let engine = LiveEngine::new(db.clone(), ir.clone());
        let sink = Arc::new(VecSink::default());
        let (_s, _i) = engine.register(
            "u",
            serde_json::json!({}),
            crate::query::QueryOptions::default(),
            sink.clone(),
        );
        for i in 0..20 {
            insert(
                &db,
                &ir,
                &serde_json::json!({"id":format!("{i}"),"role":"user"}),
            );
        }
        wait_until(|| {
            sink.0
                .lock()
                .unwrap()
                .last()
                .is_some_and(|s| s.contains("\"19\""))
        });
        let emissions = sink.0.lock().unwrap().len();
        assert!(emissions <= 20, "coalesced: fewer emissions than commits");
        assert!(emissions >= 1);
        // Non-vacuous final-state check: the last envelope must be a
        // successful snapshot containing every inserted id "0".."19".
        // This proves the "fresh MVCC read sees the latest committed state"
        // guarantee without any timing dependence (wait_until already
        // ensured "19" is present before we reach this point).
        let last = sink.0.lock().unwrap().last().unwrap().clone();
        assert!(
            last.contains("\"ok\":true"),
            "final emission is a snapshot, not an error"
        );
        for i in 0..20 {
            assert!(
                last.contains(&format!("\"{i}\"")),
                "final coalesced snapshot must contain id {i} (saw: {last})"
            );
        }
    }

    fn value_of(envelope: &str) -> serde_json::Value {
        let v: serde_json::Value = serde_json::from_str(envelope).unwrap();
        assert_eq!(v["ok"], true, "not a snapshot: {envelope}");
        v["value"].clone()
    }

    fn last_value(sink: &VecSink) -> Option<serde_json::Value> {
        sink.0.lock().unwrap().last().map(|s| value_of(s))
    }

    #[test]
    fn live_kind_parses_its_wire_names_and_rejects_others() {
        for kind in [LiveKind::List, LiveKind::One, LiveKind::Count] {
            assert_eq!(LiveKind::parse(kind.as_str()).unwrap(), kind);
        }
        let err = LiveKind::parse("many").unwrap_err();
        assert_eq!(err.kind().as_str(), "invalid_arg");
    }

    #[test]
    fn a_one_subscription_tracks_the_first_match_and_becomes_null_on_delete() {
        let (db, ir) = setup();
        insert(&db, &ir, &serde_json::json!({"id":"a","role":"admin"}));
        let engine = LiveEngine::new(db.clone(), ir.clone());
        let sink = Arc::new(VecSink::default());
        let (_s, initial) = engine.register_kind(
            "u",
            LiveKind::One,
            serde_json::json!({"id":"a"}),
            crate::query::QueryOptions::default(),
            sink.clone(),
        );
        assert_eq!(value_of(&initial)["role"], "admin");

        crate::collection::Collection::new(&db, &ir, "u")
            .unwrap()
            .delete(&serde_json::json!({"id":"a"}))
            .unwrap();
        wait_until(|| last_value(&sink) == Some(serde_json::Value::Null));
    }

    #[test]
    fn a_one_subscription_honors_sort_and_ignores_changes_behind_the_first_match() {
        let (db, ir) = setup();
        insert(&db, &ir, &serde_json::json!({"id":"b","role":"user","n":2}));
        let engine = LiveEngine::new(db.clone(), ir.clone());
        let sink = Arc::new(VecSink::default());
        let opts = crate::query::QueryOptions::parse(Some(r#"{"sort":[["n","asc"]]}"#)).unwrap();
        let (_s, initial) = engine.register_kind(
            "u",
            LiveKind::One,
            serde_json::json!({}),
            opts,
            sink.clone(),
        );
        assert_eq!(value_of(&initial)["id"], "b");
        // Sorts after the current first match: the result is unchanged.
        insert(&db, &ir, &serde_json::json!({"id":"c","role":"user","n":5}));
        // Sorts first: the result changes.
        insert(&db, &ir, &serde_json::json!({"id":"a","role":"user","n":1}));
        wait_until(|| !sink.0.lock().unwrap().is_empty());
        std::thread::sleep(Duration::from_millis(50));
        let got = sink.0.lock().unwrap().clone();
        assert_eq!(got.len(), 1, "{got:?}");
        assert_eq!(value_of(&got[0])["id"], "a");
    }

    #[test]
    fn a_one_subscription_with_no_match_starts_as_null() {
        let (db, ir) = setup();
        let engine = LiveEngine::new(db.clone(), ir.clone());
        let sink = Arc::new(VecSink::default());
        let (_s, initial) = engine.register_kind(
            "u",
            LiveKind::One,
            serde_json::json!({"id":"missing"}),
            crate::query::QueryOptions::default(),
            sink.clone(),
        );
        assert_eq!(value_of(&initial), serde_json::Value::Null);
        insert(&db, &ir, &serde_json::json!({"id":"missing","role":"user"}));
        wait_until(|| last_value(&sink).is_some_and(|v| v["id"] == "missing"));
    }

    #[test]
    fn a_count_subscription_emits_a_number_only_when_the_count_changes() {
        let (db, ir) = setup();
        crate::index::sync_indexes(&db, &ir).unwrap();
        insert(&db, &ir, &serde_json::json!({"id":"a1","role":"admin"}));
        let engine = LiveEngine::new(db.clone(), ir.clone());
        let sink = Arc::new(VecSink::default());
        let (_s, initial) = engine.register_kind(
            "u",
            LiveKind::Count,
            serde_json::json!({"role":"admin"}),
            crate::query::QueryOptions::default(),
            sink.clone(),
        );
        assert_eq!(initial, r#"{"ok":true,"value":1}"#);
        // Same collection, count unchanged.
        insert(&db, &ir, &serde_json::json!({"id":"u1","role":"user"}));
        // An admin's other field changes: still one admin.
        crate::collection::Collection::new(&db, &ir, "u")
            .unwrap()
            .update(
                &serde_json::json!({"id":"a1"}),
                &serde_json::json!({"$set":{"n":4}}),
            )
            .unwrap();
        insert(&db, &ir, &serde_json::json!({"id":"a2","role":"admin"}));
        wait_until(|| !sink.0.lock().unwrap().is_empty());
        std::thread::sleep(Duration::from_millis(50));
        let got = sink.0.lock().unwrap().clone();
        assert_eq!(got, vec![r#"{"ok":true,"value":2}"#.to_string()]);
    }

    #[test]
    fn an_aggregate_subscription_emits_rows_only_when_they_change() {
        let (db, ir) = setup();
        crate::index::sync_indexes(&db, &ir).unwrap();
        insert(
            &db,
            &ir,
            &serde_json::json!({"id":"a1","role":"admin","n":2}),
        );
        let engine = LiveEngine::new(db.clone(), ir.clone());
        let sink = Arc::new(VecSink::default());
        let spec = crate::collection::AggregateSpec::parse(
            serde_json::json!({"role":"admin"}),
            Some(r#"{"groupBy":"role","count":true,"sum":"n"}"#),
        )
        .unwrap();
        let (_s, initial) = engine.register_aggregate("u", spec, sink.clone());
        assert_eq!(
            initial,
            r#"{"ok":true,"value":[{"count":1,"role":"admin","sum":{"n":2}}]}"#
        );
        // Outside the filter: the rows do not change.
        insert(
            &db,
            &ir,
            &serde_json::json!({"id":"u1","role":"user","n":9}),
        );
        insert(&db, &ir, &serde_json::json!({"id":"a2","role":"admin"}));
        wait_until(|| !sink.0.lock().unwrap().is_empty());
        std::thread::sleep(Duration::from_millis(50));
        let got = sink.0.lock().unwrap().clone();
        assert_eq!(
            got,
            vec![r#"{"ok":true,"value":[{"count":2,"role":"admin","sum":{"n":2}}]}"#.to_string()]
        );
    }

    #[test]
    fn an_invalid_aggregate_subscription_reports_the_error() {
        let (db, ir) = setup();
        let engine = LiveEngine::new(db, ir);
        let spec = crate::collection::AggregateSpec::parse(
            serde_json::json!({}),
            Some(r#"{"sum":"role"}"#),
        )
        .unwrap();
        let (_s, initial) = engine.register_aggregate("u", spec, Arc::new(VecSink::default()));
        assert!(initial.contains(r#""ok":false"#), "{initial}");
        assert!(initial.contains("[schema]"), "{initial}");
    }

    #[test]
    fn a_count_subscription_does_not_decode_documents() {
        let (db, ir) = setup();
        let engine = LiveEngine::new(db.clone(), ir.clone());
        let count = Arc::new(VecSink::default());
        let (_c, initial) = engine.register_kind(
            "u",
            LiveKind::Count,
            serde_json::json!({}),
            crate::query::QueryOptions::default(),
            count.clone(),
        );
        assert_eq!(value_of(&initial), 0);
        // A stored value that is not a document at all: a query that has to
        // decode it fails, so a count that succeeds never decoded it.
        db.write(|tx| tx.put("u", b"raw", b"not json")).unwrap();
        assert!(crate::collection::Collection::new(&db, &ir, "u")
            .unwrap()
            .find(&serde_json::json!({"n": 1}))
            .is_err());
        wait_until(|| last_value(&count) == Some(serde_json::json!(1)));
    }

    proptest::proptest! {
        #![proptest_config(proptest::prelude::ProptestConfig::with_cases(24))]
        #[test]
        fn emitted_snapshot_equals_one_shot_find(
            ops in proptest::collection::vec((0u32..8, proptest::bool::ANY), 1..16)
        ) {
            let (db, ir) = setup();
            let engine = LiveEngine::new(db.clone(), ir.clone());
            let sink = Arc::new(VecSink::default());
            let (_s, _i) = engine.register("u", serde_json::json!({"role":"admin"}), crate::query::QueryOptions::default(), sink.clone());

            for (n, is_admin) in &ops {
                let role = if *is_admin { "admin" } else { "user" };
                let _ = crate::collection::Collection::new(&db, &ir, "u").unwrap()
                    .insert(&serde_json::json!({"id": format!("{n}"), "role": role}));
            }

            // Authoritative one-shot result over the final state.
            let want = crate::collection::Collection::new(&db, &ir, "u").unwrap()
                .find(&serde_json::json!({"role":"admin"})).unwrap();
            let want_ids: std::collections::BTreeSet<String> = want.iter()
                .map(|d| d["id"].as_str().unwrap().to_string()).collect();

            // The LAST emitted snapshot (coalesced) must equal `want`.
            wait_until(|| {
                sink.0.lock().unwrap().last().map_or(want_ids.is_empty(), |s| {
                    serde_json::from_str::<serde_json::Value>(s).ok()
                        .and_then(|v| v.get("value").cloned())
                        .is_some_and(|val| {
                            let got: std::collections::BTreeSet<String> = val.as_array().unwrap()
                                .iter().map(|d| d["id"].as_str().unwrap().to_string()).collect();
                            got == want_ids
                        })
                })
            });

            let last = sink.0.lock().unwrap().last().cloned();
            let emitted_ids: std::collections::BTreeSet<String> = last.map_or_else(
                std::collections::BTreeSet::new,
                |s| {
                    serde_json::from_str::<serde_json::Value>(&s).unwrap()["value"]
                        .as_array().unwrap().iter()
                        .map(|d| d["id"].as_str().unwrap().to_string()).collect()
                },
            );
            proptest::prop_assert_eq!(emitted_ids, want_ids);
        }
    }
}
