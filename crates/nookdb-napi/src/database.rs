//! JS-facing `Database` class.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use napi::bindgen_prelude::Buffer;
use napi::threadsafe_function::ThreadsafeFunction;
use napi::Status;
use napi_derive::napi;
use nookdb_core::collection::{AggregateSpec, Collection, UpsertOutcome};
use nookdb_core::index::sync_indexes;
use nookdb_core::live::{LiveEngine, LiveKind, SubId};
use nookdb_core::migrate::{is_reserved_collection, Runner};
use nookdb_core::relations::verify_references;
use nookdb_core::schema::ir::SchemaIr;
use nookdb_core::search::SearchOptions;
use nookdb_core::{
    backup_to_path, restore_from_path, Database as CoreDatabase, EncryptionKey, NookError, Overlay,
    RestoreOptions, WriteTx,
};

use crate::backup::{JsBackupStats, JsRestoreOptions, JsRestoreStats};
use crate::error::{map_join_error, map_nook_error};
use crate::live::TsfnSink;

/// Source of unique, opaque live-subscription ids (`live-<n>`). A plain
/// monotonic counter — ids are never reused within a process, so a
/// stale `liveCancel(id)` after the sub already ended is a harmless
/// no-op (registry miss).
static LIVE_ID: AtomicU64 = AtomicU64::new(0);

/// The path that opens an in-memory database instead of a file (the same
/// spelling SQLite uses). Every open with it creates a new, empty,
/// independent database. A file literally named `:memory:` is still
/// reachable through any other spelling of its path, e.g. `./:memory:`.
const MEMORY_PATH: &str = ":memory:";

/// Opens the core database `path` names: [`MEMORY_PATH`] for an in-memory
/// database, a file path otherwise; encrypted with `key` when given.
fn open_core(path: &str, key: Option<&EncryptionKey>) -> Result<CoreDatabase, NookError> {
    if path == MEMORY_PATH {
        CoreDatabase::open_in_memory_with_key(key)
    } else {
        CoreDatabase::open_with_key(path, key)
    }
}

/// Copies a key passed from JS into zeroize-on-drop storage. The key
/// bytes never appear in an error message.
fn encryption_key(key: Option<&Buffer>) -> napi::Result<Option<EncryptionKey>> {
    key.map(|b| EncryptionKey::from_bytes(b))
        .transpose()
        .map_err(map_nook_error)
}

/// Mints the next opaque live-subscription id.
fn next_live_id() -> String {
    format!("live-{}", LIVE_ID.fetch_add(1, Ordering::Relaxed))
}

/// Shared, `'static`-safe handle to the opened core database plus the
/// (optional) compiled schema.
///
/// `crate::collection::Collection<'a>` borrows `&'a Database` AND
/// `&'a SchemaIr`, and `crate::migrate::Runner<'a>` borrows `&'a Database`.
/// `tokio::task::spawn_blocking` needs owned/`'static` data moved into the
/// closure, so this struct owns reference-counted handles. Each typed op
/// clones the `Arc`(s), moves the clone(s) into the blocking closure, and
/// constructs the short-lived borrowing type *inside* the closure (the
/// borrows are local to that closure → `'static`-safe).
#[derive(Clone)]
struct DbHandle {
    db: Arc<CoreDatabase>,
    /// `None` for the bytes-only `open` constructor; `Some` after
    /// `open_with_schema`. The typed ops require it; the bytes ops and
    /// `migrate_status` do not.
    schema: Option<Arc<SchemaIr>>,
    /// `None` for the bytes-only `open` constructor; `Some` after
    /// `open_with_schema` (the reactive engine needs the compiled
    /// schema for `Collection::find`). Dropping the last clone of this
    /// `Arc` joins the live worker thread + unregisters the reactive
    /// observer (graceful complete), so it must be cancelled-then-let-go
    /// only after every live sub is detached (see `close()`).
    live: Option<Arc<LiveEngine>>,
}

/// JS-facing handle to a Nook database file.
#[napi(js_name = "Database")]
pub struct JsDatabase {
    inner: Mutex<Option<DbHandle>>,
    /// Live subscriptions registered via `live()`, keyed by the opaque
    /// `live-<n>` id. Holds the core `SubId` (to `cancel` through the
    /// engine) and the `Arc<TsfnSink>` (to `mark_closed` on cancel,
    /// and to keep the `ThreadsafeFunction` alive while the sub is
    /// active — dropping it releases the JS callback). Separate from
    /// `inner` so a `live`/`liveCancel` never contends the data-op lock.
    live_subs: Mutex<HashMap<String, (SubId, Arc<TsfnSink>)>>,
    /// In-flight `db.transaction(cb)` sessions, keyed by the monotonic
    /// `i64` handle minted by `next_tx_id`. See [`TxSession`]. The lock is
    /// held only to look up, add or remove a session; work on a session
    /// runs under the session's own lock, on the blocking pool.
    ///
    /// Always locked AFTER `inner` (see `with_open_txs`), so `close()`
    /// can clear it atomically with marking the database closed: no
    /// transaction begun before `close()` can commit after it.
    tx_states: Mutex<HashMap<i64, Arc<Mutex<TxSession>>>>,
    /// Monotonic source of `db.transaction` handles. `i64` (not `u64`)
    /// so the NAPI surface returns a plain JS number-safe integer.
    /// Wraps after `i64::MAX` ops in one process (~292 billion years at
    /// 1 µs per txn) — accepted.
    next_tx_id: AtomicI64,
    /// The commit watcher registered by `watchCommits`, if any. Dropping
    /// the handle unregisters it and releases its JS callback.
    pub(crate) commit_watch: Mutex<Option<nookdb_core::ObserverHandle>>,
}

/// One in-flight `db.transaction(cb)`.
///
/// Each operation is applied, when it is called, to an [`Overlay`]: the
/// transaction's writes kept in memory on top of a committed snapshot. The
/// operation's result and errors are therefore those of the transaction so
/// far, and reads see its uncommitted writes, at the cost of that operation
/// alone. Holding a real redb write transaction across the JS callback's
/// awaits is not an option: it would block every other writer (and
/// deadlock a callback that awaits a write outside the transaction), and
/// redb's `WriteTransaction` is `!Send`.
///
/// The overlay does not hold the writer slot. When another write commits
/// while the transaction is open, the overlay goes stale; the next
/// operation rebuilds it by replaying `ops` on the latest committed state,
/// so the transaction keeps seeing other writers' commits. At commit the
/// buffered writes are written in one write transaction if the overlay is
/// still current, otherwise `ops` are replayed inside it (and the commit
/// fails if one of them no longer succeeds).
pub(crate) struct TxSession {
    /// Shared handle to the opened core DB, cloned at `begin` so a
    /// concurrent `close()` does not race an operation or the commit (the
    /// last in-flight `Arc` clone keeps the DB alive).
    db: Arc<CoreDatabase>,
    /// Compiled schema; `begin_write_txn` rejects a database opened
    /// without one.
    schema: Arc<SchemaIr>,
    /// The operations applied so far, in call order. A failed operation is
    /// not recorded.
    ops: Vec<PendingOp>,
    /// `ops` applied to a committed snapshot. `None` before the first
    /// operation, and after a failed rebuild (the next operation retries).
    overlay: Option<Overlay>,
    /// Set once the transaction is committed. An operation that was
    /// already waiting for the session lock then fails instead of running
    /// on a transaction that no longer exists.
    ended: bool,
    /// `false` keeps the commit out of the undo history.
    undoable: bool,
}

impl TxSession {
    /// The overlay, built on first use and rebuilt from `ops` when a commit
    /// landed since its snapshot.
    fn current_overlay(&mut self) -> Result<&mut Overlay, NookError> {
        if self
            .overlay
            .as_ref()
            .is_some_and(|o| self.db.overlay_is_current(o))
        {
            return self.overlay.as_mut().ok_or_else(missing_overlay);
        }
        self.overlay = None;
        let mut overlay = self.db.begin_overlay()?;
        overlay.apply(|tx| replay_ops(&self.db, &self.schema, tx, &self.ops))?;
        Ok(self.overlay.insert(overlay))
    }

    /// Applies `op` to the transaction and records it. A failing `op`
    /// leaves the transaction as it was.
    pub(crate) fn apply(&mut self, op: PendingOp) -> Result<OpOutcome, NookError> {
        let (db, schema) = (self.db.clone(), self.schema.clone());
        let outcome = self
            .current_overlay()?
            .apply(|tx| apply_op(&db, &schema, tx, &op))?;
        self.ops.push(op);
        Ok(outcome)
    }

