//! JS-facing `Database` class.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use napi::bindgen_prelude::Buffer;
use napi::threadsafe_function::ThreadsafeFunction;
use napi::Status;
use napi_derive::napi;
use nookdb_core::collection::{Collection, UpsertOutcome};
use nookdb_core::index::sync_indexes;
use nookdb_core::live::{LiveEngine, SubId};
use nookdb_core::migrate::{is_reserved_collection, Runner};
use nookdb_core::schema::ir::SchemaIr;
use nookdb_core::{
    backup_to_path, restore_from_path, Database as CoreDatabase, NookError, RestoreOptions,
};

use crate::backup::{JsBackupStats, JsRestoreOptions, JsRestoreStats};
use crate::error::{map_join_error, map_nook_error};
use crate::live::TsfnSink;

/// Source of unique, opaque live-subscription ids (`live-<n>`). A plain
/// monotonic counter — ids are never reused within a process, so a
/// stale `liveCancel(id)` after the sub already ended is a harmless
/// no-op (registry miss).
static LIVE_ID: AtomicU64 = AtomicU64::new(0);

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
    /// In-flight `db.transaction(cb)` write txns, keyed by the
    /// monotonic `i64` handle minted by `next_tx_id`. Each entry buffers
    /// pending ops in memory; on `commit_write_txn` the buffered ops are
    /// replayed inside a single `Database::write` closure (atomic
    /// commit/rollback). The buffer-then-replay shape sidesteps redb's
    /// `WriteTransaction: !Send` constraint + napi-rs async-callback
    /// complexity. Lock is held only for handle-table mutation
    /// (insert/remove/append-op); the actual commit drops the guard
    /// before doing redb work.
    ///
    /// Always locked AFTER `inner` (see `with_open_txs`), so `close()`
    /// can clear it atomically with marking the database closed: no
    /// transaction begun before `close()` can commit after it.
    tx_states: Mutex<HashMap<i64, WriteTxState>>,
    /// Monotonic source of `db.transaction` handles. `i64` (not `u64`)
    /// so the NAPI surface returns a plain JS number-safe integer.
    /// Wraps after `i64::MAX` ops in one process (~292 billion years at
    /// 1 µs per txn) — accepted.
    next_tx_id: AtomicI64,
}

/// State for one in-flight `db.transaction(cb)` write txn. The pending
/// ops accumulate as the TS callback awaits each `tx.*` call; on
/// commit they are replayed inside a single `Database::write` closure.
/// Sidesteps redb's `WriteTransaction: !Send` constraint + napi-rs
/// async-callback complexity by keeping the actual redb txn entirely
/// within the synchronous `commit_write_txn` blocking section.
struct WriteTxState {
    /// Shared handle to the opened core DB — cloned at `begin` so a
    /// concurrent `close()` does not race the commit replay (the last
    /// in-flight `Arc` clone keeps the DB alive).
    db_arc: Arc<CoreDatabase>,
    /// Compiled schema, needed at commit-time to construct a
    /// `Collection` for each pending op (typed insert/delete-many
    /// require it). `None` if the DB was opened without a schema — but
    /// in that case `begin_write_txn` rejects up front so the schema is
    /// always present when ops are buffered.
    schema: Arc<SchemaIr>,
    /// Ops buffered so far, in TS call order. Replayed in this order at
    /// commit-time.
    ops: Vec<PendingOp>,
}

/// One op buffered inside a `WriteTxState`. Each variant carries
/// exactly the inputs the corresponding `Collection` typed method
/// needs; the actual decode + validate happens at replay time so a
/// malformed op aborts the whole txn (no partial state). Cloned when a
/// read inside the transaction replays the buffer speculatively.
#[derive(Clone, PartialEq, Eq)]
enum PendingOp {
    /// `tx.insert(collection, docJson)` — schema-validated insert.
    Insert {
        collection: String,
        doc_json: String,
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
}

/// The result of the last op replayed by `replay_ops`.
enum OpOutcome {
    /// An op without a result (insert, ledger record), or no op at all.
    None,
    /// Documents removed or updated.
    Count(usize),
    /// What an upsert did.
    Upsert(UpsertOutcome),
}

impl OpOutcome {
    const fn count(&self) -> usize {
        match self {
            Self::Count(n) => *n,
            Self::None | Self::Upsert(_) => 0,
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
    /// Opens the database at `path`, creating it if necessary.
    #[napi(factory)]
    pub async fn open(path: String) -> napi::Result<Self> {
        let db = tokio::task::spawn_blocking(move || CoreDatabase::open(&path))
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
        })
    }

