//! Keeps the secondary-index table in line with the schema a database is
//! opened with.
//!
//! Index entries are written when a document is written, so on their own
//! they only cover documents written while the index was declared. This
//! module closes the gap: [`sync_indexes`] compares the indexes a schema
//! declares with the indexes the file records as built, builds the missing
//! ones from the stored documents and drops the ones no longer declared.
//!
//! # Bookkeeping
//!
//! The record of what is built lives in the index table itself, under keys
//! that start with a `\0` byte. A real index key starts with a collection
//! name, and collection names are non-empty and NUL-free, so the two can
//! never collide.
//!
//! - `\0meta\0format` -> [`FORMAT_VERSION`]. Absent on files written before
//!   this bookkeeping existed and on a freshly restored file; the whole
//!   table is then rebuilt from the stored documents.
//! - `\0meta\0built\0{collection}\0{field}` -> one byte, `1` for a unique
//!   index and `0` otherwise.
//!
//! Keeping the record next to the entries it describes means the two cannot
//! drift: a backup carries neither, and a restore clears both.
use std::collections::{BTreeMap, HashMap};

use serde_json::Value;

use crate::codec::doc::{decode_document, IdentityCodec};
use crate::database::Database;
use crate::error::NookError;
use crate::index::engine::{encode_index_value, field_range, put_index_entry};
use crate::schema::ir::{CollectionIr, SchemaIr};
use crate::storage::{Entry, WriteTx};

const FORMAT_KEY: &[u8] = b"\0meta\0format";
/// Bump when the index key layout or value encoding changes: every index is
/// then rebuilt on the next open.
const FORMAT_VERSION: &[u8] = b"1";
const BUILT_PREFIX: &[u8] = b"\0meta\0built\0";
/// Exclusive upper bound of the `BUILT_PREFIX` range.
const BUILT_UPPER: &[u8] = b"\0meta\0built\x01";

/// `(collection, field)` -> `unique`.
type IndexSet = BTreeMap<(String, String), bool>;

/// What [`sync_indexes`] changed.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct IndexSyncReport {
    /// `(collection, field)` of every index built from stored documents.
    pub built: Vec<(String, String)>,
    /// `(collection, field)` of every index removed because the schema no
    /// longer declares it.
    pub dropped: Vec<(String, String)>,
    /// Stored values left out of the indexes because the typed API could
    /// not have written them (not a JSON object, or a key with a NUL byte).
    pub skipped_documents: usize,
}

impl IndexSyncReport {
    /// `true` when the indexes were already in line with the schema.
    #[must_use]
    pub fn is_noop(&self) -> bool {
        self.built.is_empty() && self.dropped.is_empty()
    }
}

/// Brings the index table in line with `schema`.
///
/// - An index the schema declares but the file has not built is built from
///   the documents already stored.
/// - An index the file has built but the schema no longer declares is
///   removed, entries and all.
/// - An index whose `unique` flag changed is rebuilt.
///
/// Call it once after opening a database with a schema, and again after a
/// restore, before the first typed read or write. When nothing changed it
/// costs one small read and no write, so it is safe on every open. Changes
/// happen in one write transaction: either every index is in line
/// afterwards or nothing changed.
///
/// # Errors
///
/// - `NookError::Conflict` if a unique index would be built over documents
///   that already share a value. Nothing is changed; the message names the
///   index, two of the documents and the value.
/// - `NookError::Corruption` if the bookkeeping records are malformed.
/// - Storage errors.
pub fn sync_indexes(db: &Database, schema: &SchemaIr) -> Result<IndexSyncReport, NookError> {
    let declared = declared(schema);
    let in_line = db.read(|tx| {
        if tx.index_get(FORMAT_KEY)?.as_deref() != Some(FORMAT_VERSION) {
            return Ok(false);
        }
        Ok(parse_built(&tx.index_range_entries(BUILT_PREFIX, BUILT_UPPER)?)? == declared)
    })?;
    if in_line {
        return Ok(IndexSyncReport::default());
    }
    db.write(|tx| apply(tx, schema, &declared))
}

