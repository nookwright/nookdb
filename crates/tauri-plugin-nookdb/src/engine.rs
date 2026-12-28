//! The plugin's database host, independent of Tauri.
//!
//! [`Engine`] owns the one database the app opens, the open transactions,
//! the live subscriptions and the commit watchers of every connected
//! webview. The Tauri commands in `commands.rs` are thin wrappers around
//! its methods: they resolve the caller's [`Access`] from the ACL scopes and
//! run each method on the blocking thread pool. Every method is
//! synchronous and may block on storage.
//!
//! ## Connections
//!
//! `connectNook` in a webview calls [`Engine::open`], which opens the
//! database on first use (later connections share it; their schema must
//! match) and returns a connection id. Transactions, live subscriptions and
//! commit watchers belong to a connection and to the webview (`owner`, its
//! label) that made it: another webview cannot use them, and they are
//! released by [`Engine::close`], or for every connection of a webview by
//! [`Engine::release_owner`] when the page reloads or the window goes away.
//! The database itself stays open until [`Engine::shutdown`] (app exit).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};

use nookdb_core::collection::{AggregateSpec, Collection};
use nookdb_core::index::sync_indexes;
use nookdb_core::live::{EmitSink, LiveEngine, LiveKind, SubId};
use nookdb_core::migrate::{is_reserved_collection, Runner};
use nookdb_core::query::QueryOptions;
use nookdb_core::relations::verify_references;
use nookdb_core::schema::ir::{OnDelete, SchemaIr};
use nookdb_core::search::SearchOptions;
use nookdb_core::{
    backup_to_path, restore_from_path_with_schema, CommitEvent, CommitObserver, Database,
    NookError, ObserverHandle, RestoreOptions,
};
use serde::{Deserialize, Serialize};

use crate::access::Access;
use crate::error::{Error, Result};
use crate::session::{OpOutcome, PendingOp, TxSession};
use crate::wire::{
    outcome_json, page_json, parse_docs, parse_json_doc, parse_json_filter, parse_ops, to_json,
    OpenOptions, UndoStateWire,
};

/// The spelling that opens an in-memory database instead of a file.
pub const MEMORY_PATH: &str = ":memory:";

/// The most connections one webview may hold open at once.
pub const MAX_CONNECTIONS_PER_WEBVIEW: usize = 64;

/// The most transactions one webview may hold open at once. Each open
/// transaction keeps its writes in memory until it commits.
pub const MAX_TRANSACTIONS_PER_WEBVIEW: usize = 64;

/// The most live subscriptions one webview may hold at once. Each one is
/// recomputed after every commit that touches its collection.
pub const MAX_SUBSCRIPTIONS_PER_WEBVIEW: usize = 4096;

/// The most change log entries one `change_log_read` returns. A larger
/// `limit` is lowered to it; the page's `next` cursor reads on from there.
pub const MAX_CHANGE_LOG_PAGE: usize = 10_000;

/// Delivers one message to a webview. Returns `false` when it can no longer
/// be delivered (the webview went away); the subscription is then dropped.
pub type Emit = Box<dyn Fn(&str) -> bool + Send + Sync>;

/// Where the database lives.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DbLocation {
    /// A file (created if missing, parent directories included).
    File(PathBuf),
    /// A new in-memory database, discarded at app exit.
    Memory,
}

impl DbLocation {
    fn open(&self) -> Result<Database> {
        Ok(match self {
            Self::Memory => Database::open_in_memory()?,
            Self::File(path) => {
                if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
                    std::fs::create_dir_all(dir).map_err(NookError::from)?;
                }
                Database::open(path)?
            }
        })
    }
}

/// What [`Engine::open`] returns to the webview.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenInfo {
    /// The connection id to pass to connection-bound commands.
    pub connection: u64,
    /// `true` when the change log is recorded.
    pub change_log: bool,
    /// The undo state at connection time.
    pub undo_state: UndoStateWire,
}

/// A live subscription's id and first snapshot envelope.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveRegistration {
    pub subscription_id: String,
    pub initial_json: String,
}

/// The migration ledger.
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrateStatus {
    pub current_version: u32,
    pub applied_count: usize,
}

/// Backup statistics.
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupStats {
    pub entry_count: u64,
    pub bytes_written: u64,
}

/// Restore statistics.
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreStats {
    pub entry_count: u64,
    pub bytes_read: u64,
}

/// Options of `db.restore(path, opts)`.
#[derive(Debug, Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreOpts {
    #[serde(default)]
    pub allow_overwrite: bool,
    #[serde(default)]
    pub skip_schema_check: bool,
}

/// The open database.
struct OpenDb {
    db: Arc<Database>,
    schema: Arc<SchemaIr>,
    live: Arc<LiveEngine>,
    options: OpenOptions,
}

struct Conn {
    owner: String,
    watch: Option<ObserverHandle>,
}

pub(crate) struct TxEntry {
    conn: u64,
    owner: String,
    session: Arc<Mutex<TxSession>>,
}

struct SubEntry {
    conn: u64,
    owner: String,
    sub: SubId,
    sink: Arc<Sink>,
}

#[derive(Default)]
struct Registry {
    open: Option<OpenDb>,
    conns: HashMap<u64, Conn>,
    subs: HashMap<String, SubEntry>,
    next_id: u64,
}

impl Registry {
    const fn mint(&mut self) -> u64 {
        self.next_id += 1;
        self.next_id
    }

    fn open_db(&self) -> Result<&OpenDb> {
        self.open.as_ref().ok_or_else(not_open)
    }

    fn owned_conns(&self, owner: &str) -> usize {
        self.conns.values().filter(|c| c.owner == owner).count()
    }

    fn owned_subs(&self, owner: &str) -> usize {
        self.subs.values().filter(|s| s.owner == owner).count()
    }

    fn check_conn(&self, owner: &str, conn: u64) -> Result<()> {
        match self.conns.get(&conn) {
            Some(c) if c.owner == owner => Ok(()),
            _ => Err(Error::Nook(NookError::Closed)),
        }
    }
}

