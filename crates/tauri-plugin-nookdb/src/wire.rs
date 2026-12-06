//! JSON payloads exchanged with `@nookdb/tauri`.
//!
//! Documents, filters and options cross the IPC boundary as JSON strings,
//! exactly as with the Node binding, so the core parses them once and
//! returns stored documents without re-encoding them.
//!
//! The parse helpers fail with the core's error kinds: `[schema]` for a
//! malformed document, document list or filter, `[invalid_arg]` for
//! malformed update operators.

#![allow(clippy::missing_errors_doc)]

use std::fmt::Write as _;
use std::time::Duration;

use nookdb_core::{ChangeLogOptions, LogEntry, LogPage, NookError, UndoOptions, UndoOutcome};
use serde::{Deserialize, Serialize};
use serde_json::Value;

fn invalid(msg: impl Into<String>) -> NookError {
    NookError::InvalidArg { msg: msg.into() }
}

/// A document; a parse failure is a `[schema]` error.
pub fn parse_json_doc(json: &str) -> Result<Value, NookError> {
    serde_json::from_str(json).map_err(|e| NookError::Schema {
        msg: format!("invalid document JSON: {e}"),
    })
}

/// A JSON array of documents.
pub fn parse_docs(json: &str) -> Result<Vec<Value>, NookError> {
    match serde_json::from_str(json) {
        Ok(Value::Array(docs)) => Ok(docs),
        Ok(_) => Err(NookError::Schema {
            msg: "insertMany expects an array of documents".to_string(),
        }),
        Err(e) => Err(NookError::Schema {
            msg: format!("invalid documents JSON: {e}"),
        }),
    }
}

/// A filter; a parse failure is a `[schema]` error.
pub fn parse_json_filter(json: &str) -> Result<Value, NookError> {
    serde_json::from_str(json).map_err(|e| NookError::Schema {
        msg: format!("invalid filter JSON: {e}"),
    })
}

/// Update operators; a parse failure is an `[invalid_arg]` error.
pub fn parse_ops(json: &str) -> Result<Value, NookError> {
    serde_json::from_str(json).map_err(|e| invalid(format!("invalid update JSON: {e}")))
}

/// Serialises a value the core produced (an explain plan).
pub fn to_json(v: &Value) -> Result<String, NookError> {
    serde_json::to_string(v).map_err(|e| NookError::Corruption {
        msg: format!("failed to serialise value: {e}"),
    })
}

/// The relation names a query's `options.include` lists.
#[must_use]
pub fn include_of(options_json: Option<&str>) -> Vec<String> {
    options_json
        .and_then(|j| serde_json::from_str::<Value>(j).ok())
        .and_then(|v| v.get("include").cloned())
        .and_then(|i| serde_json::from_value::<Vec<String>>(i).ok())
        .unwrap_or_default()
}

/// The options `connectNook` passes when it opens the database.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpenOptions {
    /// `{ maxEntries?, maxAge? }` to record a change log; absent for none.
    #[serde(default)]
    pub change_log: Option<ChangeLogWire>,
    /// `{ collections?, limit? }` to enable undo; absent for none.
    #[serde(default)]
    pub undo: Option<UndoWire>,
}

/// Change log retention.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChangeLogWire {
    #[serde(default)]
    pub max_entries: Option<u64>,
    /// Milliseconds.
    #[serde(default)]
    pub max_age: Option<u64>,
}

impl ChangeLogWire {
    #[must_use]
    pub fn to_core(&self) -> ChangeLogOptions {
        ChangeLogOptions {
            max_entries: self.max_entries,
            max_age: self.max_age.map(Duration::from_millis),
            ..ChangeLogOptions::default()
        }
    }
}

/// Undo settings.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UndoWire {
    #[serde(default)]
    pub collections: Option<Vec<String>>,
    #[serde(default)]
    pub limit: Option<u64>,
}

impl UndoWire {
    #[must_use]
    pub fn to_core(&self) -> UndoOptions {
        UndoOptions {
            collections: self.collections.clone(),
            limit: self
                .limit
                .map_or(nookdb_core::undo::DEFAULT_UNDO_LIMIT, |l| {
                    usize::try_from(l).unwrap_or(usize::MAX)
                }),
        }
    }
}

/// Undo / redo availability.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoStateWire {
    pub can_undo: bool,
    pub can_redo: bool,
}

impl From<nookdb_core::UndoState> for UndoStateWire {
    fn from(s: nookdb_core::UndoState) -> Self {
        Self {
            can_undo: s.can_undo,
            can_redo: s.can_redo,
        }
    }
}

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

/// A change log page as JSON: `{entries, head, oldest, next}`. Documents are
/// embedded as their stored JSON text.
pub fn page_json(page: &LogPage) -> Result<String, NookError> {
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

/// An undo / redo outcome with the undo state after it, as JSON.
#[must_use]
pub fn outcome_json(o: &UndoOutcome, state: UndoStateWire) -> String {
    let mut v = match o {
        UndoOutcome::Applied { collections } => {
            serde_json::json!({ "status": "applied", "collections": collections })
        }
        UndoOutcome::Empty => serde_json::json!({ "status": "empty" }),
        UndoOutcome::Conflict {
            collection,
            id,
            reason,
        } => serde_json::json!({
            "status": "conflict",
            "collection": collection,
            "id": id,
            "reason": reason,
        }),
    };
    v["state"] = serde_json::json!({ "canUndo": state.can_undo, "canRedo": state.can_redo });
    v.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn include_is_read_from_options() {
        assert_eq!(
            include_of(Some(r#"{"include":["author"]}"#)),
            vec!["author"]
        );
        assert_eq!(include_of(Some(r#"{"limit":1}"#)), Vec::<String>::new());
        assert_eq!(include_of(None), Vec::<String>::new());
    }

    #[test]
    fn open_options_reject_unknown_fields() {
        assert!(serde_json::from_str::<OpenOptions>(r#"{"changeLog":{},"bogus":1}"#).is_err());
        let o: OpenOptions =
            serde_json::from_str(r#"{"changeLog":{"maxEntries":5},"undo":{"limit":3}}"#).unwrap();
        assert_eq!(o.change_log.unwrap().max_entries, Some(5));
        assert_eq!(o.undo.unwrap().limit, Some(3));
    }
}