/// Every index `schema` declares. A field declared twice is one index,
/// unique if either declaration is.
fn declared(schema: &SchemaIr) -> IndexSet {
    let mut out = IndexSet::new();
    for (name, ir) in schema.collections() {
        // Such a collection can hold no documents (storage rejects the
        // name), so there is nothing to index.
        if name.is_empty() || name.contains('\0') {
            continue;
        }
        for idx in &ir.indexes {
            *out.entry((name.to_string(), idx.field.clone()))
                .or_insert(false) |= idx.unique;
        }
    }
    out
}

fn apply(
    tx: &mut WriteTx<'_>,
    schema: &SchemaIr,
    declared: &IndexSet,
) -> Result<IndexSyncReport, NookError> {
    let mut report = IndexSyncReport::default();

    // Re-read inside the write transaction: this is the state the changes
    // below apply to.
    let built = if tx.index_get(FORMAT_KEY)?.as_deref() == Some(FORMAT_VERSION) {
        parse_built(&tx.index_range_entries(BUILT_PREFIX, BUILT_UPPER)?)?
    } else {
        // No trustworthy record of which entries are complete: start over.
        tx.clear_index_table()?;
        tx.index_put(FORMAT_KEY, FORMAT_VERSION)?;
        IndexSet::new()
    };

    for (key, unique) in &built {
        match declared.get(key) {
            Some(want) if want == unique => {}
            want => {
                drop_index(tx, &key.0, &key.1)?;
                if want.is_none() {
                    report.dropped.push(key.clone());
                }
            }
        }
    }

    // Indexes to build, grouped by collection so each collection is read
    // once however many of its indexes are new.
    let mut todo: BTreeMap<&str, Vec<(&str, bool)>> = BTreeMap::new();
    for ((collection, field), unique) in declared {
        if built.get(&(collection.clone(), field.clone())) != Some(unique) {
            todo.entry(collection.as_str())
                .or_default()
                .push((field.as_str(), *unique));
        }
    }
    for (collection, fields) in todo {
        let Some(ir) = schema.collection(collection) else {
            continue; // unreachable: `declared` comes from `schema`
        };
        report.skipped_documents += build_collection(tx, collection, ir, &fields)?;
        // Queries on this collection may now take a different (index) path
        // with different results than before the build — e.g. right after a
        // restore emptied the index table — so observers must recompute.
        tx.record_reset(collection);
        for (field, unique) in fields {
            tx.index_put(&built_key(collection, field), &[u8::from(unique)])?;
            report
                .built
                .push((collection.to_string(), field.to_string()));
        }
    }
    Ok(report)
}

/// Indexes every stored document of `collection` under each of `fields`.
/// Returns how many stored values were skipped.
fn build_collection(
    tx: &mut WriteTx<'_>,
    collection: &str,
    ir: &CollectionIr,
    fields: &[(&str, bool)],
) -> Result<usize, NookError> {
    let entries = tx.list_collection(collection)?;
    let mut skipped = 0;
    // Per unique field: encoded value -> id of the first document holding it.
    let mut seen: Vec<HashMap<Vec<u8>, Vec<u8>>> = vec![HashMap::new(); fields.len()];
    for (id, bytes) in &entries {
        // The index key needs a NUL-free id; the typed insert enforces it.
        if id.contains(&0) {
            skipped += 1;
            continue;
        }
        let doc = match decode_document(ir, bytes, &IdentityCodec) {
            Ok(doc) if doc.is_object() => doc,
            _ => {
                skipped += 1;
                continue;
            }
        };
        for ((field, unique), seen) in fields.iter().zip(seen.iter_mut()) {
            // Same rule as an insert: a missing value is indexed as null.
            let value = doc.get(*field).cloned().unwrap_or(Value::Null);
            if *unique {
                if let Some(first) = seen.insert(encode_index_value(&value), id.clone()) {
                    return Err(duplicate(collection, field, &value, &first, id));
                }
            }
            put_index_entry(tx, collection, field, &value, id)?;
        }
    }
    Ok(skipped)
}

