//! Change log, commit pings and undo/redo on the JS-facing `Database`.

use std::fmt::Write as _;
use std::sync::Arc;
use std::time::Duration;

use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi::Status;
use napi_derive::napi;
use nookdb_core::{
    ChangeLogOptions, CommitEvent, CommitObserver, LogEntry, LogPage, NookError, UndoOptions,
    UndoOutcome,
};
use serde_json::Value;

use crate::database::{poisoned_error, JsDatabase};
use crate::error::{map_join_error, map_nook_error};

fn invalid(msg: impl Into<String>) -> NookError {
    NookError::InvalidArg { msg: msg.into() }
}

fn parse_json(json: &str, what: &str) -> Result<Value, NookError> {
    serde_json::from_str(json).map_err(|e| invalid(format!("invalid {what} JSON: {e}")))
}

/// An optional non-negative integer field of `obj`.
fn opt_u64(obj: &Value, field: &str) -> Result<Option<u64>, NookError> {
    match obj.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_u64()
            .map(Some)
            .ok_or_else(|| invalid(format!("{field} must be a non-negative integer"))),
    }
}

/// Reads the change log settings from `openWithSchema`'s options JSON:
/// `{"changeLog": {"maxEntries"?, "maxAge"?} | null}`.
pub(crate) fn parse_open_options(
    json: Option<&str>,
) -> Result<Option<ChangeLogOptions>, NookError> {
    let Some(json) = json else { return Ok(None) };
    let v = parse_json(json, "open options")?;
    match v.get("changeLog") {
        None | Some(Value::Null) => Ok(None),
        Some(cl) if cl.is_object() => Ok(Some(ChangeLogOptions {
            max_entries: opt_u64(cl, "maxEntries")?,
            max_age: opt_u64(cl, "maxAge")?.map(Duration::from_millis),
            ..ChangeLogOptions::default()
        })),
        Some(_) => Err(invalid("changeLog must be an object")),
    }
}

/// Reads `enableUndo`'s options JSON: `{"collections"?: string[] | null,
/// "limit"?: n}`.
fn parse_undo_options(json: &str) -> Result<UndoOptions, NookError> {
    let v = parse_json(json, "undo options")?;
    let collections = match v.get("collections") {
        None | Some(Value::Null) => None,
        Some(Value::Array(items)) => Some(
            items
                .iter()
                .map(|i| {
                    i.as_str()
                        .map(str::to_string)
                        .ok_or_else(|| invalid("undo collections must be strings"))
                })
                .collect::<Result<Vec<_>, _>>()?,
        ),
        Some(_) => return Err(invalid("undo collections must be an array")),
    };
    let limit = opt_u64(&v, "limit")?.map_or(nookdb_core::undo::DEFAULT_UNDO_LIMIT, |l| {
        usize::try_from(l).unwrap_or(usize::MAX)
    });
    Ok(UndoOptions { collections, limit })
}

/// Appends a stored document (JSON text) or `null`.
fn push_doc(out: &mut String, bytes: Option<&[u8]>) -> Result<(), NookError> {
    match bytes {
        None => out.push_str("null"),
        Some(b) => out.push_str(std::str::from_utf8(b).map_err(|_| NookError::Corruption {
            msg: "stored document is not UTF-8 JSON".to_string(),
        })?),
    }
    Ok(())
}

fn push_entry(out: &mut String, e: &LogEntry) -> Result<(), NookError> {
    let id = if e.id.is_empty() {
        Value::Null
    } else {
        Value::String(String::from_utf8_lossy(&e.id).into_owned())
    };
    let _ = write!(
        out,
        "{{\"seq\":{},\"tx\":{},\"at\":{},\"collection\":{},\"op\":\"{}\",\"id\":{},\"before\":",
        e.seq,
        e.tx,
        e.at_ms,
        Value::String(e.collection.clone()),
        e.op.as_str(),
        id
    );
    push_doc(out, e.before.as_deref())?;
    out.push_str(",\"after\":");
    push_doc(out, e.after.as_deref())?;
    out.push('}');
    Ok(())
}

/// The JSON form of a page: `{entries, head, oldest, next}`. Documents are
/// embedded as their stored JSON text, without being re-encoded.
fn page_json(page: &LogPage) -> Result<String, NookError> {
    let mut out = String::from("{\"entries\":[");
    for (i, e) in page.entries.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        push_entry(&mut out, e)?;
    }
    let _ = write!(
        out,
        "],\"head\":{},\"oldest\":{},\"next\":{}}}",
        page.head, page.oldest, page.next
    );
    Ok(out)
}

fn outcome_json(o: &UndoOutcome) -> String {
    match o {
        UndoOutcome::Applied { collections } => {
            serde_json::json!({ "status": "applied", "collections": collections }).to_string()
        }
        UndoOutcome::Empty => r#"{"status":"empty"}"#.to_string(),
        UndoOutcome::Conflict {
            collection,
            id,
            reason,
        } => serde_json::json!({
            "status": "conflict",
            "collection": collection,
            "id": id,
            "reason": reason,
        })
        .to_string(),
    }
}