    /// Runs the read `f` on `collection` as the transaction sees it.
    pub(crate) fn read<R>(
        &mut self,
        collection: &str,
        f: impl FnOnce(&Collection<'_>, &WriteTx<'_>) -> Result<R, NookError>,
    ) -> Result<R, NookError> {
        let (db, schema) = (self.db.clone(), self.schema.clone());
        let c = Collection::new(&db, &schema, collection)?;
        self.current_overlay()?.apply(|tx| f(&c, tx))
    }

    /// Commits the transaction in one write transaction and ends the
    /// session. Nothing is written when no operation was applied.
    fn commit(&mut self) -> Result<(), NookError> {
        self.ended = true;
        let ops = std::mem::take(&mut self.ops);
        let overlay = self.overlay.take();
        if ops.is_empty() {
            return Ok(());
        }
        let (db, schema) = (&self.db, &self.schema);
        db.commit_overlay_as(overlay, self.undoable, |tx| {
            replay_ops(db, schema, tx, &ops).map(|_| ())
        })
    }
}

/// Internal error for an overlay that `current_overlay` just checked.
fn missing_overlay() -> NookError {
    NookError::Transaction {
        msg: "transaction state lost".to_string(),
    }
}

/// One operation of a `db.transaction(cb)`. Each variant carries exactly
/// the inputs the corresponding `Collection` method needs, as received, so
/// the operation can be replayed.
pub(crate) enum PendingOp {
    /// `tx.insert(collection, docJson)` — schema-validated insert.
    Insert {
        collection: String,
        doc_json: String,
    },
    /// `tx.insertMany(collection, docsJson)` — schema-validated batch
    /// insert.
    InsertMany {
        collection: String,
        docs_json: String,
    },
    /// `tx.deleteMany(collection, filterJson)` — schema-aware filter
    /// delete.
    DeleteMany {
        collection: String,
        filter_json: String,
    },
    /// `tx.update(collection, filterJson, opsJson)` — operator update of
    /// every match.
    Update {
        collection: String,
        filter_json: String,
        ops_json: String,
    },
    /// `tx.upsert(collection, docJson)` — insert or full replace.
    Upsert {
        collection: String,
        doc_json: String,
    },
    /// Records a migration version in the ledger, committed together with
    /// the transaction's other ops.
    RecordMigration { version: u32 },
    /// `tx.putAttachment(...)`: stores a file in an attachment field.
    PutAttachment(crate::attachments::PutOp),
    /// `tx.removeAttachment(...)`: clears an attachment field.
    RemoveAttachment(crate::attachments::RemoveOp),
}

/// The result of one applied op.
pub(crate) enum OpOutcome {
    /// An op without a result (insert, ledger record), or no op at all.
    None,
    /// The metadata (JSON) an attachment put stored.
    Json(String),
    /// Whether an attachment remove changed the document.
    Flag(bool),
    /// Documents inserted, removed or updated.
    Count(usize),
    /// What an upsert did.
    Upsert(UpsertOutcome),
}

impl OpOutcome {
    const fn count(&self) -> usize {
        match self {
            Self::Count(n) => *n,
            Self::None | Self::Upsert(_) | Self::Json(_) | Self::Flag(_) => 0,
        }
    }
}

/// One `(key, value)` pair returned from `listCollection`.
#[napi(object)]
pub struct DbEntry {
    pub key: Buffer,
    pub value: Buffer,
}

/// Snapshot of the migration-version ledger (the core `Runner`).
#[napi(object)]
pub struct MigrateStatus {
    /// The highest applied version number, or 0 if none.
    pub current_version: u32,
    /// The number of applied migration versions.
    pub applied_count: u32,
}

/// Result of registering a live query via `live()`.
#[napi(object)]
pub struct LiveRegistration {
    /// Opaque id to pass to `liveCancel` to detach this subscription.
    pub subscription_id: String,
    /// The synchronously computed first snapshot envelope
    /// (`{"ok":true,"value":[…]}` | `{"ok":false,"error":"[kind] msg"}`),
    /// so the TS surface can populate `.value` without waiting for the
    /// first commit.
    pub initial_json: String,
}

#[napi]
impl JsDatabase {
    /// Opens the database at `path`, creating it if necessary. `":memory:"`
    /// opens a new in-memory database instead. `key`, 32 bytes, opens (or
    /// creates) an encrypted database; `[encryption]` for a wrong, missing
    /// or unexpected key.
    #[napi(factory)]
    pub async fn open(path: String, key: Option<Buffer>) -> napi::Result<Self> {
        let key = encryption_key(key.as_ref())?;
        let db = tokio::task::spawn_blocking(move || open_core(&path, key.as_ref()))
            .await
            .map_err(map_join_error)?
            .map_err(map_nook_error)?;
        Ok(Self {
            inner: Mutex::new(Some(DbHandle {
                db: Arc::new(db),
                schema: None,
                live: None,
            })),
            live_subs: Mutex::new(HashMap::new()),
            tx_states: Mutex::new(HashMap::new()),
            next_tx_id: AtomicI64::new(1),
            commit_watch: Mutex::new(None),
        })
    }

    /// Opens the database at `path` (or, for `":memory:"`, a new in-memory
    /// database) and binds it to the compiled schema
    /// described by `schema_descriptor` (the JSON descriptor produced by the
    /// TS `s.*` DSL). Required for the typed ops
    /// (`insert`/`find`/`findOne`/`count`/`delete`).
    ///
    /// Brings the secondary indexes in line with the schema before
    /// returning: indexes added since the last open are built from the
    /// stored documents and removed ones are dropped. Fails with a
    /// `[conflict]` error, leaving the file unchanged, if a new unique
    /// index would cover documents that already share a value.
    ///
    /// `options_json`, when given, is `{"changeLog": {"maxEntries"?: n,
    /// "maxAge"?: ms} | null}`: the change log is enabled before anything
    /// else is written, so migrations run afterwards are logged.
    ///
    /// `key`, 32 bytes, opens (or creates) an encrypted database, like
    /// `open`.
    #[napi(factory)]
    pub async fn open_with_schema(
        path: String,
        schema_descriptor: String,
        options_json: Option<String>,
        key: Option<Buffer>,
    ) -> napi::Result<Self> {
        let change_log =
            crate::history::parse_open_options(options_json.as_deref()).map_err(map_nook_error)?;
        let max_attachment_size = crate::attachments::parse_open_options(options_json.as_deref())
            .map_err(map_nook_error)?;
        let key = encryption_key(key.as_ref())?;
        let (db, schema) = tokio::task::spawn_blocking(move || {
            let db = open_core(&path, key.as_ref())?;
            if let Some(bytes) = max_attachment_size {
                db.set_max_attachment_size(bytes);
            }
            let schema = SchemaIr::compile(&schema_descriptor)?;
            if let Some(opts) = change_log {
                db.enable_change_log(opts)?;
            }
            sync_indexes(&db, &schema)?;
            Ok::<_, NookError>((db, schema))
        })
        .await
        .map_err(map_join_error)?
        .map_err(map_nook_error)?;
        let db = Arc::new(db);
        let schema = Arc::new(schema);
        // Live requires the compiled schema (its worker recomputes via
        // `Collection::find`), so the engine is built here and only here.
        // `LiveEngine::new` registers the reactive observer on `db`'s
        // notifier + spawns the single worker thread.
        let live = Some(LiveEngine::new(db.clone(), schema.clone()));
        Ok(Self {
            inner: Mutex::new(Some(DbHandle {
                db,
                schema: Some(schema),
                live,
            })),
            live_subs: Mutex::new(HashMap::new()),
            tx_states: Mutex::new(HashMap::new()),
            next_tx_id: AtomicI64::new(1),
            commit_watch: Mutex::new(None),
        })
    }

    /// Stores `value` under `(collection, key)`.
    ///
    /// Raw writes bypass validation and secondary indexes, so they are
    /// rejected with `[schema]` on a database opened with a schema, and
    /// with `[invalid_arg]` for a reserved internal collection.
    #[napi]
    pub async fn put(&self, collection: String, key: Buffer, value: Buffer) -> napi::Result<()> {
        let db = self.get_db_for_raw_write(&collection, "put")?;
        let key_vec: Vec<u8> = key.into();
        let value_vec: Vec<u8> = value.into();
        tokio::task::spawn_blocking(move || {
            db.write(|tx| tx.put(&collection, &key_vec, &value_vec))
        })
        .await
        .map_err(map_join_error)?
        .map_err(map_nook_error)
    }

    /// Retrieves the value at `(collection, key)`, or `null`.
    #[napi]
    pub async fn get(&self, collection: String, key: Buffer) -> napi::Result<Option<Buffer>> {
        let db = self.get_db()?;
        let key_vec: Vec<u8> = key.into();
        let opt = tokio::task::spawn_blocking(move || db.read(|tx| tx.get(&collection, &key_vec)))
            .await
            .map_err(map_join_error)?
            .map_err(map_nook_error)?;
        Ok(opt.map(Buffer::from))
    }