fn duplicate(collection: &str, field: &str, value: &Value, a: &[u8], b: &[u8]) -> NookError {
    let mut shown = value.to_string();
    if shown.len() > 80 {
        let mut cut = 77;
        while !shown.is_char_boundary(cut) {
            cut -= 1;
        }
        shown.truncate(cut);
        shown.push_str("...");
    }
    NookError::Conflict {
        msg: format!(
            "{collection}.{field} duplicate: cannot build the unique index because \
             documents {:?} and {:?} both have {field} = {shown}",
            String::from_utf8_lossy(a),
            String::from_utf8_lossy(b),
        ),
    }
}

/// Removes every entry of the `(collection, field)` index and its record.
fn drop_index(tx: &mut WriteTx<'_>, collection: &str, field: &str) -> Result<(), NookError> {
    let (lo, hi) = field_range(collection, field);
    for (k, _) in tx.index_range_entries(&lo, &hi)? {
        tx.index_delete(&k)?;
    }
    tx.index_delete(&built_key(collection, field))
}

fn built_key(collection: &str, field: &str) -> Vec<u8> {
    let mut k = Vec::with_capacity(BUILT_PREFIX.len() + collection.len() + field.len() + 1);
    k.extend_from_slice(BUILT_PREFIX);
    k.extend_from_slice(collection.as_bytes());
    k.push(0);
    k.extend_from_slice(field.as_bytes());
    k
}

fn parse_built(records: &[Entry]) -> Result<IndexSet, NookError> {
    let corrupt = || NookError::Corruption {
        msg: "malformed index bookkeeping record".to_string(),
    };
    let mut out = IndexSet::new();
    for (k, v) in records {
        let rest = k.strip_prefix(BUILT_PREFIX).ok_or_else(corrupt)?;
        // Collection names are NUL-free, so the first NUL ends the name.
        let split = rest.iter().position(|&b| b == 0).ok_or_else(corrupt)?;
        let collection = std::str::from_utf8(&rest[..split]).map_err(|_| corrupt())?;
        let field = std::str::from_utf8(&rest[split + 1..]).map_err(|_| corrupt())?;
        let unique = match v.as_slice() {
            [0] => false,
            [1] => true,
            _ => return Err(corrupt()),
        };
        out.insert((collection.to_string(), field.to_string()), unique);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bookkeeping_keys_sort_outside_every_index_key_range() {
        // A real index key starts with a non-empty, NUL-free collection
        // name, so it can never start with `\0`.
        assert_eq!(FORMAT_KEY[0], 0);
        assert_eq!(BUILT_PREFIX[0], 0);
        let (lo, _) = field_range("a", "b");
        assert_ne!(lo[0], 0);
    }

    #[test]
    fn built_record_round_trips() {
        let k = built_key("users", "email");
        let set = parse_built(&[(k, vec![1])]).unwrap();
        assert_eq!(set.get(&("users".into(), "email".into())), Some(&true));
    }

    #[test]
    fn malformed_built_record_is_corruption() {
        let k = built_key("users", "email");
        let err = parse_built(&[(k, vec![7])]).unwrap_err();
        assert_eq!(err.kind(), crate::error::NookErrorKind::Corruption);
    }

    #[test]
    fn built_upper_bounds_exactly_the_built_records() {
        assert_eq!(
            &BUILT_UPPER[..BUILT_UPPER.len() - 1],
            &BUILT_PREFIX[..BUILT_PREFIX.len() - 1]
        );
        assert!(built_key("z", "z").as_slice() < BUILT_UPPER);
        // The format record must not be read back as a built record.
        assert!(!(BUILT_PREFIX..BUILT_UPPER).contains(&FORMAT_KEY));
    }
}