    /// Opens the database at `path` and binds it to the compiled schema
    /// described by `schema_descriptor` (the JSON descriptor produced by the
    /// TS `s.*` DSL). Required for the typed ops
    /// (`insert`/`find`/`findOne`/`count`/`delete`).
    ///
    /// Brings the secondary indexes in line with the schema before
    /// returning: indexes added since the last open are built from the
    /// stored documents and removed ones are dropped. Fails with a
    /// `[conflict]` error, leaving the file unchanged, if a new unique
    /// index would cover documents that already share a value.
    #[napi(factory)]
    pub async fn open_with_schema(path: String, schema_descriptor: String) -> napi::Result<Self> {
        let (db, schema) = tokio::task::spawn_blocking(move || {
            let db = CoreDatabase::open(&path)?;
            let schema = SchemaIr::compile(&schema_descriptor)?;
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

    /// Returns every document in `collection` matching `filter_json`, as a
    /// list of JSON strings (the TS surface parses them back).
    ///
    /// Requires the database to have been opened via `openWithSchema`.
    #[napi]
    pub async fn find(
        &self,
        collection: String,
        filter_json: String,
        options_json: Option<String>,
    ) -> napi::Result<Vec<String>> {
        let (db, schema) = self.get_db_and_schema()?;
        let filter = parse_filter(&filter_json)?;
        let opts = parse_options(options_json)?;
        let docs = tokio::task::spawn_blocking(move || {
            let c = Collection::new(&db, &schema, &collection)?;
            c.find_with(&filter, &opts)
        })
        .await
        .map_err(map_join_error)?
        .map_err(map_nook_error)?;
        docs_to_json(docs)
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
        let doc = tokio::task::spawn_blocking(move || {
            let c = Collection::new(&db, &schema, &collection)?;
            c.find_one_with(&filter, &opts)
        })
        .await
        .map_err(map_join_error)?
        .map_err(map_nook_error)?;
        doc.map(value_to_json).transpose()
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

    /// Begins a buffered write transaction and returns a monotonic
    /// `i64` handle. Subsequent `txInsert`/`txDeleteMany`/`txUpdate`/
    /// `txUpsert`/`txRecordMigration` ops are
    /// buffered against this handle; `commitWriteTxn` replays them
    /// atomically inside a single `Database::write` closure.
    /// `rollbackWriteTxn` discards the buffer without writing.
    ///
    /// Requires the database to have been opened via `openWithSchema`
    /// (typed ops need the compiled schema at commit-time).
    ///
    /// The buffer-then-replay shape exists because redb's
    /// `WriteTransaction` is `!Send` and napi-rs async callbacks cannot
    /// hold it across awaits.
    #[napi(js_name = "beginWriteTxn")]
    // Async signature kept for JS-surface uniformity (every typed op is
    // `Promise<T>` even when the Rust body is sync); see the surrounding
    // tx_* methods.
    #[allow(unknown_lints, clippy::unused_async, clippy::unused_async_trait_impl)]
    pub async fn begin_write_txn(&self) -> napi::Result<i64> {
        // Validate the open-with-schema invariant up front so the
        // failure mode is "[schema] no schema" at begin, not later at
        // commit (cleaner TS-side error path).
        self.with_open_txs(|handle, txs| {
            let schema = handle.schema.clone().ok_or_else(no_schema_error)?;
            let id = self.next_tx_id.fetch_add(1, Ordering::SeqCst);
            txs.insert(
                id,
                WriteTxState {
                    db_arc: handle.db.clone(),
                    schema,
                    ops: Vec::new(),
                },
            );
            Ok(id)
        })
    }

    /// Buffers an `insert` op against the in-flight write txn
    /// `txHandle`. Validation + storage write happen at commit-time
    /// inside the shared `Database::write` closure.
    ///
    /// # Errors
    ///
    /// Returns `[transaction]` with `unknown tx handle` if the handle
    /// was never `beginWriteTxn`'d or has already been committed /
    /// rolled back.
    #[napi(js_name = "txInsert")]
    // Async signature kept for JS-surface uniformity; the body is a pure
    // in-memory buffer push (no awaits).
    #[allow(unknown_lints, clippy::unused_async, clippy::unused_async_trait_impl)]
    pub async fn tx_insert(
        &self,
        tx_handle: i64,
        collection: String,
        doc_json: String,
    ) -> napi::Result<()> {
        self.with_open_txs(|_, txs| {
            txs.get_mut(&tx_handle)
                .ok_or_else(unknown_tx_error)?
                .ops
                .push(PendingOp::Insert {
                    collection,
                    doc_json,
                });
            Ok(())
        })
    }

    /// Buffers a `deleteMany` op against the in-flight write txn
    /// `txHandle` and returns how many documents it removes, as seen by
    /// the transaction so far: the buffered ops (including this one) are
    /// replayed in a write transaction that is then discarded.
    ///
    /// Pass `count = false` when the caller does not need the count: the
    /// op is then only buffered (constant time, no replay) and `0` is
    /// returned; any error it causes surfaces at the next read or at
    /// commit. Defaults to `true`.
    ///
    /// If computing the count fails, the op is removed from the buffer
    /// again before the error is returned, so a caller that catches the
    /// error can still commit the rest of the transaction.
    ///
    /// # Errors
    ///
    /// Returns `[transaction]` with `unknown tx handle` if the handle
    /// is unknown, or the typed error of any buffered op that fails to
    /// replay (e.g. `[conflict]` from an earlier insert, `[invalid_arg]`
    /// from this filter).
    #[napi(js_name = "txDeleteMany")]
    pub async fn tx_delete_many(
        &self,
        tx_handle: i64,
        collection: String,
        filter_json: String,
        count: Option<bool>,
    ) -> napi::Result<i64> {
        let op = PendingOp::DeleteMany {
            collection,
            filter_json,
        };
        let Some((db, schema, ops)) = self.buffer_op(tx_handle, &op, count.unwrap_or(true))? else {
            return Ok(0);
        };
        let outcome = self
            .replay_speculatively(tx_handle, &op, db, schema, ops)
            .await?;
        Ok(i64::try_from(outcome.count()).unwrap_or(i64::MAX))
    }

    /// Buffers an `update` op against the in-flight write txn `txHandle`
    /// and returns how many documents it matches, as seen by the
    /// transaction so far (the buffered ops are replayed in a write
    /// transaction that is then discarded). `count = false` skips the
    /// replay and returns `0`, like `txDeleteMany`.
    ///
    /// If computing the count fails, the op is removed from the buffer
    /// again before the error is returned.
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
        count: Option<bool>,
    ) -> napi::Result<i64> {
        let op = PendingOp::Update {
            collection,
            filter_json,
            ops_json,
        };
        let Some((db, schema, ops)) = self.buffer_op(tx_handle, &op, count.unwrap_or(true))? else {
            return Ok(0);
        };
        let outcome = self
            .replay_speculatively(tx_handle, &op, db, schema, ops)
            .await?;
        Ok(i64::try_from(outcome.count()).unwrap_or(i64::MAX))
    }

    /// Buffers an `upsert` op against the in-flight write txn `txHandle`
    /// and returns `"inserted"` or `"replaced"` as seen by the transaction
    /// so far (a document written earlier in the transaction counts as
    /// existing). The buffered ops are replayed in a write transaction that
    /// is then discarded; on failure the op is removed from the buffer
    /// again.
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
        let Some((db, schema, ops)) = self.buffer_op(tx_handle, &op, true)? else {
            return Ok(UpsertOutcome::Inserted.as_str().to_string());
        };
        match self
            .replay_speculatively(tx_handle, &op, db, schema, ops)
            .await?
        {
            OpOutcome::Upsert(o) => Ok(o.as_str().to_string()),
            OpOutcome::None | OpOutcome::Count(_) => Err(map_nook_error(NookError::Transaction {
                msg: "upsert replay produced no outcome".to_string(),
            })),
        }
    }

    /// Buffers a migration-ledger record for `version` against the
    /// in-flight write txn `txHandle`. At commit it is written in the same
    /// write transaction as the other buffered ops, so a migration's
    /// writes and its ledger entry land (or roll back) together. The
    /// commit fails with `[migration]` if `version` is already applied.
    ///
    /// # Errors
    ///
    /// Returns `[transaction]` with `unknown tx handle` if the handle is
    /// unknown.
    #[napi(js_name = "txRecordMigration")]
    // Async signature kept for JS-surface uniformity; the body is a pure
    // in-memory buffer push (no awaits).
    #[allow(unknown_lints, clippy::unused_async, clippy::unused_async_trait_impl)]
    pub async fn tx_record_migration(&self, tx_handle: i64, version: u32) -> napi::Result<()> {
        self.buffer_op(tx_handle, &PendingOp::RecordMigration { version }, false)
            .map(|_| ())
    }

    /// Returns every document in `collection` matching `filter_json`,
    /// as seen by the in-flight write txn `txHandle`: the buffered ops are
    /// replayed in a write transaction that is discarded after the read,
    /// so the result includes the transaction's own uncommitted writes.
    ///
    /// `options_json` (sort/limit/offset) is accepted for parity with the
    /// non-tx `find`.
    ///
    /// # Errors
    ///
    /// Returns `[transaction]` with `unknown tx handle` if the handle is
    /// unknown, the typed error of any buffered op that fails to replay,
    /// or the read's own error.
    #[napi(js_name = "txFind")]
    pub async fn tx_find(
        &self,
        tx_handle: i64,
        collection: String,
        filter_json: String,
        options_json: Option<String>,
    ) -> napi::Result<Vec<String>> {
        let (db, schema, pending) = self.tx_snapshot(tx_handle)?;
        let filter = parse_filter(&filter_json)?;
        let opts = parse_options(options_json)?;
        let docs = tokio::task::spawn_blocking(move || {
            db.write_discard(|tx| {
                replay_ops(&db, &schema, tx, &pending)?;
                Collection::new(&db, &schema, &collection)?.find_in_tx(tx, &filter, &opts)
            })
        })
        .await
        .map_err(map_join_error)?
        .map_err(map_nook_error)?;
        docs_to_json(docs)
    }

    /// `txFind` returning only the first match, or `null`. Sees the
    /// transaction's own uncommitted writes.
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
        let (db, schema, pending) = self.tx_snapshot(tx_handle)?;
        let filter = parse_filter(&filter_json)?;
        let opts = parse_options(options_json)?;
        let doc = tokio::task::spawn_blocking(move || {
            db.write_discard(|tx| {
                replay_ops(&db, &schema, tx, &pending)?;
                Collection::new(&db, &schema, &collection)?.find_one_in_tx(tx, &filter, &opts)
            })
        })
        .await
        .map_err(map_join_error)?
        .map_err(map_nook_error)?;
        doc.map(value_to_json).transpose()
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
        let (db, schema, pending) = self.tx_snapshot(tx_handle)?;
        let filter = parse_filter(&filter_json)?;
        let opts = parse_options(options_json)?;
        let n = tokio::task::spawn_blocking(move || {
            db.write_discard(|tx| {
                replay_ops(&db, &schema, tx, &pending)?;
                Collection::new(&db, &schema, &collection)?.count_in_tx(tx, &filter, &opts)
            })
        })
        .await
        .map_err(map_join_error)?
        .map_err(map_nook_error)?;
        Ok(clamp_count(n))
    }

    /// Replays the buffered ops for `txHandle` atomically inside one
    /// `Database::write` closure. The buffer is removed from the
    /// registry BEFORE the redb write runs (so the registry guard
    /// drops cleanly); a failure inside `write` rolls back the entire
    /// txn (every buffered op).
    ///
    /// After commit (success OR failure), the handle is no longer
    /// valid — a subsequent `tx_*` call surfaces
    /// `[transaction] unknown tx handle`.
    ///
    /// # Errors
    ///
    /// Returns `[transaction]` with `unknown tx handle` if the handle
    /// is unknown, or propagates the underlying op error verbatim
    /// (typed `[schema]`, `[conflict]`, `[storage]`, …).
    #[napi(js_name = "commitWriteTxn")]
    pub async fn commit_write_txn(&self, tx_handle: i64) -> napi::Result<()> {
        // Remove the state first so the registry guard drops before we
        // spawn_blocking onto the redb write path. A failed replay
        // still consumes the handle (txn already aborted; caller must
        // begin a new one).
        let state =
            self.with_open_txs(|_, txs| txs.remove(&tx_handle).ok_or_else(unknown_tx_error))?;
        let WriteTxState {
            db_arc,
            schema,
            ops,
        } = state;
        tokio::task::spawn_blocking(move || -> Result<(), NookError> {
            db_arc.write(|tx| replay_ops(&db_arc, &schema, tx, &ops).map(|_| ()))
        })
        .await
        .map_err(map_join_error)?
        .map_err(map_nook_error)
    }

    /// Discards the in-flight buffer for `txHandle` without writing.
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
        });
        let restore_opts = RestoreOptions {
            allow_overwrite: opts.allow_overwrite.unwrap_or(false),
            skip_schema_check: opts.skip_schema_check.unwrap_or(false),
            current_schema_hash,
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
            if let Some(schema) = &schema {
                sync_indexes(&db, schema)?;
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

    /// Registers a live query on `collection` filtered by `filter_json`.
    ///
    /// Returns `{ subscriptionId, initialJson }`: `initialJson` is the
    /// **synchronously** computed first snapshot envelope
    /// (`{"ok":true,"value":[…]}` | `{"ok":false,"error":"[kind] msg"}`),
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
    ) -> napi::Result<LiveRegistration> {
        let engine = self.get_live_engine()?;
        let filter: serde_json::Value = serde_json::from_str(&filter_json).map_err(|e| {
            map_nook_error(NookError::Schema {
                msg: format!("invalid filter JSON: {e}"),
            })
        })?;
        let opts = parse_options(options_json)?;
        let sink = Arc::new(TsfnSink::new(on_emit));
        let sink_dyn: Arc<dyn nookdb_core::live::EmitSink> = sink.clone();
        // `register` computes the initial snapshot synchronously via
        // `Collection::find` (a blocking redb read) — run it on the
        // blocking pool like every other typed op so the async runtime
        // isn't stalled.
        let (engine, sub, initial) = tokio::task::spawn_blocking(move || {
            let (sub, initial) = engine.register(&collection, filter, opts, sink_dyn);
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

    /// Appends `op` to the buffer of `tx_handle`. With `snapshot`, also
    /// returns what a speculative replay needs (copied under the same lock,
    /// so the copied buffer ends with exactly this op).
    #[allow(clippy::type_complexity)]
    fn buffer_op(
        &self,
        tx_handle: i64,
        op: &PendingOp,
        snapshot: bool,
    ) -> napi::Result<Option<(Arc<CoreDatabase>, Arc<SchemaIr>, Vec<PendingOp>)>> {
        self.with_open_txs(|_, txs| {
            let state = txs.get_mut(&tx_handle).ok_or_else(unknown_tx_error)?;
            state.ops.push(op.clone());
            if !snapshot {
                return Ok(None);
            }
            Ok(Some((
                state.db_arc.clone(),
                state.schema.clone(),
                state.ops.clone(),
            )))
        })
    }

    /// Replays `ops` (the buffer of `tx_handle`, ending with `op`) in a
    /// write transaction that is discarded, and returns the outcome of the
    /// last op. On failure `op` is taken off the buffer again, so a caller
    /// that catches the error can still commit the rest.
    async fn replay_speculatively(
        &self,
        tx_handle: i64,
        op: &PendingOp,
        db: Arc<CoreDatabase>,
        schema: Arc<SchemaIr>,
        ops: Vec<PendingOp>,
    ) -> napi::Result<OpOutcome> {
        let pushed_len = ops.len();
        let result = tokio::task::spawn_blocking(move || {
            db.write_discard(|tx| replay_ops(&db, &schema, tx, &ops))
        })
        .await
        .map_err(map_join_error)?;
        result.map_err(|e| {
            self.unbuffer_last_op(tx_handle, pushed_len, op);
            map_nook_error(e)
        })
    }

    /// Removes `op` from the buffer of `tx_handle` if it is still the last
    /// op, at position `len - 1`. A no-op when the transaction has ended
    /// or more ops were buffered since.
    fn unbuffer_last_op(&self, tx_handle: i64, len: usize, op: &PendingOp) {
        let Ok(mut guard) = self.tx_states.lock() else {
            return;
        };
        if let Some(state) = guard.get_mut(&tx_handle) {
            if state.ops.len() == len && state.ops.last() == Some(op) {
                state.ops.pop();
            }
        }
        drop(guard);
    }

    /// Copies what a speculative read needs from the in-flight write txn
    /// `tx_handle`, holding the registry lock only for the copy.
    fn tx_snapshot(
        &self,
        tx_handle: i64,
    ) -> napi::Result<(Arc<CoreDatabase>, Arc<SchemaIr>, Vec<PendingOp>)> {
        self.with_open_txs(|_, txs| {
            let state = txs.get(&tx_handle).ok_or_else(unknown_tx_error)?;
            Ok((
                state.db_arc.clone(),
                state.schema.clone(),
                state.ops.clone(),
            ))
        })
    }

    /// Runs `f` on the open handle and the transaction registry, holding
    /// `inner` then `tx_states` (the lock order `close()` uses). Fails
    /// with `[closed]` once the database is closed.
    fn with_open_txs<R>(
        &self,
        f: impl FnOnce(&DbHandle, &mut HashMap<i64, WriteTxState>) -> napi::Result<R>,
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
    fn get_db(&self) -> napi::Result<Arc<CoreDatabase>> {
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
    fn get_db_and_schema(&self) -> napi::Result<(Arc<CoreDatabase>, Arc<SchemaIr>)> {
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
fn poisoned_error() -> napi::Error {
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

/// Applies buffered transaction `ops`, in order, to the write
/// transaction `tx`. Returns the outcome of the last op
/// ([`OpOutcome::None`] when there are no ops).
fn replay_ops(
    db: &CoreDatabase,
    schema: &SchemaIr,
    tx: &mut nookdb_core::WriteTx<'_>,
    ops: &[PendingOp],
) -> Result<OpOutcome, NookError> {
    let mut last = OpOutcome::None;
    for op in ops {
        // Parse + validate + write inside the txn so a bad op aborts the
        // whole replay.
        last = match op {
            PendingOp::Insert {
                collection,
                doc_json,
            } => {
                Collection::new(db, schema, collection)?.insert_in_tx(tx, &parse_doc(doc_json)?)?;
                OpOutcome::None
            }
            PendingOp::DeleteMany {
                collection,
                filter_json,
            } => {
                let filter: serde_json::Value =
                    serde_json::from_str(filter_json).map_err(|e| NookError::Schema {
                        msg: format!("invalid filter JSON: {e}"),
                    })?;
                OpOutcome::Count(
                    Collection::new(db, schema, collection)?.delete_in_tx(tx, &filter)?,
                )
            }
            PendingOp::Update {
                collection,
                filter_json,
                ops_json,
            } => {
                let filter: serde_json::Value =
                    serde_json::from_str(filter_json).map_err(|e| NookError::Schema {
                        msg: format!("invalid filter JSON: {e}"),
                    })?;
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
        };
    }
    Ok(last)
}

/// Parses a document JSON string; a parse failure is a `[schema]` error.
fn parse_doc(doc_json: &str) -> Result<serde_json::Value, NookError> {
    serde_json::from_str(doc_json).map_err(|e| NookError::Schema {
        msg: format!("invalid document JSON: {e}"),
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
    serde_json::from_str(filter_json).map_err(|e| {
        map_nook_error(NookError::Schema {
            msg: format!("invalid filter JSON: {e}"),
        })
    })
}

/// Decodes the optional `optionsJson` wire payload into core `QueryOptions`.
/// `None`/empty → default. Decode errors map to a typed `[invalid_arg]`.
fn parse_options(options_json: Option<String>) -> napi::Result<nookdb_core::query::QueryOptions> {
    nookdb_core::query::QueryOptions::parse(options_json.as_deref()).map_err(map_nook_error)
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

/// Serialises a list of documents back to JSON strings.
fn docs_to_json(docs: Vec<serde_json::Value>) -> napi::Result<Vec<String>> {
    docs.into_iter().map(value_to_json).collect()
}

/// Saturating `usize` → `u32` for count-shaped return values (NAPI has no
/// native `usize`; a result set larger than `u32::MAX` is not expected
/// in practice and would saturate rather than wrap).
fn clamp_count(n: usize) -> u32 {
    u32::try_from(n).unwrap_or(u32::MAX)
}
