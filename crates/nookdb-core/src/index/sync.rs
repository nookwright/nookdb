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
//!   this bookkeeping existed and on a freshly restored file, and older on
//!   files written with an earlier key encoding; the whole table is then
//!   rebuilt from the stored documents.
//! - `\0meta\0built\0{collection}\0{index id}` -> one byte, `1` for a
//!   unique index and `0` otherwise, followed on an encrypted database by
//!   one byte per field, `1` when that field is stored hashed (see
//!   [`crate::index::engine`]); absent when no field is. `index id` is the
//!   escaped field list used in the entry keys. A field gaining or losing
//!   `.plaintext()` therefore rebuilds its indexes.
//!
//! Keeping the record next to the entries it describes means the two cannot
//! drift: a backup carries neither, and a restore clears both.
use std::collections::{BTreeMap, HashMap};

use serde_json::Value;

use crate::codec::doc::{decode_document, IdentityCodec};
use crate::crypto::Keyring;
use crate::database::Database;
use crate::error::NookError;
use crate::index::engine::{
    encode_tuple, has_hashed, index_prefix, index_range, is_hashed, put_doc_entry,
};
use crate::schema::ir::{CollectionIr, IndexIr, SchemaIr};
use crate::storage::{Entry, WriteTx};

const FORMAT_KEY: &[u8] = b"\0meta\0format";
/// Bump when the index key layout or value encoding changes: every index is
/// then rebuilt on the next open.
///
/// - `1`: `{collection}\0{field}\0{value}\0{id}`, equality only.
/// - `2`: order-preserving, self-delimiting components; composite indexes.
const FORMAT_VERSION: &[u8] = b"2";
const BUILT_PREFIX: &[u8] = b"\0meta\0built\0";
/// Exclusive upper bound of the `BUILT_PREFIX` range.
const BUILT_UPPER: &[u8] = b"\0meta\0built\x01";

/// `(collection, index fields)` -> `(unique, hashed)`, where `hashed` lists
/// per field whether it is stored hashed, and is empty when none is.
type IndexSet = BTreeMap<(String, Vec<String>), (bool, Vec<bool>)>;

/// What [`sync_indexes`] changed.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct IndexSyncReport {
    /// `(collection, index name)` of every index built from stored
    /// documents. The name is the field for a single-field index and
    /// `[a, b]` for a composite one.
    pub built: Vec<(String, String)>,
    /// `(collection, index name)` of every index removed because the schema
    /// no longer declares it.
    pub dropped: Vec<(String, String)>,
    /// Stored values left out of the indexes because the typed API could
    /// not have written them (not a JSON object, or a key with a NUL byte).
    pub skipped_documents: usize,
    /// `(collection, field)` of every full-text index built from stored
    /// documents (see [`crate::search`]).
    pub search_built: Vec<(String, String)>,
    /// `(collection, field)` of every full-text index removed because the
    /// field is no longer searchable.
    pub search_dropped: Vec<(String, String)>,
}

impl IndexSyncReport {
    /// `true` when the indexes were already in line with the schema.
    #[must_use]
    pub fn is_noop(&self) -> bool {
        self.built.is_empty()
            && self.dropped.is_empty()
            && self.search_built.is_empty()
            && self.search_dropped.is_empty()
    }
}

/// Brings the index table and the full-text search table in line with
/// `schema`.
///
/// - An index the schema declares but the file has not built is built from
///   the documents already stored.
/// - An index the file has built but the schema no longer declares is
///   removed, entries and all.
/// - An index whose `unique` flag changed is rebuilt.
/// - The same goes for full-text indexes: a field that became searchable is
///   indexed, one that no longer is loses its index.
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
    if db.is_encrypted() {
        crate::crypto::check_schema(schema)?;
    }
    let declared = declared(schema, db.keyring().as_deref());
    let in_line = db.read(|tx| {
        if tx.index_get(FORMAT_KEY)?.as_deref() != Some(FORMAT_VERSION) {
            return Ok(false);
        }
        if parse_built(&tx.index_range_entries(BUILT_PREFIX, BUILT_UPPER)?)? != declared {
            return Ok(false);
        }
        crate::search::sync::in_line(tx, schema)
    })?;
    if in_line {
        return Ok(IndexSyncReport::default());
    }
    db.write(|tx| {
        // Both steps are no-ops for a table that is already in line.
        let mut report = apply(tx, schema, &declared)?;
        let (search, skipped) = crate::search::sync::apply(tx, schema)?;
        report.search_built = search.built;
        report.search_dropped = search.dropped;
        report.skipped_documents = report.skipped_documents.max(skipped);
        Ok(report)
    })
}