    /// Removes `(collection, key)`. Returns `true` if it existed.
    ///
    /// Rejected like `put` on a database opened with a schema or for a
    /// reserved internal collection.
    #[napi]
    pub async fn delete(&self, collection: String, key: Buffer) -> napi::Result<bool> {
        let db = self.get_db_for_raw_write(&collection, "delete")?;
        let key_vec: Vec<u8> = key.into();
        tokio::task::spawn_blocking(move || db.write(|tx| tx.delete(&collection, &key_vec)))
            .await
            .map_err(map_join_error)?
            .map_err(map_nook_error)
    }

    /// Returns every `(key, value)` pair in `collection`, in key order.
    #[napi(js_name = "listCollection")]
    pub async fn list_collection(&self, collection: String) -> napi::Result<Vec<DbEntry>> {
        let db = self.get_db()?;
        let entries =
            tokio::task::spawn_blocking(move || db.read(|tx| tx.list_collection(&collection)))
                .await
                .map_err(map_join_error)?
                .map_err(map_nook_error)?;
        Ok(entries
            .into_iter()
            .map(|(k, v)| DbEntry {
                key: Buffer::from(k),
                value: Buffer::from(v),
            })
            .collect())
    }

    /// Validates and stores `doc_json` (a single JSON document) in
    /// `collection`, maintaining every secondary index atomically.
    ///
    /// Requires the database to have been opened via `openWithSchema`.
    #[napi]
    pub async fn insert(&self, collection: String, doc_json: String) -> napi::Result<()> {
        let (db, schema) = self.get_db_and_schema()?;
        let doc = parse_doc(&doc_json).map_err(map_nook_error)?;
        tokio::task::spawn_blocking(move || {
            let c = Collection::new(&db, &schema, &collection)?;
            c.insert(&doc)
        })
        .await
        .map_err(map_join_error)?
        .map_err(map_nook_error)
    }

    /// Validates and stores every document of `docs_json` (a JSON array)
    /// in `collection` in one write transaction: all of them or none.
    /// Returns how many were inserted.
    ///
    /// An error names the first failing document: its message carries a
    /// `document {index}: ` prefix.
    ///
    /// Requires the database to have been opened via `openWithSchema`.
    #[napi(js_name = "insertMany")]
    pub async fn insert_many(&self, collection: String, docs_json: String) -> napi::Result<u32> {
        let (db, schema) = self.get_db_and_schema()?;
        let docs = parse_docs(&docs_json).map_err(map_nook_error)?;
        let n = tokio::task::spawn_blocking(move || {
            let c = Collection::new(&db, &schema, &collection)?;
            c.insert_many(&docs)
        })
        .await
        .map_err(map_join_error)?
        .map_err(map_nook_error)?;
        Ok(clamp_count(n))
    }

    /// Returns every document in `collection` matching `filter_json`, as
    /// one JSON array string (the TS surface parses it back).
    ///
    /// Requires the database to have been opened via `openWithSchema`.
    #[napi]
    pub async fn find(
        &self,
        collection: String,
        filter_json: String,
        options_json: Option<String>,
    ) -> napi::Result<String> {
        let (db, schema) = self.get_db_and_schema()?;
        let filter = parse_filter(&filter_json)?;
        let opts = parse_options(options_json)?;
        tokio::task::spawn_blocking(move || {
            let c = Collection::new(&db, &schema, &collection)?;
            c.find_json_with(&filter, &opts)
        })
        .await
        .map_err(map_join_error)?
        .map_err(map_nook_error)
    }

    /// Returns the first document in `collection` matching `filter_json` as a
    /// JSON string, or `null`.
    ///
    /// Requires the database to have been opened via `openWithSchema`.
    #[napi(js_name = "findOne")]
    pub async fn find_one(
        &self,
        collection: String,
        filter_json: String,
        options_json: Option<String>,
    ) -> napi::Result<Option<String>> {
        let (db, schema) = self.get_db_and_schema()?;
        let filter = parse_filter(&filter_json)?;
        let opts = parse_options(options_json)?;
        tokio::task::spawn_blocking(move || {
            let c = Collection::new(&db, &schema, &collection)?;
            c.find_one_json_with(&filter, &opts)
        })
        .await
        .map_err(map_join_error)?
        .map_err(map_nook_error)
    }

    /// Returns the number of documents in `collection` matching
    /// `filter_json`.
    ///
    /// Requires the database to have been opened via `openWithSchema`.
    #[napi]
    pub async fn count(
        &self,
        collection: String,
        filter_json: String,
        options_json: Option<String>,
    ) -> napi::Result<u32> {
        let (db, schema) = self.get_db_and_schema()?;
        let filter = parse_filter(&filter_json)?;
        let opts = parse_options(options_json)?;
        let n = tokio::task::spawn_blocking(move || {
            let c = Collection::new(&db, &schema, &collection)?;
            c.count_with(&filter, &opts)
        })
        .await
        .map_err(map_join_error)?
        .map_err(map_nook_error)?;
        Ok(clamp_count(n))
    }

    /// Runs `find(collection, filterJson, optionsJson)` and returns how it
    /// was executed, as a JSON string:
    /// `{ index, kind, sortedByIndex, residual, examined, returned }`.
    ///
    /// Requires the database to have been opened via `openWithSchema`.
    #[napi]
    pub async fn explain(
        &self,
        collection: String,
        filter_json: String,
        options_json: Option<String>,
    ) -> napi::Result<String> {
        let (db, schema) = self.get_db_and_schema()?;
        let filter = parse_filter(&filter_json)?;
        let opts = parse_options(options_json)?;
        let explain = tokio::task::spawn_blocking(move || {
            let c = Collection::new(&db, &schema, &collection)?;
            c.explain_with(&filter, &opts)
        })
        .await
        .map_err(map_join_error)?
        .map_err(map_nook_error)?;
        value_to_json(explain.to_json())
    }

    /// Full-text search: the documents of `collection` matching `query`,
    /// best first, as one JSON array of `{ "doc": {...}, "score": n }`.
    /// `options_json` is `{ limit?, offset?, filter?, fields? }`.
    ///
    /// Requires the database to have been opened via `openWithSchema`.
    #[napi]
    pub async fn search(
        &self,
        collection: String,
        query: String,
        options_json: Option<String>,
    ) -> napi::Result<String> {
        let (db, schema) = self.get_db_and_schema()?;
        let opts = parse_search_options(options_json)?;
        tokio::task::spawn_blocking(move || {
            let c = Collection::new(&db, &schema, &collection)?;
            c.search_json(&query, &opts)
        })
        .await
        .map_err(map_join_error)?
        .map_err(map_nook_error)
    }

    /// Runs `search(collection, query, optionsJson)` and returns how it was
    /// executed, as a JSON string:
    /// `{ kind: "search", fields, clauses, filtered, candidates, examined, returned }`.
    ///
    /// Requires the database to have been opened via `openWithSchema`.
    #[napi(js_name = "explainSearch")]
    pub async fn explain_search(
        &self,
        collection: String,
        query: String,
        options_json: Option<String>,
    ) -> napi::Result<String> {
        let (db, schema) = self.get_db_and_schema()?;
        let opts = parse_search_options(options_json)?;
        let plan = tokio::task::spawn_blocking(move || {
            let c = Collection::new(&db, &schema, &collection)?;
            c.explain_search(&query, &opts)
        })
        .await
        .map_err(map_join_error)?
        .map_err(map_nook_error)?;
        value_to_json(plan.to_json())
    }

    /// Deletes every document in `collection` matching `filter_json`,
    /// returning the number removed.
    ///
    /// Requires the database to have been opened via `openWithSchema`.
    #[napi(js_name = "deleteMany")]
    pub async fn delete_many(&self, collection: String, filter_json: String) -> napi::Result<u32> {
        let (db, schema) = self.get_db_and_schema()?;
        let filter = parse_filter(&filter_json)?;
        let n = tokio::task::spawn_blocking(move || {
            let c = Collection::new(&db, &schema, &collection)?;
            c.delete(&filter)
        })
        .await
        .map_err(map_join_error)?
        .map_err(map_nook_error)?;
        Ok(clamp_count(n))
    }

    /// Applies the update operators in `ops_json` (`$set`, `$unset`, `$inc`,
    /// `$push`, `$pull`; a plain object means `$set`) to every document in
    /// `collection` matching `filter_json`, atomically. Returns the number
    /// of matching documents.
    ///
    /// Requires the database to have been opened via `openWithSchema`.
    #[napi]
    pub async fn update(
        &self,
        collection: String,
        filter_json: String,
        ops_json: String,
    ) -> napi::Result<u32> {
        let (db, schema) = self.get_db_and_schema()?;
        let filter = parse_filter(&filter_json)?;
        let ops = parse_ops(&ops_json).map_err(map_nook_error)?;
        let n = tokio::task::spawn_blocking(move || {
            let c = Collection::new(&db, &schema, &collection)?;
            c.update(&filter, &ops)
        })
        .await
        .map_err(map_join_error)?
        .map_err(map_nook_error)?;
        Ok(clamp_count(n))
    }