/// What a connection held, released outside the registry lock.
#[derive(Default)]
struct Released {
    subs: Vec<SubEntry>,
    watches: Vec<ObserverHandle>,
    txs: Vec<TxEntry>,
}

impl Released {
    fn finish(self, live: Option<&LiveEngine>) {
        for s in self.subs {
            s.sink.mark_closed();
            if let Some(engine) = live {
                engine.cancel(s.sub);
            }
        }
        drop(self.watches);
        for t in self.txs {
            if let Ok(mut s) = t.session.lock() {
                s.ended = true;
            }
        }
    }
}

/// [`EmitSink`] over an [`Emit`] function, with cooperative cancel.
struct Sink {
    emit: Emit,
    closed: AtomicBool,
}

impl Sink {
    fn new(emit: Emit) -> Self {
        Self {
            emit,
            closed: AtomicBool::new(false),
        }
    }

    fn mark_closed(&self) {
        self.closed.store(true, Ordering::SeqCst);
    }
}

impl EmitSink for Sink {
    fn emit(&self, envelope_json: &str) {
        if self.closed.load(Ordering::SeqCst) {
            return;
        }
        if !(self.emit)(envelope_json) {
            self.mark_closed();
        }
    }

    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }
}

/// Sends the undo state to a webview after every commit.
struct CommitPing {
    db: Weak<Database>,
    emit: Emit,
}

impl CommitObserver for CommitPing {
    fn on_commit(&self, _ev: &CommitEvent) {
        let state = self
            .db
            .upgrade()
            .map(|db| UndoStateWire::from(db.undo_state()))
            .unwrap_or_default();
        let json = serde_json::to_string(&state).unwrap_or_default();
        let _ = (self.emit)(&json);
    }
}

/// Fails with `[invalid_arg]` when a webview already holds `max` of
/// `what`.
fn check_quota(what: &str, held: usize, max: usize) -> Result<()> {
    if held >= max {
        return Err(Error::invalid(format!(
            "too many open {what} for this window (at most {max})"
        )));
    }
    Ok(())
}

const fn not_open() -> Error {
    Error::Nook(NookError::Closed)
}

fn unknown_tx() -> Error {
    Error::transaction("unknown tx handle (already committed/rolled back?)")
}

/// The database host. See the [module docs](self).
pub struct Engine {
    location: DbLocation,
    pinned: Option<Arc<SchemaIr>>,
    reg: Mutex<Registry>,
    // Lock after reg, never across session work or storage I/O. Mobile
    // suspension needs only this map, even during a slow database open.
    txs: Mutex<HashMap<u64, TxEntry>>,
}

impl Engine {
    /// A host for the database at `location`. With `pinned`, a webview may
    /// only open the database with a schema of the same hash.
    #[must_use]
    pub fn new(location: DbLocation, pinned: Option<SchemaIr>) -> Self {
        Self {
            location,
            pinned: pinned.map(Arc::new),
            reg: Mutex::new(Registry::default()),
            txs: Mutex::default(),
        }
    }

    /// Where the database lives.
    #[must_use]
    pub const fn location(&self) -> &DbLocation {
        &self.location
    }

