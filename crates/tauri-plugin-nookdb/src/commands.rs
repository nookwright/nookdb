//! The plugin's Tauri commands (`plugin:nookdb|<name>`).
//!
//! Each command resolves the calling webview's [`Access`] from the ACL
//! scopes, then runs the matching [`Engine`] method on the blocking thread
//! pool (storage work never runs on the async runtime or the main thread).
//! Arguments arrive in camelCase (`filterJson`, `optionsJson`, ...), as
//! Tauri converts them.

// Tauri commands take their arguments by value (they are deserialized per call).
#![allow(clippy::needless_pass_by_value)]

use std::path::PathBuf;
use std::sync::Arc;

use tauri::ipc::{Channel, CommandScope, GlobalScope};
use tauri::{Runtime, State, Webview};

use crate::access::{Access, CollectionScope};
use crate::engine::{
    BackupStats, Engine, LiveRegistration, MigrateStatus, OpenInfo, RestoreOpts, RestoreStats,
};
use crate::error::{Error, Result};
use crate::wire::{OpenOptions, UndoStateWire};
use crate::Nook;

type Scope = CommandScope<CollectionScope>;
type Global = GlobalScope<CollectionScope>;

/// The merged command and global scope of the call.
fn access(scope: &Scope, global: &Global) -> Access {
    Access::from_scopes(
        scope
            .allows()
            .iter()
            .chain(global.allows())
            .map(AsRef::as_ref),
        scope
            .denies()
            .iter()
            .chain(global.denies())
            .map(AsRef::as_ref),
    )
}

/// Runs `f` on the blocking pool.
async fn blocking<T: Send + 'static>(
    engine: &Arc<Engine>,
    f: impl FnOnce(&Engine) -> Result<T> + Send + 'static,
) -> Result<T> {
    let engine = engine.clone();
    tauri::async_runtime::spawn_blocking(move || f(&engine))
        .await
        .map_err(|e| Error::transaction(format!("join error: {e}")))?
}

fn emit_to(channel: Channel<String>) -> crate::engine::Emit {
    Box::new(move |msg: &str| channel.send(msg.to_string()).is_ok())
}

fn to_u64(n: usize) -> u64 {
    u64::try_from(n).unwrap_or(u64::MAX)
}

// ── Connections ──────────────────────────────────────────────────────────

#[tauri::command]
pub async fn open<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Nook>,
    descriptor: String,
    options: Option<OpenOptions>,
) -> Result<OpenInfo> {
    let owner = webview.label().to_string();
    blocking(&state.engine, move |e| {
        e.open(&owner, &descriptor, options.unwrap_or_default())
    })
    .await
}

#[tauri::command]
pub async fn close<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Nook>,
    connection: u64,
) -> Result<()> {
    let owner = webview.label().to_string();
    blocking(&state.engine, move |e| e.close(&owner, connection)).await
}

// ── Collection operations ────────────────────────────────────────────────

#[tauri::command]
pub async fn insert(
    state: State<'_, Nook>,
    scope: Scope,
    global: Global,
    collection: String,
    doc_json: String,
) -> Result<()> {
    let a = access(&scope, &global);
    blocking(&state.engine, move |e| e.insert(&a, &collection, &doc_json)).await
}

#[tauri::command]
pub async fn insert_many(
    state: State<'_, Nook>,
    scope: Scope,
    global: Global,
    collection: String,
    docs_json: String,
) -> Result<u64> {
    let a = access(&scope, &global);
    blocking(&state.engine, move |e| {
        e.insert_many(&a, &collection, &docs_json).map(to_u64)
    })
    .await
}