/// Every index `schema` declares. A field list declared twice is one index,
/// unique if either declaration is.
fn declared(schema: &SchemaIr, crypto: Option<&Keyring>) -> IndexSet {
    let mut out = IndexSet::new();
    for (name, ir) in schema.collections() {
        // Such a collection can hold no documents (storage rejects the
        // name), so there is nothing to index.
        if name.is_empty() || name.contains('\0') {
            continue;
        }
        for idx in &ir.indexes {
            let hashed = if has_hashed(crypto, idx) {
                (0..idx.fields.len())
                    .map(|i| is_hashed(crypto, idx, i))
                    .collect()
            } else {
                Vec::new()
            };
            out.entry((name.to_string(), idx.fields.clone()))
                .or_insert((false, hashed))
                .0 |= idx.unique;
        }
    }
    out
}

/// Empties the index and search tables and rebuilds every index the schema
/// declares from the stored documents, inside `tx` (a rekey: every stored
/// token and hash changed).
pub(crate) fn rebuild(tx: &mut WriteTx<'_>, schema: &SchemaIr) -> Result<(), NookError> {
    tx.clear_index_table()?;
    tx.clear_search_table()?;
    let declared = declared(schema, tx.crypto());
    apply(tx, schema, &declared)?;
    crate::search::sync::apply(tx, schema)?;
    Ok(())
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
                    report.dropped.push((key.0.clone(), display(&key.1)));
                }
            }
        }
    }

    // Indexes to build, grouped by collection so each collection is read
    // once however many of its indexes are new.
    let mut todo: BTreeMap<&str, Vec<IndexIr>> = BTreeMap::new();
    for ((collection, fields), want) in declared {
        if built.get(&(collection.clone(), fields.clone())) != Some(want) {
            let plaintext = schema
                .collection(collection)
                .and_then(|c| c.indexes.iter().find(|i| &i.fields == fields))
                .map_or_else(|| vec![false; fields.len()], |i| i.plaintext.clone());
            todo.entry(collection.as_str()).or_default().push(IndexIr {
                fields: fields.clone(),
                unique: want.0,
                plaintext,
            });
        }
    }
    for (collection, indexes) in todo {
        let Some(ir) = schema.collection(collection) else {
            continue; // unreachable: `declared` comes from `schema`
        };
        report.skipped_documents += build_collection(tx, collection, ir, &indexes)?;
        // Queries on this collection may now take a different (index) path
        // with different results than before the build — e.g. right after a
        // restore emptied the index table — so observers must recompute.
        tx.record_reset(collection);
        for idx in indexes {
            let mut record = vec![u8::from(idx.unique)];
            if has_hashed(tx.crypto(), &idx) {
                record.extend(
                    (0..idx.fields.len()).map(|i| u8::from(is_hashed(tx.crypto(), &idx, i))),
                );
            }
            tx.index_put(&built_key(collection, &idx.fields), &record)?;
            report
                .built
                .push((collection.to_string(), idx.display_name()));
        }
    }
    Ok(report)
}