    fn reg(&self) -> Result<MutexGuard<'_, Registry>> {
        self.reg.lock().map_err(|_| Error::poisoned())
    }

    /// The open core database, for Rust code running next to the webview
    /// (`None` until a webview connected).
    #[must_use]
    pub fn database(&self) -> Option<Arc<Database>> {
        self.reg
            .lock()
            .ok()
            .and_then(|r| r.open.as_ref().map(|o| o.db.clone()))
    }

    /// The compiled schema of the open database.
    #[must_use]
    pub fn schema(&self) -> Option<Arc<SchemaIr>> {
        self.reg
            .lock()
            .ok()
            .and_then(|r| r.open.as_ref().map(|o| o.schema.clone()))
    }

    /// Runs `f` on the open database, under the registry lock.
    fn with_open<T>(&self, f: impl FnOnce(&OpenDb) -> T) -> Result<T> {
        let reg = self.reg()?;
        let result = reg.open_db().map(f);
        drop(reg);
        result
    }

    fn handles(&self) -> Result<(Arc<Database>, Arc<SchemaIr>)> {
        self.with_open(|o| (o.db.clone(), o.schema.clone()))
    }

    fn collection_op<R>(
        &self,
        access: &Access,
        collection: &str,
        f: impl FnOnce(&Collection<'_>) -> std::result::Result<R, NookError>,
    ) -> Result<R> {
        access.check(collection)?;
        let (db, schema) = self.handles()?;
        let c = Collection::new(&db, &schema, collection)?;
        Ok(f(&c)?)
    }

    /// Fails with `[forbidden]` when an included relation reads a
    /// collection outside `access`.
    ///
    /// It checks the `include` list the query runs with (the parsed
    /// options), so no spelling of the options can read a relation that was
    /// not checked.
    fn check_include(&self, access: &Access, collection: &str, include: &[String]) -> Result<()> {
        if access.is_unrestricted() || include.is_empty() {
            return Ok(());
        }
        let schema = self.handles()?.1;
        if let Some(c) = schema.collection(collection) {
            for rel in include {
                // An unknown relation is reported by the core.
                if let Some((_, r)) = c.relation(rel) {
                    access.check(&r.collection)?;
                }
            }
        }
        Ok(())
    }

    /// Fails with `[forbidden]` when deleting from `collection` can reach a
    /// collection outside `access` through references: a `cascade`
    /// reference deletes the referencing documents (and so on, through
    /// their own references), `setNull` rewrites them, and `restrict`
    /// reports a referencing document's id in its error.
    fn check_delete_reach(&self, access: &Access, collection: &str) -> Result<()> {
        if access.is_unrestricted() {
            return Ok(());
        }
        let schema = self.handles()?.1;
        let mut seen = std::collections::BTreeSet::from([collection.to_string()]);
        let mut queue = vec![collection.to_string()];
        while let Some(target) = queue.pop() {
            for inbound in schema.inbound_refs(&target) {
                if !access.allows(&inbound.collection) {
                    return Err(Error::Forbidden(format!(
                        "deleting from '{collection}' reaches collection '{}' (field '{}' \
                         references '{target}'), which is not allowed for this window",
                        inbound.collection, inbound.field
                    )));
                }
                if inbound.on_delete == OnDelete::Cascade && seen.insert(inbound.collection.clone())
                {
                    queue.push(inbound.collection.clone());
                }
            }
        }
        Ok(())
    }

    // ── Connections ──────────────────────────────────────────────────────

    /// Connects webview `owner`, opening the database with
    /// `descriptor` (the JSON `toDescriptor(schema)` produces) on first use.
    ///
    /// The first connection opens the file, enables the change log and undo
    /// from `options`, and brings the indexes in line with the schema. Later
    /// connections share the open database: their schema must have the same
    /// hash and their `options` must be the same.
    ///
    /// # Errors
    ///
    /// `[schema]` for an invalid descriptor, one that differs from the
    /// pinned schema or from the open database's; `[invalid_arg]` for
    /// different options; storage errors (another process holding the file).
    // The registry stays locked while the first connection opens the file.
    #[allow(clippy::significant_drop_tightening)]
    pub fn open(&self, owner: &str, descriptor: &str, options: OpenOptions) -> Result<OpenInfo> {
        let schema = SchemaIr::compile(descriptor)?;
        if let Some(pinned) = &self.pinned {
            if pinned.schema_hash() != schema.schema_hash() {
                return Err(Error::schema(
                    "the schema sent by the webview does not match the schema the app was built with",
                ));
            }
        }
        if let Some(collections) = options.undo.as_ref().and_then(|u| u.collections.as_ref()) {
            for c in collections {
                if schema.collection(c).is_none() {
                    return Err(Error::invalid(format!(
                        "undo.collections: unknown collection '{c}'"
                    )));
                }
            }
        }
        let mut reg = self.reg()?;
        if let Some(open) = &reg.open {
            if open.schema.schema_hash() != schema.schema_hash() {
                return Err(Error::schema(
                    "the database is already open with a different schema (another window or an \
                     earlier page load connected with it)",
                ));
            }
            if open.options != options {
                return Err(Error::invalid(
                    "the database is already open with different changeLog / undo options",
                ));
            }
        } else {
            // Opening is the only slow step taken under the registry lock:
            // nothing else can run before the database exists anyway, and
            // it keeps two first connections from racing.
            let db = self.location.open()?;
            if let Some(cl) = &options.change_log {
                db.enable_change_log(cl.to_core())?;
            }
            sync_indexes(&db, &schema)?;
            let db = Arc::new(db);
            let schema = Arc::new(schema);
            let live = LiveEngine::new(db.clone(), schema.clone());
            reg.open = Some(OpenDb {
                db,
                schema,
                live,
                options,
            });
        }
        check_quota(
            "connections",
            reg.owned_conns(owner),
            MAX_CONNECTIONS_PER_WEBVIEW,
        )?;
        let connection = reg.mint();
        reg.conns.insert(
            connection,
            Conn {
                owner: owner.to_string(),
                watch: None,
            },
        );
        let db = reg.open_db()?.db.clone();
        drop(reg);
        Ok(OpenInfo {
            connection,
            change_log: db.change_log_enabled(),
            undo_state: db.undo_state().into(),
        })
    }

    /// Enables undo once the webview's migrations ran (they are never
    /// undoable). Only the first call per database does anything.
    ///
    /// # Errors
    ///
    /// `[closed]` when the database is not open.
    pub fn enable_undo_once(&self) -> Result<()> {
        let (db, undo) = self.with_open(|o| (o.db.clone(), o.options.undo.clone()))?;
        if let Some(u) = undo {
            if !db.undo_enabled() {
                db.enable_undo(u.to_core());
            }
        }
        Ok(())
    }

    /// Closes connection `conn` of `owner`: its transactions are discarded
    /// and its live subscriptions and commit watcher stopped. The database
    /// stays open for other connections. Idempotent.
    ///
    /// # Errors
    ///
    /// Only on a poisoned lock.
    pub fn close(&self, owner: &str, conn: u64) -> Result<()> {
        let (released, live) = {
            let mut reg = self.reg()?;
            match reg.conns.get(&conn) {
                Some(c) if c.owner == owner => {}
                _ => return Ok(()),
            }
            let released = self.take_conns(&mut reg, |id, _| id == conn);
            (released, reg.open.as_ref().map(|o| o.live.clone()))
        };
        released.finish(live.as_deref());
        Ok(())
    }

    /// Releases every connection of webview `owner` (its page reloaded or
    /// its window closed).
    pub fn release_owner(&self, owner: &str) {
        let Ok(mut reg) = self.reg() else { return };
        let released = self.take_conns(&mut reg, |_, c| c.owner == owner);
        let live = reg.open.as_ref().map(|o| o.live.clone());
        drop(reg);
        released.finish(live.as_deref());
    }

    /// Invalidates pending transactions for this webview without closing
    /// its connections, live queries or commit watchers. A commit that has
    /// already removed its handle from the map is allowed to finish.
    pub fn suspend_owner(&self, owner: &str) {
        drop(self.detach_owner_txs(owner));
    }

    // A commit requires the handle, so in-flight operations can finish
    // with their own Arc without us waiting on any session lock.
    pub(crate) fn detach_owner_txs(&self, owner: &str) -> Vec<TxEntry> {
        self.take_txs(|t| t.owner == owner)
    }

    fn take_txs(&self, pick: impl Fn(&TxEntry) -> bool) -> Vec<TxEntry> {
        self.txs
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .extract_if(|_, t| pick(t))
            .map(|(_, t)| t)
            .collect()
    }

    /// The number of connections currently open.
    #[must_use]
    pub fn connection_count(&self) -> usize {
        self.reg.lock().map_or(0, |r| r.conns.len())
    }

    fn take_conns(&self, reg: &mut Registry, pick: impl Fn(u64, &Conn) -> bool) -> Released {
        let ids: Vec<u64> = reg
            .conns
            .iter()
            .filter(|(id, c)| pick(**id, c))
            .map(|(id, _)| *id)
            .collect();
        let mut released = Released::default();
        for id in &ids {
            if let Some(c) = reg.conns.remove(id) {
                released.watches.extend(c.watch);
            }
        }
        let subs: Vec<String> = reg
            .subs
            .iter()
            .filter(|(_, s)| ids.contains(&s.conn))
            .map(|(k, _)| k.clone())
            .collect();
        for k in subs {
            released.subs.extend(reg.subs.remove(&k));
        }
        released.txs = self.take_txs(|t| ids.contains(&t.conn));
        released
    }

    /// Releases everything and closes the database (app exit).
    pub fn shutdown(&self) {
        let Ok(mut reg) = self.reg() else { return };
        let released = self.take_conns(&mut reg, |_, _| true);
        let open = reg.open.take();
        drop(reg);
        released.finish(open.as_ref().map(|o| &*o.live));
        // Dropping the last `LiveEngine` joins its worker; dropping the last
        // `Database` releases the file lock.
        drop(open);
    }

    // ── Collection operations ────────────────────────────────────────────

    /// Validates and stores one document.
    ///
    /// # Errors
    ///
    /// `[forbidden]`, `[closed]`, or the core's validation errors.
    pub fn insert(&self, access: &Access, collection: &str, doc_json: &str) -> Result<()> {
        let doc = parse_json_doc(doc_json)?;
        self.collection_op(access, collection, |c| c.insert(&doc))
    }

    /// Stores every document of a JSON array in one transaction.
    ///
    /// # Errors
    ///
    /// As [`Self::insert`]; the message names the failing document.
    pub fn insert_many(&self, access: &Access, collection: &str, docs_json: &str) -> Result<usize> {
        let docs = parse_docs(docs_json)?;
        self.collection_op(access, collection, |c| c.insert_many(&docs))
    }

    /// The matching documents as one JSON array.
    ///
    /// # Errors
    ///
    /// `[forbidden]` (also for an included collection), `[closed]`, or the
    /// core's query errors.
    pub fn find(
        &self,
        access: &Access,
        collection: &str,
        filter_json: &str,
        options_json: Option<&str>,
    ) -> Result<String> {
        let filter = parse_json_filter(filter_json)?;
        let opts = QueryOptions::parse(options_json)?;
        self.check_include(access, collection, &opts.include)?;
        self.collection_op(access, collection, |c| c.find_json_with(&filter, &opts))
    }

    /// The first matching document as JSON, or `None`.
    ///
    /// # Errors
    ///
    /// As [`Self::find`].
    pub fn find_one(
        &self,
        access: &Access,
        collection: &str,
        filter_json: &str,
        options_json: Option<&str>,
    ) -> Result<Option<String>> {
        let filter = parse_json_filter(filter_json)?;
        let opts = QueryOptions::parse(options_json)?;
        self.check_include(access, collection, &opts.include)?;
        self.collection_op(access, collection, |c| c.find_one_json_with(&filter, &opts))
    }

    /// The number of matching documents.
    ///
    /// # Errors
    ///
    /// As [`Self::find`].
    pub fn count(
        &self,
        access: &Access,
        collection: &str,
        filter_json: &str,
        options_json: Option<&str>,
    ) -> Result<usize> {
        let filter = parse_json_filter(filter_json)?;
        let opts = QueryOptions::parse(options_json)?;
        self.collection_op(access, collection, |c| c.count_with(&filter, &opts))
    }

    /// How `find` runs, as JSON.
    ///
    /// # Errors
    ///
    /// As [`Self::find`].
    pub fn explain(
        &self,
        access: &Access,
        collection: &str,
        filter_json: &str,
        options_json: Option<&str>,
    ) -> Result<String> {
        let filter = parse_json_filter(filter_json)?;
        let opts = QueryOptions::parse(options_json)?;
        self.check_include(access, collection, &opts.include)?;
        let plan = self.collection_op(access, collection, |c| c.explain_with(&filter, &opts))?;
        Ok(to_json(&plan.to_json())?)
    }

    /// Full-text search hits (`[{ doc, score }]`) as JSON.
    ///
    /// # Errors
    ///
    /// As [`Self::find`].
    pub fn search(
        &self,
        access: &Access,
        collection: &str,
        query: &str,
        options_json: Option<&str>,
    ) -> Result<String> {
        let opts = SearchOptions::parse(options_json)?;
        self.collection_op(access, collection, |c| c.search_json(query, &opts))
    }

    /// How `search` runs, as JSON.
    ///
    /// # Errors
    ///
    /// As [`Self::find`].
    pub fn explain_search(
        &self,
        access: &Access,
        collection: &str,
        query: &str,
        options_json: Option<&str>,
    ) -> Result<String> {
        let opts = SearchOptions::parse(options_json)?;
        let plan = self.collection_op(access, collection, |c| c.explain_search(query, &opts))?;
        Ok(to_json(&plan.to_json())?)
    }

    /// Aggregation rows as JSON.
    ///
    /// # Errors
    ///
    /// As [`Self::find`].
    pub fn aggregate(
        &self,
        access: &Access,
        collection: &str,
        filter_json: &str,
        spec_json: &str,
    ) -> Result<String> {
        let spec = AggregateSpec::parse(parse_json_filter(filter_json)?, Some(spec_json))?;
        self.collection_op(access, collection, |c| c.aggregate_json(&spec))
    }

    /// How `aggregate` runs, as JSON.
    ///
    /// # Errors
    ///
    /// As [`Self::find`].
    pub fn explain_aggregate(
        &self,
        access: &Access,
        collection: &str,
        filter_json: &str,
        spec_json: &str,
    ) -> Result<String> {
        let spec = AggregateSpec::parse(parse_json_filter(filter_json)?, Some(spec_json))?;
        let plan = self.collection_op(access, collection, |c| c.explain_aggregate(&spec))?;
        Ok(to_json(&plan.to_json())?)
    }

    /// Deletes the matching documents; returns how many.
    ///
    /// # Errors
    ///
    /// As [`Self::insert`].
    pub fn delete_many(
        &self,
        access: &Access,
        collection: &str,
        filter_json: &str,
    ) -> Result<usize> {
        let filter = parse_json_filter(filter_json)?;
        access.check(collection)?;
        self.check_delete_reach(access, collection)?;
        self.collection_op(access, collection, |c| c.delete(&filter))
    }

    /// Applies update operators to the matching documents; returns how many
    /// matched.
    ///
    /// # Errors
    ///
    /// As [`Self::insert`].
    pub fn update(
        &self,
        access: &Access,
        collection: &str,
        filter_json: &str,
        ops_json: &str,
    ) -> Result<usize> {
        let filter = parse_json_filter(filter_json)?;
        let ops = parse_ops(ops_json)?;
        self.collection_op(access, collection, |c| c.update(&filter, &ops))
    }

    /// Inserts or replaces a document: `"inserted"` or `"replaced"`.
    ///
    /// # Errors
    ///
    /// As [`Self::insert`].
    pub fn upsert(&self, access: &Access, collection: &str, doc_json: &str) -> Result<String> {
        let doc = parse_json_doc(doc_json)?;
        let outcome = self.collection_op(access, collection, |c| c.upsert(&doc))?;
        Ok(outcome.as_str().to_string())
    }

    // ── Transactions ─────────────────────────────────────────────────────

    /// Begins a transaction for connection `conn`; returns its id.
    ///
    /// # Errors
    ///
    /// `[closed]` for an unknown connection.
    pub fn begin_tx(&self, owner: &str, conn: u64, undoable: bool) -> Result<u64> {
        let mut reg = self.reg()?;
        reg.check_conn(owner, conn)?;
        let mut txs = self.txs.lock().map_err(|_| Error::poisoned())?;
        check_quota(
            "transactions",
            txs.values().filter(|t| t.owner == owner).count(),
            MAX_TRANSACTIONS_PER_WEBVIEW,
        )?;
        let (db, schema) = {
            let o = reg.open_db()?;
            (o.db.clone(), o.schema.clone())
        };
        let id = reg.mint();
        txs.insert(
            id,
            TxEntry {
                conn,
                owner: owner.to_string(),
                session: Arc::new(Mutex::new(TxSession::new(db, schema, undoable))),
            },
        );
        drop(txs);
        drop(reg);
        Ok(id)
    }

    fn session(&self, owner: &str, tx: u64) -> Result<Arc<Mutex<TxSession>>> {
        let txs = self.txs.lock().map_err(|_| Error::poisoned())?;
        match txs.get(&tx) {
            Some(t) if t.owner == owner => Ok(t.session.clone()),
            _ => Err(unknown_tx()),
        }
    }

    fn with_session<R>(
        &self,
        owner: &str,
        tx: u64,
        f: impl FnOnce(&mut TxSession) -> std::result::Result<R, NookError>,
    ) -> Result<R> {
        let session = self.session(owner, tx)?;
        let mut s = session.lock().map_err(|_| Error::poisoned())?;
        if s.ended {
            return Err(unknown_tx());
        }
        let result = f(&mut s);
        drop(s);
        Ok(result?)
    }

    fn tx_apply(&self, owner: &str, access: &Access, tx: u64, op: PendingOp) -> Result<OpOutcome> {
        if let Some(c) = op.collection() {
            access.check(c)?;
        }
        self.with_session(owner, tx, |s| s.apply(op))
    }

    /// `insert` inside transaction `tx`.
    ///
    /// # Errors
    ///
    /// `[transaction]` for an unknown or finished transaction, otherwise as
    /// [`Self::insert`].
    pub fn tx_insert(
        &self,
        owner: &str,
        access: &Access,
        tx: u64,
        collection: &str,
        doc_json: &str,
    ) -> Result<()> {
        let op = PendingOp::insert(collection.to_string(), doc_json)?;
        self.tx_apply(owner, access, tx, op).map(|_| ())
    }

    /// `insertMany` inside transaction `tx`.
    ///
    /// # Errors
    ///
    /// As [`Self::tx_insert`].
    pub fn tx_insert_many(
        &self,
        owner: &str,
        access: &Access,
        tx: u64,
        collection: &str,
        docs_json: &str,
    ) -> Result<usize> {
        let op = PendingOp::insert_many(collection.to_string(), docs_json)?;
        Ok(self.tx_apply(owner, access, tx, op)?.count())
    }

    /// `delete` inside transaction `tx`.
    ///
    /// # Errors
    ///
    /// As [`Self::tx_insert`].
    pub fn tx_delete_many(
        &self,
        owner: &str,
        access: &Access,
        tx: u64,
        collection: &str,
        filter_json: &str,
    ) -> Result<usize> {
        let op = PendingOp::delete_many(collection.to_string(), filter_json)?;
        access.check(collection)?;
        self.check_delete_reach(access, collection)?;
        Ok(self.tx_apply(owner, access, tx, op)?.count())
    }

    /// `update` inside transaction `tx`.
    ///
    /// # Errors
    ///
    /// As [`Self::tx_insert`].
    pub fn tx_update(
        &self,
        owner: &str,
        access: &Access,
        tx: u64,
        collection: &str,
        filter_json: &str,
        ops_json: &str,
    ) -> Result<usize> {
        let op = PendingOp::update(collection.to_string(), filter_json, ops_json)?;
        Ok(self.tx_apply(owner, access, tx, op)?.count())
    }

    /// `upsert` inside transaction `tx`.
    ///
    /// # Errors
    ///
    /// As [`Self::tx_insert`].
    pub fn tx_upsert(
        &self,
        owner: &str,
        access: &Access,
        tx: u64,
        collection: &str,
        doc_json: &str,
    ) -> Result<String> {
        let op = PendingOp::upsert(collection.to_string(), doc_json)?;
        match self.tx_apply(owner, access, tx, op)? {
            OpOutcome::Upsert(o) => Ok(o.as_str().to_string()),
            OpOutcome::None | OpOutcome::Count(_) => {
                Err(Error::transaction("upsert produced no outcome"))
            }
        }
    }

    /// Records migration `version` in the ledger inside transaction `tx`.
    ///
    /// # Errors
    ///
    /// As [`Self::tx_insert`]; `[migration]` when already applied.
    pub fn tx_record_migration(&self, owner: &str, tx: u64, version: u32) -> Result<()> {
        self.tx_apply(
            owner,
            &Access::all(),
            tx,
            PendingOp::RecordMigration { version },
        )
        .map(|_| ())
    }

    /// `find` as transaction `tx` sees it.
    ///
    /// # Errors
    ///
    /// As [`Self::tx_insert`].
    pub fn tx_find(
        &self,
        owner: &str,
        access: &Access,
        tx: u64,
        collection: &str,
        filter_json: &str,
        options_json: Option<&str>,
    ) -> Result<String> {
        access.check(collection)?;
        let filter = parse_json_filter(filter_json)?;
        let opts = QueryOptions::parse(options_json)?;
        self.check_include(access, collection, &opts.include)?;
        self.with_session(owner, tx, |s| {
            s.read(collection, |c, t| c.find_json_in_tx(t, &filter, &opts))
        })
    }

    /// `findOne` as transaction `tx` sees it.
    ///
    /// # Errors
    ///
    /// As [`Self::tx_insert`].
    pub fn tx_find_one(
        &self,
        owner: &str,
        access: &Access,
        tx: u64,
        collection: &str,
        filter_json: &str,
        options_json: Option<&str>,
    ) -> Result<Option<String>> {
        access.check(collection)?;
        let filter = parse_json_filter(filter_json)?;
        let opts = QueryOptions::parse(options_json)?;
        self.check_include(access, collection, &opts.include)?;
        self.with_session(owner, tx, |s| {
            s.read(collection, |c, t| c.find_one_json_in_tx(t, &filter, &opts))
        })
    }

    /// `count` as transaction `tx` sees it.
    ///
    /// # Errors
    ///
    /// As [`Self::tx_insert`].
    pub fn tx_count(
        &self,
        owner: &str,
        access: &Access,
        tx: u64,
        collection: &str,
        filter_json: &str,
        options_json: Option<&str>,
    ) -> Result<usize> {
        access.check(collection)?;
        let filter = parse_json_filter(filter_json)?;
        let opts = QueryOptions::parse(options_json)?;
        self.with_session(owner, tx, |s| {
            s.read(collection, |c, t| c.count_in_tx(t, &filter, &opts))
        })
    }

    /// `search` as transaction `tx` sees it.
    ///
    /// # Errors
    ///
    /// As [`Self::tx_insert`].
    pub fn tx_search(
        &self,
        owner: &str,
        access: &Access,
        tx: u64,
        collection: &str,
        query: &str,
        options_json: Option<&str>,
    ) -> Result<String> {
        access.check(collection)?;
        let opts = SearchOptions::parse(options_json)?;
        self.with_session(owner, tx, |s| {
            s.read(collection, |c, t| c.search_json_in_tx(t, query, &opts))
        })
    }

    /// `aggregate` as transaction `tx` sees it.
    ///
    /// # Errors
    ///
    /// As [`Self::tx_insert`].
    pub fn tx_aggregate(
        &self,
        owner: &str,
        access: &Access,
        tx: u64,
        collection: &str,
        filter_json: &str,
        spec_json: &str,
    ) -> Result<String> {
        access.check(collection)?;
        let spec = AggregateSpec::parse(parse_json_filter(filter_json)?, Some(spec_json))?;
        self.with_session(owner, tx, |s| {
            s.read(collection, |c, t| c.aggregate_json_in_tx(t, &spec))
        })
    }

    /// Writes transaction `tx` atomically and ends it.
    ///
    /// # Errors
    ///
    /// `[transaction]` for an unknown transaction, or the error of an
    /// operation that fails on replay after another writer's commit.
    pub fn commit_tx(&self, owner: &str, tx: u64) -> Result<()> {
        let session = {
            let mut txs = self.txs.lock().map_err(|_| Error::poisoned())?;
            match txs.get(&tx) {
                Some(t) if t.owner == owner => {}
                _ => return Err(unknown_tx()),
            }
            txs.remove(&tx).map(|t| t.session).ok_or_else(unknown_tx)?
        };
        let mut s = session.lock().map_err(|_| Error::poisoned())?;
        if s.ended {
            return Err(unknown_tx());
        }
        Ok(s.commit()?)
    }

    /// Discards transaction `tx`.
    ///
    /// # Errors
    ///
    /// `[transaction]` for an unknown transaction.
    pub fn rollback_tx(&self, owner: &str, tx: u64) -> Result<()> {
        let mut txs = self.txs.lock().map_err(|_| Error::poisoned())?;
        match txs.get(&tx) {
            Some(t) if t.owner == owner => {}
            _ => return Err(unknown_tx()),
        }
        let entry = txs.remove(&tx);
        drop(txs);
        if let Some(t) = entry {
            if let Ok(mut s) = t.session.lock() {
                s.ended = true;
            }
        }
        Ok(())
    }

    // ── Migration ledger and maintenance ─────────────────────────────────

    /// The migration ledger.
    ///
    /// # Errors
    ///
    /// `[closed]` or storage errors.
    pub fn migrate_status(&self) -> Result<MigrateStatus> {
        let db = self.handles()?.0;
        let s = Runner::new(&db).status()?;
        Ok(MigrateStatus {
            current_version: s.current_version,
            applied_count: s.applied_count,
        })
    }

    /// Records `versions` as applied without running code.
    ///
    /// # Errors
    ///
    /// `[closed]` or storage errors.
    pub fn migrate_run(&self, versions: &[u32]) -> Result<()> {
        let db = self.handles()?.0;
        Ok(Runner::new(&db).run(versions)?)
    }

    /// The pending versions of `versions`, in the order to run them.
    ///
    /// # Errors
    ///
    /// `[migration]` for a list the ledger refuses.
    pub fn migrate_plan(&self, versions: &[u32]) -> Result<Vec<u32>> {
        let db = self.handles()?.0;
        Ok(Runner::new(&db).plan(versions)?)
    }

    /// The versions of `versions` not applied yet, in the given order.
    ///
    /// # Errors
    ///
    /// `[closed]` or storage errors.
    pub fn migrate_list_pending(&self, versions: &[u32]) -> Result<Vec<u32>> {
        let db = self.handles()?.0;
        Ok(Runner::new(&db).list_pending(versions)?)
    }

    /// The applied versions, ascending.
    ///
    /// # Errors
    ///
    /// `[closed]` or storage errors.
    pub fn migrate_list_applied(&self) -> Result<Vec<u32>> {
        let db = self.handles()?.0;
        Ok(Runner::new(&db).list_applied()?)
    }

    /// The names of the stored collections the caller may reach.
    ///
    /// # Errors
    ///
    /// `[closed]` or storage errors.
    pub fn list_collection_names(&self, access: &Access) -> Result<Vec<String>> {
        let db = self.handles()?.0;
        let names = db.read(|tx| {
            let mut seen = std::collections::BTreeSet::new();
            for (k, _) in tx.list_entries_raw()? {
                if let Some(pos) = k.iter().position(|b| *b == 0) {
                    if let Ok(name) = std::str::from_utf8(&k[..pos]) {
                        if !is_reserved_collection(name) {
                            seen.insert(name.to_string());
                        }
                    }
                }
            }
            Ok::<_, NookError>(seen)
        })?;
        Ok(names.into_iter().filter(|n| access.allows(n)).collect())
    }

    /// Verifies references new since the last verification, then enables
    /// undo (see [`Self::enable_undo_once`]). `connectNook` calls it after
    /// its migrations.
    ///
    /// # Errors
    ///
    /// `[reference]` naming a dangling reference.
    pub fn verify_references(&self) -> Result<()> {
        let (db, schema) = self.handles()?;
        verify_references(&db, &schema)?;
        self.enable_undo_once()
    }

    /// Writes a `.nbkp` snapshot of the whole database to `dest`.
    ///
    /// # Errors
    ///
    /// `[forbidden]` unless every collection is reachable; storage errors.
    pub fn backup(&self, access: &Access, dest: &Path) -> Result<BackupStats> {
        let (db, schema) = self.handles()?;
        Self::check_whole_db(access)?;
        if let DbLocation::File(file) = &self.location {
            if same_file(file, dest) {
                return Err(Error::invalid(
                    "the backup destination is the database file itself",
                ));
            }
        }
        let stats = backup_to_path(&db, dest, Some(schema.schema_hash()))?;
        Ok(BackupStats {
            entry_count: stats.entry_count,
            bytes_written: stats.bytes_written,
        })
    }

    /// Restores the `.nbkp` file at `src` into the database.
    ///
    /// # Errors
    ///
    /// `[forbidden]` unless every collection is reachable; the core's
    /// restore errors.
    pub fn restore(&self, access: &Access, src: &Path, opts: RestoreOpts) -> Result<RestoreStats> {
        let (db, schema) = self.handles()?;
        Self::check_whole_db(access)?;
        // Indexes are rebuilt and references verified in the restore's own
        // transaction, so live queries never see an empty index.
        let stats = restore_from_path_with_schema(
            &db,
            src,
            RestoreOptions {
                allow_overwrite: opts.allow_overwrite,
                skip_schema_check: opts.skip_schema_check,
                current_schema_hash: Some(schema.schema_hash()),
                // Encryption at rest is not supported by this plugin yet,
                // so an encrypted backup is refused with an encryption error.
                backup_key: None,
            },
            Some(&schema),
        )?;
        Ok(RestoreStats {
            entry_count: stats.entry_count,
            bytes_read: stats.bytes_read,
        })
    }

    /// Backup and restore read or replace everything stored, internal
    /// tables and collections outside the schema included, so they need an
    /// unrestricted scope.
    fn check_whole_db(access: &Access) -> Result<()> {
        if access.is_unrestricted() {
            return Ok(());
        }
        Err(Error::Forbidden(
            "backup and restore reach the whole database; they are refused while the collection \
             scope is restricted"
                .to_string(),
        ))
    }

    // ── Live queries ─────────────────────────────────────────────────────

    /// Registers a live query for connection `conn`.
    ///
    /// `kind` is `list` (default), `one`, `count`, `aggregate` (then
    /// `options_json` is the aggregation without its filter) or `search`
    /// (then it is `{ query, limit?, offset?, fields? }`). Every recompute is
    /// delivered to `emit` as an envelope (`{"ok":true,"value":…}` or
    /// `{"ok":false,"error":"[kind] msg"}`); the first is returned.
    ///
    /// # Errors
    ///
    /// `[forbidden]`, `[closed]` (unknown connection), `[invalid_arg]` for a
    /// bad kind or options.
    #[allow(clippy::too_many_arguments)]
    pub fn live(
        &self,
        owner: &str,
        access: &Access,
        conn: u64,
        collection: &str,
        filter_json: &str,
        options_json: Option<&str>,
        kind: Option<&str>,
        emit: Emit,
    ) -> Result<LiveRegistration> {
        let kind = kind.map_or(Ok(LiveKind::List), LiveKind::parse)?;
        access.check(collection)?;
        if matches!(kind, LiveKind::List | LiveKind::One) {
            let opts = QueryOptions::parse(options_json)?;
            self.check_include(access, collection, &opts.include)?;
        }
        let engine = {
            let reg = self.reg()?;
            reg.check_conn(owner, conn)?;
            check_quota(
                "live subscriptions",
                reg.owned_subs(owner),
                MAX_SUBSCRIPTIONS_PER_WEBVIEW,
            )?;
            reg.open_db()?.live.clone()
        };
        let filter = parse_json_filter(filter_json)?;
        let sink = Arc::new(Sink::new(emit));
        let sink_dyn: Arc<dyn EmitSink> = sink.clone();
        let (sub, initial) = match kind {
            LiveKind::Aggregate => {
                let spec = AggregateSpec::parse(filter, options_json)?;
                engine.register_aggregate(collection, spec, sink_dyn)
            }
            LiveKind::Search => {
                let (query, mut search) = SearchOptions::parse_live(options_json)?;
                search.filter = filter;
                engine.register_search(collection, query, search, sink_dyn)
            }
            _ => {
                let opts = QueryOptions::parse(options_json)?;
                engine.register_kind(collection, kind, filter, opts, sink_dyn)
            }
        };
        // The connection may have closed while the snapshot was computed:
        // record the sub only if it is still there.
        let mut reg = self.reg()?;
        if reg.check_conn(owner, conn).is_err() {
            drop(reg);
            sink.mark_closed();
            engine.cancel(sub);
            return Err(Error::Nook(NookError::Closed));
        }
        let id = format!("live-{}", reg.mint());
        reg.subs.insert(
            id.clone(),
            SubEntry {
                conn,
                owner: owner.to_string(),
                sub,
                sink,
            },
        );
        drop(reg);
        Ok(LiveRegistration {
            subscription_id: id,
            initial_json: initial,
        })
    }

    /// Cancels a live subscription. Idempotent.
    pub fn live_cancel(&self, owner: &str, subscription_id: &str) {
        let Ok(mut reg) = self.reg() else { return };
        let entry = match reg.subs.get(subscription_id) {
            Some(s) if s.owner == owner => reg.subs.remove(subscription_id),
            _ => None,
        };
        let live = reg.open.as_ref().map(|o| o.live.clone());
        drop(reg);
        if let Some(s) = entry {
            s.sink.mark_closed();
            if let Some(engine) = live {
                engine.cancel(s.sub);
            }
        }
    }

    /// The number of live subscriptions currently registered.
    #[must_use]
    pub fn subscription_count(&self) -> usize {
        self.reg.lock().map_or(0, |r| r.subs.len())
    }

    // ── Change log and undo ──────────────────────────────────────────────

    /// The collections a history operation reaches: `requested`, or every
    /// collection of the schema.
    fn history_collections(&self, requested: Option<Vec<String>>) -> Result<Vec<String>> {
        Ok(match requested {
            Some(c) => c,
            None => self
                .handles()?
                .1
                .collections()
                .map(|(n, _)| n.to_string())
                .collect(),
        })
    }

    /// Reads a change log page as JSON (`{entries, head, oldest, next}`).
    ///
    /// # Errors
    ///
    /// `[forbidden]` unless every collection read is reachable;
    /// `[invalid_arg]` when the change log is off.
    pub fn change_log_read(
        &self,
        access: &Access,
        since: u64,
        limit: usize,
        collections: Option<Vec<String>>,
    ) -> Result<String> {
        let db = self.handles()?.0;
        if !db.change_log_enabled() {
            return Err(Error::invalid(
                "the change log is off; connect with { changeLog: true } to record changes",
            ));
        }
        let restricted = !access.is_unrestricted();
        let filter = if restricted {
            let c = self.history_collections(collections)?;
            access.check_all(c.iter().map(String::as_str))?;
            Some(c)
        } else {
            collections
        };
        let limit = limit.min(MAX_CHANGE_LOG_PAGE);
        let page = db.change_log_read(since, limit, filter.as_deref())?;
        Ok(page_json(&page)?)
    }

    fn undo_collections(&self) -> Result<Vec<String>> {
        let configured = {
            let reg = self.reg()?;
            reg.open_db()?
                .options
                .undo
                .as_ref()
                .and_then(|u| u.collections.clone())
        };
        self.history_collections(configured)
    }

    fn step(&self, access: &Access, undo: bool) -> Result<String> {
        access.check_all(self.undo_collections()?.iter().map(String::as_str))?;
        let (db, schema) = self.handles()?;
        let outcome = if undo {
            db.undo(&schema)?
        } else {
            db.redo(&schema)?
        };
        Ok(outcome_json(&outcome, db.undo_state().into()))
    }

    /// Undoes the latest undoable commit; the outcome as JSON with the undo
    /// state after it.
    ///
    /// # Errors
    ///
    /// `[forbidden]` unless every undoable collection is reachable;
    /// `[invalid_arg]` when undo is off.
    pub fn undo(&self, access: &Access) -> Result<String> {
        self.step(access, true)
    }

    /// Redoes the latest undone step. As [`Self::undo`].
    ///
    /// # Errors
    ///
    /// As [`Self::undo`].
    pub fn redo(&self, access: &Access) -> Result<String> {
        self.step(access, false)
    }

    /// The undo state.
    ///
    /// # Errors
    ///
    /// `[closed]`.
    pub fn undo_state(&self) -> Result<UndoStateWire> {
        Ok(self.handles()?.0.undo_state().into())
    }

    /// Discards every undo and redo step; returns the new state.
    ///
    /// # Errors
    ///
    /// As [`Self::undo`].
    pub fn clear_undo(&self, access: &Access) -> Result<UndoStateWire> {
        access.check_all(self.undo_collections()?.iter().map(String::as_str))?;
        let db = self.handles()?.0;
        db.clear_undo();
        Ok(db.undo_state().into())
    }

    /// Sends the undo state (`{"canUndo","canRedo"}`) to `emit` after every
    /// commit, until [`Self::unwatch_commits`] or the connection closes.
    /// Replaces the connection's previous watcher. Returns the current state.
    ///
    /// # Errors
    ///
    /// `[closed]` for an unknown connection.
    pub fn watch_commits(&self, owner: &str, conn: u64, emit: Emit) -> Result<UndoStateWire> {
        let mut reg = self.reg()?;
        reg.check_conn(owner, conn)?;
        let db = reg.open_db()?.db.clone();
        let handle = db.add_observer(Arc::new(CommitPing {
            db: Arc::downgrade(&db),
            emit,
        }));
        let previous = reg
            .conns
            .get_mut(&conn)
            .and_then(|c| c.watch.replace(handle));
        drop(reg);
        drop(previous);
        Ok(db.undo_state().into())
    }

    /// Stops the connection's commit watcher. Idempotent.
    pub fn unwatch_commits(&self, owner: &str, conn: u64) {
        let Ok(mut reg) = self.reg() else { return };
        let previous = match reg.conns.get_mut(&conn) {
            Some(c) if c.owner == owner => c.watch.take(),
            _ => None,
        };
        drop(reg);
        drop(previous);
    }
}

/// `true` when `a` and `b` name the same file: compared canonically when
/// both exist, lexically otherwise.
fn same_file(a: &Path, b: &Path) -> bool {
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        self.shutdown();
    }
}