#[tauri::command]
pub async fn find(
    state: State<'_, Nook>,
    scope: Scope,
    global: Global,
    collection: String,
    filter_json: String,
    options_json: Option<String>,
) -> Result<String> {
    let a = access(&scope, &global);
    blocking(&state.engine, move |e| {
        e.find(&a, &collection, &filter_json, options_json.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn find_one(
    state: State<'_, Nook>,
    scope: Scope,
    global: Global,
    collection: String,
    filter_json: String,
    options_json: Option<String>,
) -> Result<Option<String>> {
    let a = access(&scope, &global);
    blocking(&state.engine, move |e| {
        e.find_one(&a, &collection, &filter_json, options_json.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn count(
    state: State<'_, Nook>,
    scope: Scope,
    global: Global,
    collection: String,
    filter_json: String,
    options_json: Option<String>,
) -> Result<u64> {
    let a = access(&scope, &global);
    blocking(&state.engine, move |e| {
        e.count(&a, &collection, &filter_json, options_json.as_deref())
            .map(to_u64)
    })
    .await
}

#[tauri::command]
pub async fn explain(
    state: State<'_, Nook>,
    scope: Scope,
    global: Global,
    collection: String,
    filter_json: String,
    options_json: Option<String>,
) -> Result<String> {
    let a = access(&scope, &global);
    blocking(&state.engine, move |e| {
        e.explain(&a, &collection, &filter_json, options_json.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn search(
    state: State<'_, Nook>,
    scope: Scope,
    global: Global,
    collection: String,
    query: String,
    options_json: Option<String>,
) -> Result<String> {
    let a = access(&scope, &global);
    blocking(&state.engine, move |e| {
        e.search(&a, &collection, &query, options_json.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn explain_search(
    state: State<'_, Nook>,
    scope: Scope,
    global: Global,
    collection: String,
    query: String,
    options_json: Option<String>,
) -> Result<String> {
    let a = access(&scope, &global);
    blocking(&state.engine, move |e| {
        e.explain_search(&a, &collection, &query, options_json.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn aggregate(
    state: State<'_, Nook>,
    scope: Scope,
    global: Global,
    collection: String,
    filter_json: String,
    spec_json: String,
) -> Result<String> {
    let a = access(&scope, &global);
    blocking(&state.engine, move |e| {
        e.aggregate(&a, &collection, &filter_json, &spec_json)
    })
    .await
}

#[tauri::command]
pub async fn explain_aggregate(
    state: State<'_, Nook>,
    scope: Scope,
    global: Global,
    collection: String,
    filter_json: String,
    spec_json: String,
) -> Result<String> {
    let a = access(&scope, &global);
    blocking(&state.engine, move |e| {
        e.explain_aggregate(&a, &collection, &filter_json, &spec_json)
    })
    .await
}

#[tauri::command]
pub async fn delete_many(
    state: State<'_, Nook>,
    scope: Scope,
    global: Global,
    collection: String,
    filter_json: String,
) -> Result<u64> {
    let a = access(&scope, &global);
    blocking(&state.engine, move |e| {
        e.delete_many(&a, &collection, &filter_json).map(to_u64)
    })
    .await
}

#[tauri::command]
pub async fn update(
    state: State<'_, Nook>,
    scope: Scope,
    global: Global,
    collection: String,
    filter_json: String,
    ops_json: String,
) -> Result<u64> {
    let a = access(&scope, &global);
    blocking(&state.engine, move |e| {
        e.update(&a, &collection, &filter_json, &ops_json)
            .map(to_u64)
    })
    .await
}

#[tauri::command]
pub async fn upsert(
    state: State<'_, Nook>,
    scope: Scope,
    global: Global,
    collection: String,
    doc_json: String,
) -> Result<String> {
    let a = access(&scope, &global);
    blocking(&state.engine, move |e| e.upsert(&a, &collection, &doc_json)).await
}

// ── Transactions ─────────────────────────────────────────────────────────

#[tauri::command]
pub async fn begin_tx<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Nook>,
    connection: u64,
    undoable: Option<bool>,
) -> Result<u64> {
    let owner = webview.label().to_string();
    blocking(&state.engine, move |e| {
        e.begin_tx(&owner, connection, undoable.unwrap_or(true))
    })
    .await
}

#[tauri::command]
pub async fn commit_tx<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Nook>,
    tx: u64,
) -> Result<()> {
    let owner = webview.label().to_string();
    blocking(&state.engine, move |e| e.commit_tx(&owner, tx)).await
}

#[tauri::command]
pub async fn rollback_tx<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Nook>,
    tx: u64,
) -> Result<()> {
    let owner = webview.label().to_string();
    blocking(&state.engine, move |e| e.rollback_tx(&owner, tx)).await
}

#[tauri::command]
pub async fn tx_insert<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Nook>,
    scope: Scope,
    global: Global,
    tx: u64,
    collection: String,
    doc_json: String,
) -> Result<()> {
    let (owner, a) = (webview.label().to_string(), access(&scope, &global));
    blocking(&state.engine, move |e| {
        e.tx_insert(&owner, &a, tx, &collection, &doc_json)
    })
    .await
}

#[tauri::command]
pub async fn tx_insert_many<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Nook>,
    scope: Scope,
    global: Global,
    tx: u64,
    collection: String,
    docs_json: String,
) -> Result<u64> {
    let (owner, a) = (webview.label().to_string(), access(&scope, &global));
    blocking(&state.engine, move |e| {
        e.tx_insert_many(&owner, &a, tx, &collection, &docs_json)
            .map(to_u64)
    })
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn tx_find<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Nook>,
    scope: Scope,
    global: Global,
    tx: u64,
    collection: String,
    filter_json: String,
    options_json: Option<String>,
) -> Result<String> {
    let (owner, a) = (webview.label().to_string(), access(&scope, &global));
    blocking(&state.engine, move |e| {
        e.tx_find(
            &owner,
            &a,
            tx,
            &collection,
            &filter_json,
            options_json.as_deref(),
        )
    })
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn tx_find_one<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Nook>,
    scope: Scope,
    global: Global,
    tx: u64,
    collection: String,
    filter_json: String,
    options_json: Option<String>,
) -> Result<Option<String>> {
    let (owner, a) = (webview.label().to_string(), access(&scope, &global));
    blocking(&state.engine, move |e| {
        e.tx_find_one(
            &owner,
            &a,
            tx,
            &collection,
            &filter_json,
            options_json.as_deref(),
        )
    })
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn tx_count<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Nook>,
    scope: Scope,
    global: Global,
    tx: u64,
    collection: String,
    filter_json: String,
    options_json: Option<String>,
) -> Result<u64> {
    let (owner, a) = (webview.label().to_string(), access(&scope, &global));
    blocking(&state.engine, move |e| {
        e.tx_count(
            &owner,
            &a,
            tx,
            &collection,
            &filter_json,
            options_json.as_deref(),
        )
        .map(to_u64)
    })
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn tx_search<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Nook>,
    scope: Scope,
    global: Global,
    tx: u64,
    collection: String,
    query: String,
    options_json: Option<String>,
) -> Result<String> {
    let (owner, a) = (webview.label().to_string(), access(&scope, &global));
    blocking(&state.engine, move |e| {
        e.tx_search(&owner, &a, tx, &collection, &query, options_json.as_deref())
    })
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn tx_aggregate<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Nook>,
    scope: Scope,
    global: Global,
    tx: u64,
    collection: String,
    filter_json: String,
    spec_json: String,
) -> Result<String> {
    let (owner, a) = (webview.label().to_string(), access(&scope, &global));
    blocking(&state.engine, move |e| {
        e.tx_aggregate(&owner, &a, tx, &collection, &filter_json, &spec_json)
    })
    .await
}

#[tauri::command]
pub async fn tx_delete_many<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Nook>,
    scope: Scope,
    global: Global,
    tx: u64,
    collection: String,
    filter_json: String,
) -> Result<u64> {
    let (owner, a) = (webview.label().to_string(), access(&scope, &global));
    blocking(&state.engine, move |e| {
        e.tx_delete_many(&owner, &a, tx, &collection, &filter_json)
            .map(to_u64)
    })
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn tx_update<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Nook>,
    scope: Scope,
    global: Global,
    tx: u64,
    collection: String,
    filter_json: String,
    ops_json: String,
) -> Result<u64> {
    let (owner, a) = (webview.label().to_string(), access(&scope, &global));
    blocking(&state.engine, move |e| {
        e.tx_update(&owner, &a, tx, &collection, &filter_json, &ops_json)
            .map(to_u64)
    })
    .await
}

#[tauri::command]
pub async fn tx_upsert<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Nook>,
    scope: Scope,
    global: Global,
    tx: u64,
    collection: String,
    doc_json: String,
) -> Result<String> {
    let (owner, a) = (webview.label().to_string(), access(&scope, &global));
    blocking(&state.engine, move |e| {
        e.tx_upsert(&owner, &a, tx, &collection, &doc_json)
    })
    .await
}

#[tauri::command]
pub async fn tx_record_migration<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Nook>,
    tx: u64,
    version: u32,
) -> Result<()> {
    let owner = webview.label().to_string();
    blocking(&state.engine, move |e| {
        e.tx_record_migration(&owner, tx, version)
    })
    .await
}

// ── Migration ledger and maintenance ─────────────────────────────────────

#[tauri::command]
pub async fn migrate_status(state: State<'_, Nook>) -> Result<MigrateStatus> {
    blocking(&state.engine, Engine::migrate_status).await
}

#[tauri::command]
pub async fn migrate_run(state: State<'_, Nook>, versions: Vec<u32>) -> Result<()> {
    blocking(&state.engine, move |e| e.migrate_run(&versions)).await
}

#[tauri::command]
pub async fn migrate_plan(state: State<'_, Nook>, versions: Vec<u32>) -> Result<Vec<u32>> {
    blocking(&state.engine, move |e| e.migrate_plan(&versions)).await
}

#[tauri::command]
pub async fn migrate_list_pending(state: State<'_, Nook>, versions: Vec<u32>) -> Result<Vec<u32>> {
    blocking(&state.engine, move |e| e.migrate_list_pending(&versions)).await
}

#[tauri::command]
pub async fn migrate_list_applied(state: State<'_, Nook>) -> Result<Vec<u32>> {
    blocking(&state.engine, Engine::migrate_list_applied).await
}

#[tauri::command]
pub async fn list_collection_names(
    state: State<'_, Nook>,
    scope: Scope,
    global: Global,
) -> Result<Vec<String>> {
    let a = access(&scope, &global);
    blocking(&state.engine, move |e| e.list_collection_names(&a)).await
}

#[tauri::command]
pub async fn verify_references(state: State<'_, Nook>) -> Result<()> {
    blocking(&state.engine, Engine::verify_references).await
}

#[tauri::command]
pub async fn backup(
    state: State<'_, Nook>,
    scope: Scope,
    global: Global,
    path: String,
) -> Result<BackupStats> {
    let a = access(&scope, &global);
    let dest: PathBuf = state.resolve(&path)?;
    blocking(&state.engine, move |e| e.backup(&a, &dest)).await
}

#[tauri::command]
pub async fn restore(
    state: State<'_, Nook>,
    scope: Scope,
    global: Global,
    path: String,
    options: Option<RestoreOpts>,
) -> Result<RestoreStats> {
    let a = access(&scope, &global);
    let src: PathBuf = state.resolve(&path)?;
    blocking(&state.engine, move |e| {
        e.restore(&a, &src, options.unwrap_or_default())
    })
    .await
}

// ── Live queries ─────────────────────────────────────────────────────────

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn live<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Nook>,
    scope: Scope,
    global: Global,
    connection: u64,
    collection: String,
    filter_json: String,
    options_json: Option<String>,
    kind: Option<String>,
    on_emit: Channel<String>,
) -> Result<LiveRegistration> {
    let (owner, a) = (webview.label().to_string(), access(&scope, &global));
    let emit = emit_to(on_emit);
    blocking(&state.engine, move |e| {
        e.live(
            &owner,
            &a,
            connection,
            &collection,
            &filter_json,
            options_json.as_deref(),
            kind.as_deref(),
            emit,
        )
    })
    .await
}

#[tauri::command]
pub fn live_cancel<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Nook>,
    subscription_id: String,
) {
    state.engine.live_cancel(webview.label(), &subscription_id);
}

// ── Change log and undo ──────────────────────────────────────────────────

#[tauri::command]
pub async fn change_log_read(
    state: State<'_, Nook>,
    scope: Scope,
    global: Global,
    since: u64,
    limit: usize,
    collections: Option<Vec<String>>,
) -> Result<String> {
    let a = access(&scope, &global);
    blocking(&state.engine, move |e| {
        e.change_log_read(&a, since, limit, collections)
    })
    .await
}

#[tauri::command]
pub async fn undo(state: State<'_, Nook>, scope: Scope, global: Global) -> Result<String> {
    let a = access(&scope, &global);
    blocking(&state.engine, move |e| e.undo(&a)).await
}

#[tauri::command]
pub async fn redo(state: State<'_, Nook>, scope: Scope, global: Global) -> Result<String> {
    let a = access(&scope, &global);
    blocking(&state.engine, move |e| e.redo(&a)).await
}

#[tauri::command]
pub fn undo_state(state: State<'_, Nook>) -> Result<UndoStateWire> {
    state.engine.undo_state()
}

#[tauri::command]
pub async fn clear_undo(
    state: State<'_, Nook>,
    scope: Scope,
    global: Global,
) -> Result<UndoStateWire> {
    let a = access(&scope, &global);
    blocking(&state.engine, move |e| e.clear_undo(&a)).await
}

#[tauri::command]
pub async fn watch_commits<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Nook>,
    connection: u64,
    on_commit: Channel<String>,
) -> Result<UndoStateWire> {
    let owner = webview.label().to_string();
    let emit = emit_to(on_commit);
    blocking(&state.engine, move |e| {
        e.watch_commits(&owner, connection, emit)
    })
    .await
}

#[tauri::command]
pub fn unwatch_commits<R: Runtime>(webview: Webview<R>, state: State<'_, Nook>, connection: u64) {
    state.engine.unwatch_commits(webview.label(), connection);
}