    /// Inserts `doc_json` into `collection`, or replaces the stored
    /// document with the same id. Returns `"inserted"` or `"replaced"`.
    ///
    /// Requires the database to have been opened via `openWithSchema`.
    #[napi]
    pub async fn upsert(&self, collection: String, doc_json: String) -> napi::Result<String> {
        let (db, schema) = self.get_db_and_schema()?;
        let doc = parse_doc(&doc_json).map_err(map_nook_error)?;
        let outcome = tokio::task::spawn_blocking(move || {
            let c = Collection::new(&db, &schema, &collection)?;
            c.upsert(&doc)
        })
        .await
        .map_err(map_join_error)?
        .map_err(map_nook_error)?;
        Ok(outcome.as_str().to_string())
    }

    /// Begins a transaction and returns a monotonic `i64` handle.
    /// `txInsert`/`txInsertMany`/`txDeleteMany`/`txUpdate`/`txUpsert`/
    /// `txRecordMigration` apply operations to it, `txFind`/`txFindOne`/
    /// `txCount` read it, `commitWriteTxn` writes it atomically and
    /// `rollbackWriteTxn` discards it.
    ///
    /// Each operation runs when it is called against the transaction's
    /// state so far (see [`TxSession`]): its result, and any error, are
    /// those of the transaction at that point, and a failed operation
    /// leaves the transaction as it was. The commit fails only if another
    /// writer's commit made one of the operations fail on replay.
    ///
    /// Requires the database to have been opened via `openWithSchema`.
    #[napi(js_name = "beginWriteTxn")]
    // Async signature kept for JS-surface uniformity (every typed op is
    // `Promise<T>` even when the Rust body is sync).
    #[allow(unknown_lints, clippy::unused_async, clippy::unused_async_trait_impl)]
    ///
    /// `undoable: false` keeps the transaction out of the undo history.
    pub async fn begin_write_txn(&self, undoable: Option<bool>) -> napi::Result<i64> {
        // Validate the open-with-schema invariant up front so the
        // failure mode is "[schema] no schema" at begin.
        self.with_open_txs(|handle, txs| {
            let schema = handle.schema.clone().ok_or_else(no_schema_error)?;
            let id = self.next_tx_id.fetch_add(1, Ordering::SeqCst);
            txs.insert(
                id,
                Arc::new(Mutex::new(TxSession {
                    db: handle.db.clone(),
                    schema,
                    ops: Vec::new(),
                    overlay: None,
                    ended: false,
                    undoable: undoable.unwrap_or(true),
                })),
            );
            Ok(id)
        })
    }

    /// Inserts `doc_json` into `collection` within the transaction
    /// `txHandle`.
    ///
    /// # Errors
    ///
    /// Returns `[transaction]` with `unknown tx handle` if the handle
    /// was never `beginWriteTxn`'d or has already been committed /
    /// rolled back, or the insert's own validation / `[conflict]` errors.
    #[napi(js_name = "txInsert")]
    pub async fn tx_insert(
        &self,
        tx_handle: i64,
        collection: String,
        doc_json: String,
    ) -> napi::Result<()> {
        let op = PendingOp::Insert {
            collection,
            doc_json,
        };
        self.with_session(tx_handle, move |s| s.apply(op).map(|_| ()))
            .await
    }

    /// Inserts every document of `docs_json` (a JSON array) into
    /// `collection` within the transaction `txHandle`, all or none, and
    /// returns how many were inserted.
    ///
    /// # Errors
    ///
    /// As `txInsert`; the message names the failing document with a
    /// `document {index}: ` prefix.
    #[napi(js_name = "txInsertMany")]
    pub async fn tx_insert_many(
        &self,
        tx_handle: i64,
        collection: String,
        docs_json: String,
    ) -> napi::Result<u32> {
        let op = PendingOp::InsertMany {
            collection,
            docs_json,
        };
        let outcome = self.with_session(tx_handle, move |s| s.apply(op)).await?;
        Ok(clamp_count(outcome.count()))
    }

    /// Deletes every document in `collection` matching `filter_json`
    /// within the transaction `txHandle`, and returns how many it removed.
    ///
    /// # Errors
    ///
    /// Returns `[transaction]` with `unknown tx handle` if the handle
    /// is unknown, or the delete's own errors (e.g. `[invalid_arg]` for a
    /// malformed filter).
    #[napi(js_name = "txDeleteMany")]
    pub async fn tx_delete_many(
        &self,
        tx_handle: i64,
        collection: String,
        filter_json: String,
    ) -> napi::Result<u32> {
        let op = PendingOp::DeleteMany {
            collection,
            filter_json,
        };
        let outcome = self.with_session(tx_handle, move |s| s.apply(op)).await?;
        Ok(clamp_count(outcome.count()))
    }

    /// Applies the update operators `ops_json` to every document in
    /// `collection` matching `filter_json` within the transaction
    /// `txHandle`, and returns how many documents matched.
    ///
    /// # Errors
    ///
    /// As `txDeleteMany`, plus the update's own `[invalid_arg]` /
    /// `[schema]` / `[conflict]` errors.
    #[napi(js_name = "txUpdate")]
    pub async fn tx_update(
        &self,
        tx_handle: i64,
        collection: String,
        filter_json: String,
        ops_json: String,
    ) -> napi::Result<u32> {
        let op = PendingOp::Update {
            collection,
            filter_json,
            ops_json,
        };
        let outcome = self.with_session(tx_handle, move |s| s.apply(op)).await?;
        Ok(clamp_count(outcome.count()))
    }

    /// Inserts `doc_json` into `collection`, or replaces the document with
    /// the same id, within the transaction `txHandle`. Returns `"inserted"`
    /// or `"replaced"` (a document written earlier in the transaction
    /// counts as existing).
    ///
    /// # Errors
    ///
    /// As `txDeleteMany`, plus the upsert's own validation and
    /// `[conflict]` errors.
    #[napi(js_name = "txUpsert")]
    pub async fn tx_upsert(
        &self,
        tx_handle: i64,
        collection: String,
        doc_json: String,
    ) -> napi::Result<String> {
        let op = PendingOp::Upsert {
            collection,
            doc_json,
        };
        match self.with_session(tx_handle, move |s| s.apply(op)).await? {
            OpOutcome::Upsert(o) => Ok(o.as_str().to_string()),
            _ => Err(map_nook_error(NookError::Transaction {
                msg: "upsert produced no outcome".to_string(),
            })),
        }
    }

    /// Records migration `version` in the ledger within the transaction
    /// `txHandle`, so a migration's writes and its ledger entry land (or
    /// roll back) together.
    ///
    /// # Errors
    ///
    /// Returns `[transaction]` with `unknown tx handle` if the handle is
    /// unknown, or `[migration]` if `version` is already applied.
    #[napi(js_name = "txRecordMigration")]
    pub async fn tx_record_migration(&self, tx_handle: i64, version: u32) -> napi::Result<()> {
        self.with_session(tx_handle, move |s| {
            s.apply(PendingOp::RecordMigration { version }).map(|_| ())
        })
        .await
    }

    /// Returns every document in `collection` matching `filter_json`, as
    /// seen by the transaction `txHandle` (its own uncommitted writes
    /// included), as one JSON array string.
    ///
    /// # Errors
    ///
    /// Returns `[transaction]` with `unknown tx handle` if the handle is
    /// unknown, or the read's own error.
    #[napi(js_name = "txFind")]
    pub async fn tx_find(
        &self,
        tx_handle: i64,
        collection: String,
        filter_json: String,
        options_json: Option<String>,
    ) -> napi::Result<String> {
        let filter = parse_filter(&filter_json)?;
        let opts = parse_options(options_json)?;
        self.with_session(tx_handle, move |s| {
            s.read(&collection, |c, tx| c.find_json_in_tx(tx, &filter, &opts))
        })
        .await
    }

    /// `txFind` returning only the first match as a JSON string, or
    /// `null`.
    ///
    /// # Errors
    ///
    /// As `txFind`.
    #[napi(js_name = "txFindOne")]
    pub async fn tx_find_one(
        &self,
        tx_handle: i64,
        collection: String,
        filter_json: String,
        options_json: Option<String>,
    ) -> napi::Result<Option<String>> {
        let filter = parse_filter(&filter_json)?;
        let opts = parse_options(options_json)?;
        self.with_session(tx_handle, move |s| {
            s.read(&collection, |c, tx| {
                c.find_one_json_in_tx(tx, &filter, &opts)
            })
        })
        .await
    }