/// Indexes every stored document of `collection` under each of `indexes`.
/// Returns how many stored values were skipped.
fn build_collection(
    tx: &mut WriteTx<'_>,
    collection: &str,
    ir: &CollectionIr,
    indexes: &[IndexIr],
) -> Result<usize, NookError> {
    let entries = tx.list_collection(collection)?;
    let mut skipped = 0;
    // Per unique index: encoded tuple -> id of the first document holding it.
    let mut seen: Vec<HashMap<Vec<u8>, Vec<u8>>> = vec![HashMap::new(); indexes.len()];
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
        for (idx, seen) in indexes.iter().zip(seen.iter_mut()) {
            // Same rule as an insert: a missing value is indexed as null.
            if idx.unique {
                if let Some(first) = seen.insert(encode_tuple(idx, &doc), id.clone()) {
                    return Err(duplicate(collection, idx, &doc, &first, id));
                }
            }
            put_doc_entry(tx, collection, idx, &doc, id)?;
        }
    }
    Ok(skipped)
}

fn duplicate(collection: &str, idx: &IndexIr, doc: &Value, a: &[u8], b: &[u8]) -> NookError {
    let field = idx.display_name();
    let value = |f: &String| doc.get(f).cloned().unwrap_or(Value::Null);
    let mut shown = match idx.fields.as_slice() {
        [one] => value(one).to_string(),
        many => Value::Array(many.iter().map(value).collect()).to_string(),
    };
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

fn display(fields: &[String]) -> String {
    IndexIr::new(fields.to_vec(), false).display_name()
}

/// Removes every entry of the index over `fields` and its record.
fn drop_index(tx: &mut WriteTx<'_>, collection: &str, fields: &[String]) -> Result<(), NookError> {
    let (lo, hi) = index_range(collection, fields);
    for (k, _) in tx.index_range_entries(&lo, &hi)? {
        tx.index_delete(&k)?;
    }
    tx.index_delete(&built_key(collection, fields))
}

fn built_key(collection: &str, fields: &[String]) -> Vec<u8> {
    let mut k = BUILT_PREFIX.to_vec();
    k.extend_from_slice(&index_prefix(collection, fields));
    k
}

/// Decodes the escaped field list of an index id (see
/// [`crate::index::engine`]): each name with `00` escaped as `00 FF` and
/// terminated by `00 01`, the list terminated by `00 00`.
fn parse_index_id(mut rest: &[u8]) -> Option<Vec<String>> {
    let mut fields = Vec::new();
    loop {
        if rest == [0, 0] {
            return (!fields.is_empty()).then_some(fields);
        }
        let mut name = Vec::new();
        loop {
            match rest {
                [0, 1, tail @ ..] => {
                    rest = tail;
                    break;
                }
                [0, 0xFF, tail @ ..] => {
                    name.push(0);
                    rest = tail;
                }
                [b, tail @ ..] if *b != 0 => {
                    name.push(*b);
                    rest = tail;
                }
                _ => return None,
            }
        }
        fields.push(String::from_utf8(name).ok()?);
    }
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
        let fields = parse_index_id(&rest[split + 1..]).ok_or_else(corrupt)?;
        let (unique, hashed) = match v.split_first() {
            Some((&u @ (0 | 1), rest)) => (u == 1, rest),
            _ => return Err(corrupt()),
        };
        if !(hashed.is_empty() || hashed.len() == fields.len()) || hashed.iter().any(|&h| h > 1) {
            return Err(corrupt());
        }
        let hashed: Vec<bool> = if hashed.contains(&1) {
            hashed.iter().map(|&h| h == 1).collect()
        } else {
            Vec::new()
        };
        out.insert((collection.to_string(), fields), (unique, hashed));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A file whose index table was written with the format-1 key layout
    /// (`{collection}\0{field}\0{value}\0{id}`) is rebuilt once on the next
    /// sync, after which range queries and index-ordered reads are correct.
    #[test]
    fn format_1_index_table_is_rebuilt_once() {
        use crate::codec::doc::encode_document;
        use crate::collection::Collection;
        use crate::query::QueryOptions;
        use serde_json::json;

        let db = Database::open_in_memory().unwrap();
        let schema = SchemaIr::compile(
            r#"{"t":{"idField":"id","fields":[{"name":"id","type":"id"},
              {"name":"name","type":"string"},{"name":"n","type":"number"}],
              "indexes":[{"field":"name"},{"field":"n"}]}}"#,
        )
        .unwrap();
        let ir = schema.collection("t").unwrap();
        db.write(|tx| {
            for (id, name, n) in [("a", "x", 2), ("b", "y", 10), ("c", "x", -1)] {
                let doc = json!({"id": id, "name": name, "n": n});
                tx.put(
                    "t",
                    id.as_bytes(),
                    &encode_document(ir, &doc, &IdentityCodec)?,
                )?;
                tx.index_put(format!("t\0name\0{name}\0{id}").as_bytes(), id.as_bytes())?;
                tx.index_put(format!("t\0n\0{n}\0{id}").as_bytes(), id.as_bytes())?;
            }
            tx.index_put(FORMAT_KEY, b"1")?;
            tx.index_put(b"\0meta\0built\0t\0name", &[0])?;
            tx.index_put(b"\0meta\0built\0t\0n", &[0])
        })
        .unwrap();

        let report = sync_indexes(&db, &schema).unwrap();
        assert_eq!(
            report.built,
            vec![("t".into(), "n".into()), ("t".into(), "name".into())]
        );
        let (format, entries) = db
            .read(|tx| {
                Ok((
                    tx.index_get(FORMAT_KEY)?,
                    tx.index_range_entries(b"t\0", b"t\x01")?,
                ))
            })
            .unwrap();
        assert_eq!(format.as_deref(), Some(FORMAT_VERSION));
        assert_eq!(entries.len(), 6, "only format-2 entries remain");

        let c = Collection::new(&db, &schema, "t").unwrap();
        let ids = |docs: Vec<Value>| -> Vec<String> {
            docs.iter()
                .map(|d| d["id"].as_str().unwrap().to_string())
                .collect()
        };
        let f = json!({"n": {"$gt": 0}});
        let mut got = ids(c.find(&f).unwrap());
        got.sort();
        assert_eq!(got, ["a", "b"]);
        let o = QueryOptions::parse(Some(r#"{"sort":[["n","asc"]],"limit":2}"#)).unwrap();
        assert_eq!(ids(c.find_with(&json!({}), &o).unwrap()), ["c", "a"]);
        assert!(c.explain_with(&json!({}), &o).unwrap().sorted_by_index);
        assert_eq!(c.count(&json!({"name": "x"})).unwrap(), 2);
        assert!(sync_indexes(&db, &schema).unwrap().is_noop());
    }

    #[test]
    fn bookkeeping_keys_sort_outside_every_index_key_range() {
        // A real index key starts with a non-empty, NUL-free collection
        // name, so it can never start with `\0`.
        assert_eq!(FORMAT_KEY[0], 0);
        assert_eq!(BUILT_PREFIX[0], 0);
        let (lo, _) = index_range("a", &["b".to_string()]);
        assert_ne!(lo[0], 0);
    }

    #[test]
    fn built_record_round_trips() {
        for fields in [vec!["email"], vec!["a", "b\u{0}c"]] {
            let fields: Vec<String> = fields.into_iter().map(String::from).collect();
            let k = built_key("users", &fields);
            let set = parse_built(&[(k, vec![1])]).unwrap();
            assert_eq!(set.get(&("users".into(), fields)), Some(&(true, vec![])));
        }
    }

    #[test]
    fn malformed_built_record_is_corruption() {
        let k = built_key("users", &["email".to_string()]);
        let err = parse_built(&[(k, vec![7])]).unwrap_err();
        assert_eq!(err.kind(), crate::error::NookErrorKind::Corruption);
    }

    #[test]
    fn built_upper_bounds_exactly_the_built_records() {
        assert_eq!(
            &BUILT_UPPER[..BUILT_UPPER.len() - 1],
            &BUILT_PREFIX[..BUILT_PREFIX.len() - 1]
        );
        assert!(built_key("z", &["z".to_string()]).as_slice() < BUILT_UPPER);
        // The format record must not be read back as a built record.
        assert!(!(BUILT_PREFIX..BUILT_UPPER).contains(&FORMAT_KEY));
    }
}
