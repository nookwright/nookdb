//! Keeps the full-text search table in line with the schema.
//!
//! Like [`crate::index::sync`], the record of what is built lives in the
//! table itself, under keys that start with `\0` (a real key starts with a
//! tag byte):
//!
//! - `\0meta\0format` -> [`FORMAT_VERSION`]. Absent on a fresh or restored
//!   file and different after a change to the tokenizer or the key layout;
//!   every searchable field is then rebuilt.
//! - `\0meta\0built\0{collection}\0{field escaped}\0\1` -> `1`.
use std::collections::BTreeSet;

use super::{drop_field, index_field};
use crate::codec::doc::{decode_document, IdentityCodec};
use crate::error::NookError;
use crate::index::engine::escape_into;
use crate::schema::ir::SchemaIr;
use crate::storage::{ReadTx, WriteTx};

const FORMAT_KEY: &[u8] = b"\0meta\0format";
/// Bump when the tokenizer or the key layout changes.
const FORMAT_VERSION: &[u8] = b"1";
const BUILT_PREFIX: &[u8] = b"\0meta\0built\0";
const BUILT_UPPER: &[u8] = b"\0meta\0built\x01";

type FieldSet = BTreeSet<(String, String)>;

/// The stored documents of one collection, decoded: `(id, document)`.
type Docs = Vec<(Vec<u8>, serde_json::Value)>;

/// What the search sync changed: `(collection, field)` pairs.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SearchSyncReport {
    /// Fields indexed from the stored documents.
    pub built: Vec<(String, String)>,
    /// Fields whose index was removed because they are no longer
    /// searchable.
    pub dropped: Vec<(String, String)>,
}

fn declared(schema: &SchemaIr) -> FieldSet {
    let mut out = FieldSet::new();
    for (name, ir) in schema.collections() {
        if name.is_empty() || name.contains('\0') {
            continue;
        }
        for f in ir.searchable_fields() {
            out.insert((name.to_string(), f.to_string()));
        }
    }
    out
}

fn built_key(collection: &str, field: &str) -> Vec<u8> {
    let mut k = BUILT_PREFIX.to_vec();
    k.extend_from_slice(collection.as_bytes());
    k.push(0);
    escape_into(field.as_bytes(), &mut k);
    k.extend_from_slice(&[0, 1]);
    k
}

fn parse_built(records: &[(Vec<u8>, Vec<u8>)]) -> Result<FieldSet, NookError> {
    let corrupt = || NookError::Corruption {
        msg: "malformed full-text bookkeeping record".to_string(),
    };
    let mut out = FieldSet::new();
    for (k, _) in records {
        let rest = k.strip_prefix(BUILT_PREFIX).ok_or_else(corrupt)?;
        let split = rest.iter().position(|&b| b == 0).ok_or_else(corrupt)?;
        let collection = std::str::from_utf8(&rest[..split]).map_err(|_| corrupt())?;
        let mut field = Vec::new();
        let mut tail = &rest[split + 1..];
        loop {
            match tail {
                [0, 1] => break,
                [0, 0xFF, t @ ..] => {
                    field.push(0);
                    tail = t;
                }
                [b, t @ ..] if *b != 0 => {
                    field.push(*b);
                    tail = t;
                }
                _ => return Err(corrupt()),
            }
        }
        let field = String::from_utf8(field).map_err(|_| corrupt())?;
        out.insert((collection.to_string(), field));
    }
    Ok(out)
}

fn read_built(tx: &ReadTx) -> Result<Option<FieldSet>, NookError> {
    if tx.search_get(FORMAT_KEY)?.as_deref() != Some(FORMAT_VERSION) {
        return Ok(None);
    }
    parse_built(&tx.search_range(BUILT_PREFIX, BUILT_UPPER)?).map(Some)
}

/// `true` when the search table already matches `schema`.
pub fn in_line(tx: &ReadTx, schema: &SchemaIr) -> Result<bool, NookError> {
    Ok(read_built(tx)?.is_some_and(|b| b == declared(schema)))
}

/// Brings the search table in line with `schema` inside `tx`. Returns the
/// report and how many stored values were skipped (not an object).
pub fn apply(
    tx: &mut WriteTx<'_>,
    schema: &SchemaIr,
) -> Result<(SearchSyncReport, usize), NookError> {
    let declared = declared(schema);
    let mut report = SearchSyncReport::default();
    let built = if tx.search_get(FORMAT_KEY)?.as_deref() == Some(FORMAT_VERSION) {
        parse_built(&tx.search_range(BUILT_PREFIX, BUILT_UPPER)?)?
    } else {
        tx.clear_search_table()?;
        tx.search_put(FORMAT_KEY, FORMAT_VERSION)?;
        FieldSet::new()
    };
    for key in built.difference(&declared) {
        drop_field(tx, &key.0, &key.1)?;
        tx.search_delete(&built_key(&key.0, &key.1))?;
        tx.record_reset(&key.0);
        report.dropped.push(key.clone());
    }
    let mut skipped = 0;
    let todo: Vec<&(String, String)> = declared.difference(&built).collect();
    let mut current: Option<(&str, Docs)> = None;
    for key in todo {
        let (collection, field) = (key.0.as_str(), key.1.as_str());
        let Some(ir) = schema.collection(collection) else {
            continue;
        };
        // Read and decode each collection once, however many fields are new.
        if current.as_ref().map_or(true, |(c, _)| *c != collection) {
            let mut docs = Vec::new();
            for (id, bytes) in tx.list_collection(collection)? {
                match decode_document(ir, &bytes, &IdentityCodec) {
                    Ok(doc) if doc.is_object() && !id.contains(&0) => docs.push((id, doc)),
                    _ => skipped += 1,
                }
            }
            current = Some((collection, docs));
        }
        // Writes made before this build may have indexed some documents
        // already: start from nothing so the statistics stay exact.
        drop_field(tx, collection, field)?;
        if let Some((_, docs)) = &current {
            for (id, doc) in docs {
                index_field(tx, collection, field, doc, id)?;
            }
        }
        tx.search_put(&built_key(collection, field), &[1])?;
        tx.record_reset(collection);
        report.built.push(key.clone());
    }
    Ok((report, skipped))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn built_records_round_trip() {
        for (c, f) in [("notes", "body"), ("n", "a\u{0}b")] {
            let set = parse_built(&[(built_key(c, f), vec![1])]).unwrap();
            assert!(set.contains(&(c.to_string(), f.to_string())));
        }
        assert!(parse_built(&[(b"\0meta\0built\0x".to_vec(), vec![1])]).is_err());
        assert!(built_key("z", "z").as_slice() < BUILT_UPPER);
        assert!(!(BUILT_PREFIX..BUILT_UPPER).contains(&FORMAT_KEY));
    }
}