    /// Counts documents in `collection` matching `filter_json`, as seen by
    /// the transaction (including its own uncommitted writes).
    ///
    /// # Errors
    ///
    /// As `txFind`.
    #[napi(js_name = "txCount")]
    pub async fn tx_count(
        &self,
        tx_handle: i64,
        collection: String,
        filter_json: String,
        options_json: Option<String>,
    ) -> napi::Result<u32> {
        let filter = parse_filter(&filter_json)?;
        let opts = parse_options(options_json)?;
        let n = self
            .with_session(tx_handle, move |s| {
                s.read(&collection, |c, tx| c.count_in_tx(tx, &filter, &opts))
            })
            .await?;
        Ok(clamp_count(n))
    }

    /// `search` as seen by the transaction `txHandle`: its own uncommitted
    /// writes are searched too.
    ///
    /// # Errors
    ///
    /// As `txFind`.
    #[napi(js_name = "txSearch")]
    pub async fn tx_search(
        &self,
        tx_handle: i64,
        collection: String,
        query: String,
        options_json: Option<String>,
    ) -> napi::Result<String> {
        let opts = parse_search_options(options_json)?;
        self.with_session(tx_handle, move |s| {
            s.read(&collection, |c, tx| c.search_json_in_tx(tx, &query, &opts))
        })
        .await
    }

    /// Writes the transaction `txHandle` atomically, in one write
    /// transaction, and ends it. On failure nothing is written.
    ///
    /// After commit (success OR failure), the handle is no longer
    /// valid — a subsequent `tx_*` call surfaces
    /// `[transaction] unknown tx handle`.
    ///
    /// # Errors
    ///
    /// Returns `[transaction]` with `unknown tx handle` if the handle
    /// is unknown, or the error of an operation that fails when replayed
    /// after another writer's commit (typed `[schema]`, `[conflict]`, …),
    /// or a storage error.
    #[napi(js_name = "commitWriteTxn")]
    pub async fn commit_write_txn(&self, tx_handle: i64) -> napi::Result<()> {
        let session =
            self.with_open_txs(|_, txs| txs.remove(&tx_handle).ok_or_else(unknown_tx_error))?;
        tokio::task::spawn_blocking(move || {
            // Waits for an operation still running on this session.
            let mut state = session.lock().map_err(|_| poisoned_error())?;
            state.commit().map_err(map_nook_error)
        })
        .await
        .map_err(map_join_error)?
    }

    /// Discards the transaction `txHandle` without writing.
    /// Idempotent only for the FIRST call — a second
    /// `rollback_write_txn` on the same handle surfaces
    /// `[transaction] unknown tx handle`.
    ///
    /// # Errors
    ///
    /// Returns `[transaction]` with `unknown tx handle` if the handle
    /// is unknown.
    #[napi(js_name = "rollbackWriteTxn")]
    // Async signature kept for JS-surface uniformity; the body is a pure
    // in-memory `HashMap::remove` (no awaits).
    #[allow(unknown_lints, clippy::unused_async, clippy::unused_async_trait_impl)]
    pub async fn rollback_write_txn(&self, tx_handle: i64) -> napi::Result<()> {
        self.with_open_txs(|_, txs| {
            txs.remove(&tx_handle).ok_or_else(unknown_tx_error)?;
            Ok(())
        })
    }

    /// Returns a snapshot of the migration-version ledger (the core
    /// `Runner`).
    ///
    /// `Runner` needs only the `Database` (no schema), so this works whether
    /// the database was opened via `open` or `openWithSchema`.
    #[napi(js_name = "migrateStatus")]
    pub async fn migrate_status(&self) -> napi::Result<MigrateStatus> {
        let db = self.get_db()?;
        let status = tokio::task::spawn_blocking(move || Runner::new(&db).status())
            .await
            .map_err(map_join_error)?
            .map_err(map_nook_error)?;
        Ok(MigrateStatus {
            current_version: status.current_version,
            applied_count: clamp_count(status.applied_count),
        })
    }

    /// Records the given migration versions in the ledger via the core
    /// `Runner` (read-merge-write in a single write transaction).
    ///
    /// Already-applied versions are silently skipped.
    #[napi(js_name = "migrateRun")]
    pub async fn migrate_run(&self, versions: Vec<u32>) -> napi::Result<()> {
        let db = self.get_db()?;
        tokio::task::spawn_blocking(move || Runner::new(&db).run(&versions))
            .await
            .map_err(map_join_error)?
            .map_err(map_nook_error)
    }

    /// Checks the migration versions `versions` against the ledger and
    /// returns the pending ones in ascending order (the order to run them
    /// in). Fails with `[migration]` on a duplicate or zero version, or a
    /// pending version below the highest applied one.
    #[napi(js_name = "migratePlan")]
    pub async fn migrate_plan(&self, versions: Vec<u32>) -> napi::Result<Vec<u32>> {
        let db = self.get_db()?;
        tokio::task::spawn_blocking(move || Runner::new(&db).plan(&versions))
            .await
            .map_err(map_join_error)?
            .map_err(map_nook_error)
    }

    /// Returns the versions in `versions` that are not applied yet, in the
    /// given order.
    #[napi(js_name = "migrateListPending")]
    pub async fn migrate_list_pending(&self, versions: Vec<u32>) -> napi::Result<Vec<u32>> {
        let db = self.get_db()?;
        tokio::task::spawn_blocking(move || Runner::new(&db).list_pending(&versions))
            .await
            .map_err(map_join_error)?
            .map_err(map_nook_error)
    }

    /// Returns every distinct collection name observed in the `entries`
    /// table by scanning composite-key prefixes (`{name}\0{user_key}`).
    /// Reserved internal collections (the migration ledger) are omitted.
    /// Used by the CLI `inspect` command. Cheap on small DBs; O(N)
    /// on large DBs.
    #[napi(js_name = "listCollectionNames")]
    pub async fn list_collection_names(&self) -> napi::Result<Vec<String>> {
        let db = self.get_db()?;
        let names = tokio::task::spawn_blocking(move || {
            db.read(|tx| {
                let entries = tx.list_entries_raw()?;
                let mut seen = std::collections::BTreeSet::new();
                for (k, _v) in entries {
                    if let Some(pos) = k.iter().position(|b| *b == 0) {
                        if let Ok(name) = std::str::from_utf8(&k[..pos]) {
                            if !is_reserved_collection(name) {
                                seen.insert(name.to_string());
                            }
                        }
                    }
                }
                Ok::<_, nookdb_core::NookError>(seen.into_iter().collect::<Vec<_>>())
            })
        })
        .await
        .map_err(map_join_error)?
        .map_err(map_nook_error)?;
        Ok(names)
    }

    /// Returns the applied migration versions in ascending order. Used by
    /// the CLI's `migrate status` command.
    #[napi(js_name = "migrateListApplied")]
    pub async fn migrate_list_applied(&self) -> napi::Result<Vec<u32>> {
        let db = self.get_db()?;
        let list = tokio::task::spawn_blocking(move || Runner::new(&db).list_applied())
            .await
            .map_err(map_join_error)?
            .map_err(map_nook_error)?;
        Ok(list)
    }

    /// Streams a portable `.nbkp` snapshot to `destPath`. Atomic write
    /// (`.tmp` + fsync + rename). If the DB was opened with a schema,
    /// the schema hash is recorded in the backup header.
    #[napi]
    pub async fn backup(&self, dest_path: String) -> napi::Result<JsBackupStats> {
        let (db, schema) = self.get_db_and_optional_schema()?;
        let schema_hash = schema.as_ref().map(|s| s.schema_hash());
        let path = PathBuf::from(dest_path);
        let stats = tokio::task::spawn_blocking(move || backup_to_path(&db, &path, schema_hash))
            .await
            .map_err(map_join_error)?
            .map_err(map_nook_error)?;
        Ok(JsBackupStats {
            entry_count: i64::try_from(stats.entry_count).unwrap_or(i64::MAX),
            bytes_written: i64::try_from(stats.bytes_written).unwrap_or(i64::MAX),
        })
    }