/// Seqs cross into JS as numbers; refuse a negative cursor.
fn seq_arg(v: i64) -> Result<u64, NookError> {
    u64::try_from(v).map_err(|_| invalid("since must be a non-negative integer"))
}

/// Calls a JS function after every commit that changed something.
struct CommitPing(ThreadsafeFunction<String, (), String, Status, false>);

impl CommitObserver for CommitPing {
    fn on_commit(&self, _ev: &CommitEvent) {
        // Never stall the committing thread on a busy event loop.
        let _ = self
            .0
            .call(String::new(), ThreadsafeFunctionCallMode::NonBlocking);
    }
}

/// Undo/redo availability, as returned by `undoState`.
#[napi(object)]
pub struct JsUndoState {
    pub can_undo: bool,
    pub can_redo: bool,
    pub undo_depth: u32,
    pub redo_depth: u32,
}

fn clamp(n: usize) -> u32 {
    u32::try_from(n).unwrap_or(u32::MAX)
}

#[napi]
impl JsDatabase {
    /// Reads up to `limit` change log entries with a seq above `since`,
    /// optionally only of the collections in `collections_json` (a JSON
    /// array). Resolves to the page as JSON:
    /// `{"entries":[…],"head":n,"oldest":n,"next":n}`.
    #[napi(js_name = "changeLogRead")]
    pub async fn change_log_read(
        &self,
        since: i64,
        limit: u32,
        collections_json: Option<String>,
    ) -> napi::Result<String> {
        let db = self.get_db()?;
        let since = seq_arg(since).map_err(map_nook_error)?;
        let collections: Option<Vec<String>> = collections_json
            .map(|j| {
                serde_json::from_str(&j)
                    .map_err(|e| invalid(format!("invalid collections JSON: {e}")))
            })
            .transpose()
            .map_err(map_nook_error)?;
        tokio::task::spawn_blocking(move || {
            let page = db.change_log_read(since, limit as usize, collections.as_deref())?;
            page_json(&page)
        })
        .await
        .map_err(map_join_error)?
        .map_err(map_nook_error)
    }

    /// `true` when the change log is enabled on this handle.
    #[napi(js_name = "changeLogEnabled")]
    pub fn change_log_enabled(&self) -> napi::Result<bool> {
        Ok(self.get_db()?.change_log_enabled())
    }

    /// Enables undo/redo with `options_json` (`{"collections"?, "limit"?}`).
    #[napi(js_name = "enableUndo")]
    pub fn enable_undo(&self, options_json: String) -> napi::Result<()> {
        let opts = parse_undo_options(&options_json).map_err(map_nook_error)?;
        self.get_db()?.enable_undo(opts);
        Ok(())
    }

    /// Undo/redo availability. Never waits for a running write.
    #[napi(js_name = "undoState")]
    pub fn undo_state(&self) -> napi::Result<JsUndoState> {
        let s = self.get_db()?.undo_state();
        Ok(JsUndoState {
            can_undo: s.can_undo,
            can_redo: s.can_redo,
            undo_depth: clamp(s.undo_depth),
            redo_depth: clamp(s.redo_depth),
        })
    }

    /// Discards every undo and redo step.
    #[napi(js_name = "clearUndo")]
    pub fn clear_undo(&self) -> napi::Result<()> {
        self.get_db()?.clear_undo();
        Ok(())
    }

    /// Undoes the latest undoable commit. Resolves to the outcome as JSON:
    /// `{"status":"applied","collections":[…]}`, `{"status":"empty"}` or
    /// `{"status":"conflict","collection","id","reason"}`.
    #[napi]
    pub async fn undo(&self) -> napi::Result<String> {
        self.run_step(true).await
    }

    /// Redoes the latest undone step. Same outcome shape as `undo`.
    #[napi]
    pub async fn redo(&self) -> napi::Result<String> {
        self.run_step(false).await
    }

    /// Calls `on_commit` (with an empty string) after every commit that
    /// changed something, until `unwatchCommits` or `close`. Replaces a
    /// previous watcher.
    #[napi(js_name = "watchCommits")]
    pub fn watch_commits(
        &self,
        on_commit: ThreadsafeFunction<String, (), String, Status, false>,
    ) -> napi::Result<()> {
        let db = self.get_db()?;
        let handle = db.add_observer(Arc::new(CommitPing(on_commit)));
        let previous = self
            .commit_watch
            .lock()
            .map_err(|_| poisoned_error())?
            .replace(handle);
        drop(previous);
        Ok(())
    }

    /// Stops the watcher registered by `watchCommits`. Idempotent.
    #[napi(js_name = "unwatchCommits")]
    pub fn unwatch_commits(&self) -> napi::Result<()> {
        let previous = self
            .commit_watch
            .lock()
            .map_err(|_| poisoned_error())?
            .take();
        drop(previous);
        Ok(())
    }

    async fn run_step(&self, undo: bool) -> napi::Result<String> {
        let (db, schema) = self.get_db_and_schema()?;
        tokio::task::spawn_blocking(move || {
            let outcome = if undo {
                db.undo(&schema)?
            } else {
                db.redo(&schema)?
            };
            Ok::<_, NookError>(outcome_json(&outcome))
        })
        .await
        .map_err(map_join_error)?
        .map_err(map_nook_error)
    }
}
