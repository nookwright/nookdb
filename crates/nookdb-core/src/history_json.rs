//! The JSON shapes bindings hand to their host language for the change log
//! and undo/redo, shared so every binding answers the same way.
//!
//! Stored documents are embedded as their stored JSON text, without being
//! re-encoded.

use std::fmt::Write as _;

use serde_json::Value;

use crate::changelog::{LogEntry, LogPage};
use crate::error::NookError;
use crate::undo::UndoOutcome;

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

/// A change log page as JSON:
/// `{"entries":[{seq, tx, at, collection, op, id, before, after}…],
/// "head":n,"oldest":n,"next":n}`.
///
/// # Errors
///
/// `NookError::Corruption` when a stored document is not UTF-8.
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

/// An undo / redo outcome as a JSON value:
/// `{"status":"applied","collections":[…]}`, `{"status":"empty"}` or
/// `{"status":"conflict","collection","id","reason"}`.
#[must_use]
pub fn outcome_value(o: &UndoOutcome) -> Value {
    match o {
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
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::changelog::LogOp;

    #[test]
    fn a_page_embeds_documents_as_stored() {
        let page = LogPage {
            entries: vec![LogEntry {
                seq: 3,
                tx: 2,
                at_ms: 1000,
                collection: "notes".to_string(),
                op: LogOp::Insert,
                id: b"n1".to_vec(),
                before: None,
                after: Some(br#"{"id":"n1","t":"x"}"#.to_vec()),
            }],
            head: 3,
            oldest: 1,
            next: 3,
        };
        let v: Value = serde_json::from_str(&page_json(&page).unwrap()).unwrap();
        assert_eq!(
            v,
            serde_json::json!({
                "entries": [{"seq":3,"tx":2,"at":1000,"collection":"notes","op":"insert",
                  "id":"n1","before":null,"after":{"id":"n1","t":"x"}}],
                "head":3,"oldest":1,"next":3
            })
        );
    }

    #[test]
    fn outcomes_have_their_status() {
        assert_eq!(outcome_value(&UndoOutcome::Empty)["status"], "empty");
        let c = outcome_value(&UndoOutcome::Conflict {
            collection: "c".into(),
            id: "i".into(),
            reason: "r".into(),
        });
        assert_eq!(c["status"], "conflict");
        assert_eq!(c["reason"], "r");
    }
}