    /// Restores `srcPath` into this DB per `opts`. The DB's current
    /// schema hash (if any) is forwarded as `current_schema_hash`.
    #[napi]
    pub async fn restore(
        &self,
        src_path: String,
        opts: Option<JsRestoreOptions>,
    ) -> napi::Result<JsRestoreStats> {
        let (db, schema) = self.get_db_and_optional_schema()?;
        let current_schema_hash = schema.as_ref().map(|s| s.schema_hash());
        let opts = opts.unwrap_or(JsRestoreOptions {
            allow_overwrite: None,
            skip_schema_check: None,
            backup_key: None,
        });
        let restore_opts = RestoreOptions {
            allow_overwrite: opts.allow_overwrite.unwrap_or(false),
            skip_schema_check: opts.skip_schema_check.unwrap_or(false),
            current_schema_hash,
            backup_key: encryption_key(opts.backup_key.as_ref())?,
        };
        let path = PathBuf::from(src_path);
        let stats = tokio::task::spawn_blocking(move || {
            let stats = restore_from_path(&db, &path, restore_opts)?;
            // Restore empties the index table; rebuild the declared
            // indexes over the restored documents. If a unique index does
            // not hold over them (possible only with `skipSchemaCheck` or a
            // backup taken without a schema), this returns the conflict
            // although the restore itself has committed; every typed open
            // of the file then fails the same way until the data is fixed.
            // References are verified again over the restored documents,
            // with the same caveat.
            if let Some(schema) = &schema {
                sync_indexes(&db, schema)?;
                verify_references(&db, schema)?;
            }
            Ok::<_, NookError>(stats)
        })
        .await
        .map_err(map_join_error)?
        .map_err(map_nook_error)?;
        Ok(JsRestoreStats {
            entry_count: i64::try_from(stats.entry_count).unwrap_or(i64::MAX),
            bytes_read: i64::try_from(stats.bytes_read).unwrap_or(i64::MAX),
        })
    }

    /// Re-encrypts the database with `key` (32 bytes), or decrypts it for
    /// `null`, in one write transaction. Indexes are rebuilt in the same
    /// transaction when the database was opened with a schema.
    ///
    /// Fails with `[encryption]` when the database is not encrypted and a
    /// key is given (encrypt by restoring a backup into a new database
    /// opened with the key instead).
    #[napi]
    pub async fn rekey(&self, key: Option<Buffer>) -> napi::Result<()> {
        let (db, schema) = self.get_db_and_optional_schema()?;
        let key = encryption_key(key.as_ref())?;
        tokio::task::spawn_blocking(move || db.rekey(key.as_ref(), schema.as_deref()))
            .await
            .map_err(map_join_error)?
            .map_err(map_nook_error)
    }

    /// `true` when the database is encrypted at rest.
    #[napi(js_name = "isEncrypted")]
    pub fn is_encrypted(&self) -> napi::Result<bool> {
        Ok(self.get_db()?.is_encrypted())
    }

    /// Verifies the references the schema declares against the stored
    /// documents, once per reference: a reference added since the last
    /// verification (or retargeted) is checked by reading its collection,
    /// and recorded as verified. Costs one small read when nothing is new.
    /// The `nookdb` package calls it from `open`, after the migrations.
    ///
    /// Fails with `[reference]`, recording nothing, when a stored document
    /// references a document that does not exist; the message lists the
    /// first such documents.
    ///
    /// Requires the database to have been opened via `openWithSchema`.
    #[napi(js_name = "verifyReferences")]
    pub async fn verify_references(&self) -> napi::Result<()> {
        let (db, schema) = self.get_db_and_schema()?;
        tokio::task::spawn_blocking(move || verify_references(&db, &schema).map(|_| ()))
            .await
            .map_err(map_join_error)?
            .map_err(map_nook_error)
    }

    /// Registers a live query on `collection` filtered by `filter_json`.
    ///
    /// `kind` picks what the query computes: `"list"` (the default) for the
    /// matching documents, `"one"` for the first match or `null`, `"count"`
    /// for the number of matches, `"aggregate"` for the rows of an
    /// aggregation (then `options_json` is the aggregation without its
    /// filter), `"search"` for full-text search results
    /// (then `options_json` is `{ query, limit?, offset?, fields? }` and
    /// `filter_json` the search filter). It is the last parameter so callers
    /// that predate it keep working.
    ///
    /// Returns `{ subscriptionId, initialJson }`: `initialJson` is the
    /// **synchronously** computed first snapshot envelope
    /// (`{"ok":true,"value":…}` | `{"ok":false,"error":"[kind] msg"}`),
    /// and every subsequent recompute (on a matching commit) is pushed
    /// to `on_emit` carrying the same envelope shape. Envelopes are
    /// produced verbatim by core — this surface does not reshape them.
    ///
    /// Requires the database to have been opened via `openWithSchema`
    /// (the reactive engine recomputes via the typed `Collection::find`).
    #[napi]
    pub async fn live(
        &self,
        collection: String,
        filter_json: String,
        options_json: Option<String>,
        // Inline (not the `crate::live::EmitTsfn` alias) so napi-derive's
        // TS codegen resolves it to a proper JS function type in the
        // generated `.d.ts` (an alias identifier would be emitted
        // verbatim and left undefined). Same concrete type as `EmitTsfn`.
        on_emit: ThreadsafeFunction<String, (), String, Status, false>,
        kind: Option<String>,
    ) -> napi::Result<LiveRegistration> {
        let kind = kind
            .as_deref()
            .map_or(Ok(LiveKind::List), LiveKind::parse)
            .map_err(map_nook_error)?;
        let engine = self.get_live_engine()?;
        let filter: serde_json::Value = serde_json::from_str(&filter_json).map_err(|e| {
            map_nook_error(NookError::Schema {
                msg: format!("invalid filter JSON: {e}"),
            })
        })?;
        // A live aggregate carries its aggregation, and a search its own
        // options (the query among them), where other kinds carry their
        // query options.
        let spec = match kind {
            LiveKind::Aggregate => {
                LiveSpec::Aggregate(parse_aggregate_spec(&filter_json, options_json.as_deref())?)
            }
            LiveKind::Search => {
                let (query, mut search) =
                    SearchOptions::parse_live(options_json.as_deref()).map_err(map_nook_error)?;
                search.filter = filter;
                LiveSpec::Search(query, search)
            }
            _ => LiveSpec::Query(filter, parse_options(options_json)?),
        };
        let sink = Arc::new(TsfnSink::new(on_emit));
        let sink_dyn: Arc<dyn nookdb_core::live::EmitSink> = sink.clone();
        // `register` computes the initial snapshot synchronously via
        // `Collection::find` (a blocking redb read) — run it on the
        // blocking pool like every other typed op so the async runtime
        // isn't stalled.
        let (engine, sub, initial) = tokio::task::spawn_blocking(move || {
            let (sub, initial) = match spec {
                LiveSpec::Query(filter, opts) => {
                    engine.register_kind(&collection, kind, filter, opts, sink_dyn)
                }
                LiveSpec::Aggregate(agg) => engine.register_aggregate(&collection, agg, sink_dyn),
                LiveSpec::Search(query, search) => {
                    engine.register_search(&collection, query, search, sink_dyn)
                }
            };
            (engine, sub, initial)
        })
        .await
        .map_err(map_join_error)?;
        // `close()` may have run while the snapshot was computed. Check
        // and record under the `inner` lock (the order `close()` uses), so
        // the sub is either registered before `close()` drains the
        // registry or never registered at all.
        let id = next_live_id();
        let closed_engine = {
            let guard = self.inner.lock().map_err(|_| poisoned_error())?;
            let open = guard.is_some();
            if open {
                self.live_registry_insert(id.clone(), sub, sink.clone());
                // The handle still owns an engine clone, so this drop is
                // never the last one (which would join the worker thread).
                drop(engine);
                drop(guard);
                None
            } else {
                drop(guard);
                Some(engine)
            }
        };
        if let Some(engine) = closed_engine {
            sink.mark_closed();
            // Cancelling and dropping what may be the last engine clone
            // joins its worker thread: keep that off the async runtime.
            tokio::task::spawn_blocking(move || {
                engine.cancel(sub);
                drop(engine);
            })
            .await
            .map_err(map_join_error)?;
            return Err(map_nook_error(NookError::Closed));
        }
        Ok(LiveRegistration {
            subscription_id: id,
            initial_json: initial,
        })
    }

    /// Cancels the live subscription `subscription_id`. Idempotent: an
    /// unknown / already-cancelled id is a no-op.
    #[napi(js_name = "liveCancel")]
    pub fn live_cancel(&self, subscription_id: String) -> napi::Result<()> {
        if let Some((sub, sink)) = self.live_registry_remove(&subscription_id) {
            // Stop emissions immediately (worker may be mid-pass), then
            // drop the core sub through the engine if the db is still
            // open. Dropping `sink` here releases this sink's tsfn ref.
            sink.mark_closed();
            if let Ok(guard) = self.inner.lock() {
                if let Some(engine) = guard.as_ref().and_then(|h| h.live.as_ref()) {
                    engine.cancel(sub);
                }
            }
        }
        Ok(())
    }

    /// Releases the underlying file lock. Subsequent calls return
    /// `[closed] database is closed`. Transactions still open are
    /// discarded: committing one afterwards fails with `[closed]`.
    ///
    /// `close()` is a "no new operations" gate, not an abort. A call that
    /// already obtained an `Arc` clone via `get_db`/`get_db_and_schema`
    /// (i.e. is mid-flight in `spawn_blocking`) runs to completion; the
    /// underlying `CoreDatabase` (and its file lock) is released only when
    /// the last in-flight operation drops its `Arc` clone.
    #[napi]
    pub fn close(&self) -> napi::Result<()> {
        // Drop the guard before returning to satisfy significant_drop_tightening.
        {
            let mut guard = self.inner.lock().map_err(|_| poisoned_error())?;
            // Detach every live sub BEFORE releasing the handle: mark
            // each sink closed (so any in-flight worker pass becomes a
            // no-op + the sub is dropped) and cancel its core sub
            // through the still-present engine. Then `*guard = None`
            // drops the `DbHandle` → drops the last `Arc<LiveEngine>`
            // → its `Drop` joins the worker thread and unregisters the
            // reactive observer (graceful complete).
            if let Ok(mut subs) = self.live_subs.lock() {
                if let Some(engine) = guard.as_ref().and_then(|h| h.live.as_ref()) {
                    for (_, (sub, sink)) in subs.drain() {
                        sink.mark_closed();
                        engine.cancel(sub);
                    }
                } else {
                    subs.clear();
                }
            }
            *guard = None;
            if let Ok(mut watch) = self.commit_watch.lock() {
                watch.take();
            }
            // Discard every buffered transaction while still holding
            // `inner`: a later commit/read/write on one of these handles
            // fails with `[closed]`, and dropping the states releases
            // their database clones (and so the file lock).
            let txs = std::mem::take(&mut *self.tx_states.lock().map_err(|_| poisoned_error())?);
            drop(guard);
            drop(txs);
        }
        Ok(())
    }

    /// Runs `f` on the session of transaction `tx_handle`, on the blocking
    /// pool and under the session's lock (operations on one transaction
    /// run one at a time, in the order they take the lock).
    pub(crate) async fn with_session<R: Send + 'static>(
        &self,
        tx_handle: i64,
        f: impl FnOnce(&mut TxSession) -> Result<R, NookError> + Send + 'static,
    ) -> napi::Result<R> {
        let session =
            self.with_open_txs(|_, txs| txs.get(&tx_handle).cloned().ok_or_else(unknown_tx_error))?;
        tokio::task::spawn_blocking(move || {
            let mut state = session.lock().map_err(|_| poisoned_error())?;
            let result = if state.ended {
                Err(unknown_tx_error())
            } else {
                f(&mut state).map_err(map_nook_error)
            };
            drop(state);
            result
        })
        .await
        .map_err(map_join_error)?
    }

    /// Runs `f` on the open handle and the transaction registry, holding
    /// `inner` then `tx_states` (the lock order `close()` uses). Fails
    /// with `[closed]` once the database is closed.
    fn with_open_txs<R>(
        &self,
        f: impl FnOnce(&DbHandle, &mut HashMap<i64, Arc<Mutex<TxSession>>>) -> napi::Result<R>,
    ) -> napi::Result<R> {
        let guard = self.inner.lock().map_err(|_| poisoned_error())?;
        let handle = guard
            .as_ref()
            .ok_or_else(|| map_nook_error(NookError::Closed))?;
        let mut txs = self.tx_states.lock().map_err(|_| poisoned_error())?;
        let result = f(handle, &mut txs);
        drop(txs);
        drop(guard);
        result
    }

    /// Clones the shared `Arc<CoreDatabase>`, or maps `NookError::Closed`
    /// when the database has been closed. Used by the bytes ops and the
    /// migration ledger ops (neither needs a schema).
    pub(crate) fn get_db(&self) -> napi::Result<Arc<CoreDatabase>> {
        let guard = self.inner.lock().map_err(|_| poisoned_error())?;
        guard
            .as_ref()
            .map(|h| h.db.clone())
            .ok_or_else(|| map_nook_error(NookError::Closed))
    }

    /// Clones the shared `Arc<CoreDatabase>` for a raw `put`/`delete`.
    /// Rejects reserved internal collections (`[invalid_arg]`) and
    /// databases opened with a schema (`[schema]`), where a raw write
    /// would bypass validation and leave secondary indexes stale.
    fn get_db_for_raw_write(&self, collection: &str, op: &str) -> napi::Result<Arc<CoreDatabase>> {
        if is_reserved_collection(collection) {
            return Err(map_nook_error(NookError::InvalidArg {
                msg: format!("collection name \"{collection}\" is reserved for internal use"),
            }));
        }
        let (db, schema) = self.get_db_and_optional_schema()?;
        if schema.is_some() {
            return Err(map_nook_error(NookError::Schema {
                msg: format!(
                    "raw {op} is not available on a database opened with a schema; \
                     use the typed collection API"
                ),
            }));
        }
        Ok(db)
    }

    /// Clones the shared `Arc<CoreDatabase>` + optional `Arc<SchemaIr>` for
    /// backup/restore ops. Returns `[closed]` if the database is closed.
    /// Unlike `get_db_and_schema`, this succeeds even when the DB was opened
    /// without a schema (schema will be `None`).
    pub(crate) fn get_db_and_optional_schema(
        &self,
    ) -> napi::Result<(Arc<CoreDatabase>, Option<Arc<SchemaIr>>)> {
        // Clone the whole handle inside one expression so the guard drops
        // immediately (clippy::significant_drop_tightening), mirroring
        // `get_db_and_schema`.
        let handle = self
            .inner
            .lock()
            .map_err(|_| poisoned_error())?
            .as_ref()
            .cloned()
            .ok_or_else(|| map_nook_error(NookError::Closed))?;
        Ok((handle.db, handle.schema))
    }

    /// Clones the shared `Arc<CoreDatabase>` + `Arc<SchemaIr>` for a typed
    /// op. Returns `[closed]` if the database is closed, or a `[schema]`
    /// error if it was opened via the bytes-only `open` (no schema).
    pub(crate) fn get_db_and_schema(&self) -> napi::Result<(Arc<CoreDatabase>, Arc<SchemaIr>)> {
        // Resolve the whole handle clone in one expression so the guard
        // drops immediately (clippy::significant_drop_tightening); the
        // schema-absent branch runs lock-free.
        let handle = self
            .inner
            .lock()
            .map_err(|_| poisoned_error())?
            .as_ref()
            .cloned()
            .ok_or_else(|| map_nook_error(NookError::Closed))?;
        let schema = handle.schema.ok_or_else(no_schema_error)?;
        Ok((handle.db, schema))
    }

    /// Clones the shared `Arc<LiveEngine>` for a `live()` call. Maps
    /// `[closed]` if the database is closed, or `[schema]` if it was
    /// opened via the bytes-only `open` (no schema → no engine) —
    /// exactly mirroring `get_db_and_schema`'s two failure modes.
    fn get_live_engine(&self) -> napi::Result<Arc<LiveEngine>> {
        let handle = self
            .inner
            .lock()
            .map_err(|_| poisoned_error())?
            .as_ref()
            .cloned()
            .ok_or_else(|| map_nook_error(NookError::Closed))?;
        handle.live.ok_or_else(|| {
            map_nook_error(NookError::Schema {
                msg: "database opened without a schema; use open({ schema }) for live()"
                    .to_string(),
            })
        })
    }

    /// Records a freshly registered live sub. A poisoned registry lock
    /// drops the entry (the sub stays in core but can never be
    /// `liveCancel`led individually — still cancelled wholesale by
    /// `close()`); this only happens if another holder panicked.
    fn live_registry_insert(&self, id: String, sub: SubId, sink: Arc<TsfnSink>) {
        if let Ok(mut m) = self.live_subs.lock() {
            m.insert(id, (sub, sink));
        }
    }

    /// Removes and returns a live sub by id (for `liveCancel`).
    /// `None` if unknown / already removed (idempotent cancel) or the
    /// registry lock is poisoned.
    fn live_registry_remove(&self, id: &str) -> Option<(SubId, Arc<TsfnSink>)> {
        self.live_subs.lock().ok().and_then(|mut m| m.remove(id))
    }
}

/// Error for an internal mutex poisoned by a panicking holder.
pub(crate) fn poisoned_error() -> napi::Error {
    napi::Error::from_reason("[storage] internal mutex poisoned")
}

/// Error for a typed op on a database opened without a schema.
fn no_schema_error() -> napi::Error {
    map_nook_error(NookError::Schema {
        msg: "database opened without a schema; use open({ schema }) for typed operations"
            .to_string(),
    })
}

/// Error for a transaction handle that was never begun or has already
/// been committed or rolled back.
fn unknown_tx_error() -> napi::Error {
    napi::Error::from_reason("[transaction] unknown tx handle (already committed/rolled back?)")
}

/// Applies `op` to the write transaction `tx` and returns its outcome.
fn apply_op(
    db: &CoreDatabase,
    schema: &SchemaIr,
    tx: &mut WriteTx<'_>,
    op: &PendingOp,
) -> Result<OpOutcome, NookError> {
    Ok(match op {
        PendingOp::Insert {
            collection,
            doc_json,
        } => {
            Collection::new(db, schema, collection)?.insert_in_tx(tx, &parse_doc(doc_json)?)?;
            OpOutcome::None
        }
        PendingOp::InsertMany {
            collection,
            docs_json,
        } => OpOutcome::Count(
            Collection::new(db, schema, collection)?
                .insert_many_in_tx(tx, &parse_docs(docs_json)?)?,
        ),
        PendingOp::DeleteMany {
            collection,
            filter_json,
        } => {
            let filter = parse_filter_value(filter_json)?;
            OpOutcome::Count(Collection::new(db, schema, collection)?.delete_in_tx(tx, &filter)?)
        }
        PendingOp::Update {
            collection,
            filter_json,
            ops_json,
        } => {
            let filter = parse_filter_value(filter_json)?;
            let update = parse_ops(ops_json)?;
            OpOutcome::Count(
                Collection::new(db, schema, collection)?.update_in_tx(tx, &filter, &update)?,
            )
        }
        PendingOp::Upsert {
            collection,
            doc_json,
        } => OpOutcome::Upsert(
            Collection::new(db, schema, collection)?.upsert_in_tx(tx, &parse_doc(doc_json)?)?,
        ),
        PendingOp::RecordMigration { version } => {
            Runner::record_in_tx(tx, *version)?;
            OpOutcome::None
        }
        PendingOp::PutAttachment(op) => crate::attachments::apply_put(db, schema, tx, op)?,
        PendingOp::RemoveAttachment(op) => crate::attachments::apply_remove(db, schema, tx, op)?,
    })
}

/// Applies `ops`, in order, to the write transaction `tx`. Returns the
/// outcome of the last op ([`OpOutcome::None`] when there are none).
fn replay_ops(
    db: &CoreDatabase,
    schema: &SchemaIr,
    tx: &mut WriteTx<'_>,
    ops: &[PendingOp],
) -> Result<OpOutcome, NookError> {
    let mut last = OpOutcome::None;
    for op in ops {
        last = apply_op(db, schema, tx, op)?;
    }
    Ok(last)
}

/// Parses a document JSON string; a parse failure is a `[schema]` error.
fn parse_doc(doc_json: &str) -> Result<serde_json::Value, NookError> {
    serde_json::from_str(doc_json).map_err(|e| NookError::Schema {
        msg: format!("invalid document JSON: {e}"),
    })
}

/// Parses a JSON array of documents; a parse failure, or anything but an
/// array, is a `[schema]` error.
fn parse_docs(docs_json: &str) -> Result<Vec<serde_json::Value>, NookError> {
    match serde_json::from_str(docs_json) {
        Ok(serde_json::Value::Array(docs)) => Ok(docs),
        Ok(_) => Err(NookError::Schema {
            msg: "insertMany expects an array of documents".to_string(),
        }),
        Err(e) => Err(NookError::Schema {
            msg: format!("invalid documents JSON: {e}"),
        }),
    }
}

/// Parses a filter JSON string; a parse failure is a `[schema]` error.
fn parse_filter_value(filter_json: &str) -> Result<serde_json::Value, NookError> {
    serde_json::from_str(filter_json).map_err(|e| NookError::Schema {
        msg: format!("invalid filter JSON: {e}"),
    })
}

/// Parses an update-operators JSON string; a parse failure is an
/// `[invalid_arg]` error.
fn parse_ops(ops_json: &str) -> Result<serde_json::Value, NookError> {
    serde_json::from_str(ops_json).map_err(|e| NookError::InvalidArg {
        msg: format!("invalid update JSON: {e}"),
    })
}

/// Parses a filter JSON string, mapping a parse failure to a `[schema]`
/// error (a malformed query filter is a caller/schema-shaped fault).
fn parse_filter(filter_json: &str) -> napi::Result<serde_json::Value> {
    parse_filter_value(filter_json).map_err(map_nook_error)
}

/// Decodes the optional `optionsJson` wire payload into core `QueryOptions`.
/// `None`/empty → default. Decode errors map to a typed `[invalid_arg]`.
fn parse_options(options_json: Option<String>) -> napi::Result<nookdb_core::query::QueryOptions> {
    nookdb_core::query::QueryOptions::parse(options_json.as_deref()).map_err(map_nook_error)
}

/// What a `live()` call registers.
enum LiveSpec {
    /// A list / one / count query: its filter and options.
    Query(serde_json::Value, nookdb_core::query::QueryOptions),
    /// A live aggregation: its spec (the filter included).
    Aggregate(AggregateSpec),
    /// A full-text search: its query text and options.
    Search(String, SearchOptions),
}

/// Decodes the optional search `optionsJson` (`{ limit?, offset?, filter?,
/// fields? }`). Decode errors map to a typed `[invalid_arg]`.
fn parse_search_options(options_json: Option<String>) -> napi::Result<SearchOptions> {
    SearchOptions::parse(options_json.as_deref()).map_err(map_nook_error)
}

/// Serialises one document `Value` back to a JSON string. A serialisation
/// failure is mapped to `[corruption]` (the stored/decoded document could
/// not be re-encoded).
fn value_to_json(v: serde_json::Value) -> napi::Result<String> {
    serde_json::to_string(&v).map_err(|e| {
        map_nook_error(NookError::Corruption {
            msg: format!("failed to serialise document: {e}"),
        })
    })
}

/// Saturating `usize` → `u32` for count-shaped return values (NAPI has no
/// native `usize`; a result set larger than `u32::MAX` is not expected
/// in practice and would saturate rather than wrap).
fn clamp_count(n: usize) -> u32 {
    u32::try_from(n).unwrap_or(u32::MAX)
}

// ── Aggregations ───────────────────────────────────────────────────────────
//
// Every aggregation op takes the filter and the rest of the aggregation as
// separate JSON strings (`specJson`: `{ groupBy, count, sum, avg, min, max,
// sort, limit }`), the same split a live aggregate uses (`live(collection,
// filterJson, specJson, onEmit, "aggregate")`).

/// Builds a core [`AggregateSpec`] from the wire strings.
fn parse_aggregate_spec(filter_json: &str, spec_json: Option<&str>) -> napi::Result<AggregateSpec> {
    AggregateSpec::parse(parse_filter(filter_json)?, spec_json).map_err(map_nook_error)
}

#[napi]
impl JsDatabase {
    /// Runs an aggregation over `collection` and returns its rows as one
    /// JSON array.
    ///
    /// Requires the database to have been opened via `openWithSchema`.
    #[napi]
    pub async fn aggregate(
        &self,
        collection: String,
        filter_json: String,
        spec_json: String,
    ) -> napi::Result<String> {
        let (db, schema) = self.get_db_and_schema()?;
        let spec = parse_aggregate_spec(&filter_json, Some(&spec_json))?;
        tokio::task::spawn_blocking(move || {
            let c = Collection::new(&db, &schema, &collection)?;
            c.aggregate_json(&spec)
        })
        .await
        .map_err(map_join_error)?
        .map_err(map_nook_error)
    }

    /// Runs an aggregation and returns how it was executed, as a JSON
    /// string: `{ index, kind, residual, indexOnly, examined, groups,
    /// returned }`.
    ///
    /// Requires the database to have been opened via `openWithSchema`.
    #[napi(js_name = "explainAggregate")]
    pub async fn explain_aggregate(
        &self,
        collection: String,
        filter_json: String,
        spec_json: String,
    ) -> napi::Result<String> {
        let (db, schema) = self.get_db_and_schema()?;
        let spec = parse_aggregate_spec(&filter_json, Some(&spec_json))?;
        let explain = tokio::task::spawn_blocking(move || {
            let c = Collection::new(&db, &schema, &collection)?;
            c.explain_aggregate(&spec)
        })
        .await
        .map_err(map_join_error)?
        .map_err(map_nook_error)?;
        value_to_json(explain.to_json())
    }

    /// `aggregate` as seen by the transaction `txHandle`, including its own
    /// uncommitted writes.
    ///
    /// # Errors
    ///
    /// As `txFind`.
    #[napi(js_name = "txAggregate")]
    pub async fn tx_aggregate(
        &self,
        tx_handle: i64,
        collection: String,
        filter_json: String,
        spec_json: String,
    ) -> napi::Result<String> {
        let spec = parse_aggregate_spec(&filter_json, Some(&spec_json))?;
        self.with_session(tx_handle, move |s| {
            s.read(&collection, |c, tx| c.aggregate_json_in_tx(tx, &spec))
        })
        .await
    }
}
