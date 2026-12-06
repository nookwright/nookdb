//! Verifies references against the documents already stored.
//!
//! Writes keep references valid, but a reference added to (or retargeted
//! in) a schema whose collection already holds documents starts out
//! unchecked. [`verify_references`] checks such references once and records
//! them as verified in the index table, next to the index bookkeeping (see
//! [`crate::index::sync`]): `\0meta\0ref\0{collection}\0{field}` -> target
//! collection. A restore empties the index table, so restored data is
//! verified again.
use std::collections::BTreeMap;

use serde_json::Value;

use crate::codec::doc::{decode_document, IdentityCodec};
use crate::database::Database;
use crate::error::NookError;
use crate::index::engine::escape_into;
use crate::schema::ir::SchemaIr;
use crate::storage::WriteTx;

const REF_PREFIX: &[u8] = b"\0meta\0ref\0";
/// Exclusive upper bound of the `REF_PREFIX` range.
const REF_UPPER: &[u8] = b"\0meta\0ref\x01";
/// How many dangling references an error lists.
const MAX_LISTED: usize = 5;

/// What [`verify_references`] did.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ReferenceCheckReport {
    /// `(collection, field)` of every reference checked against the stored
    /// documents by this call.
    pub verified: Vec<(String, String)>,
    /// How many recorded references were forgotten because the schema no
    /// longer declares them.
    pub dropped: usize,
}

/// One declared reference: collection, field, target collection.
struct Declared<'s> {
    collection: &'s str,
    field: &'s str,
    target: &'s str,
}

fn ledger_key(collection: &str, field: &str) -> Vec<u8> {
    let mut k = REF_PREFIX.to_vec();
    k.extend_from_slice(collection.as_bytes());
    k.push(0);
    escape_into(field.as_bytes(), &mut k);
    k
}

fn declared(schema: &SchemaIr) -> BTreeMap<Vec<u8>, Declared<'_>> {
    let mut out = BTreeMap::new();
    for (name, c) in schema.collections() {
        // Storage rejects such names, so the collection holds nothing.
        if name.is_empty() || name.contains('\0') {
            continue;
        }
        for (f, r) in c.references() {
            out.insert(
                ledger_key(name, &f.name),
                Declared {
                    collection: name,
                    field: &f.name,
                    target: &r.collection,
                },
            );
        }
    }
    out
}

fn in_line(stored: &[(Vec<u8>, Vec<u8>)], declared: &BTreeMap<Vec<u8>, Declared<'_>>) -> bool {
    stored.len() == declared.len()
        && stored.iter().all(|(k, v)| {
            declared
                .get(k)
                .is_some_and(|d| d.target.as_bytes() == v.as_slice())
        })
}

/// Verifies the references of `schema` that are new to the database.
///
/// Checks every reference `schema` declares that has not been verified
/// against the stored documents yet (a new reference, or one whose target
/// collection changed), and records it as verified. Forgets references the
/// schema no longer declares.
///
/// Call it after opening a database with a schema (and after its
/// migrations, which may repair data), and after a restore. When every
/// reference is already verified it costs one small read and no write.
///
/// # Errors
///
/// - `NookError::Reference` when a stored document references a document
///   that does not exist. The message lists the first few such documents;
///   nothing is recorded.
/// - Storage and corruption errors.
pub fn verify_references(
    db: &Database,
    schema: &SchemaIr,
) -> Result<ReferenceCheckReport, NookError> {
    let declared = declared(schema);
    if db.read(|tx| {
        Ok(in_line(
            &tx.index_range_entries(REF_PREFIX, REF_UPPER)?,
            &declared,
        ))
    })? {
        return Ok(ReferenceCheckReport::default());
    }
    db.write(|tx| apply(tx, schema, &declared))
}

/// [`verify_references`] inside `tx`: checks and records every reference
/// `schema` declares that `tx`'s index table has not recorded (a restore
/// checks the restored documents in its own transaction).
pub fn verify_in(
    tx: &mut WriteTx<'_>,
    schema: &SchemaIr,
) -> Result<ReferenceCheckReport, NookError> {
    apply(tx, schema, &declared(schema))
}

fn apply(
    tx: &mut WriteTx<'_>,
    schema: &SchemaIr,
    declared: &BTreeMap<Vec<u8>, Declared<'_>>,
) -> Result<ReferenceCheckReport, NookError> {
    let stored: BTreeMap<Vec<u8>, Vec<u8>> = tx
        .index_range_entries(REF_PREFIX, REF_UPPER)?
        .into_iter()
        .collect();
    let mut report = ReferenceCheckReport::default();
    for key in stored.keys() {
        if !declared.contains_key(key) {
            tx.index_delete(key)?;
            report.dropped += 1;
        }
    }
    let mut dangling: Vec<String> = Vec::new();
    let mut dangling_count = 0usize;
    for (key, d) in declared {
        if stored.get(key).map(Vec::as_slice) == Some(d.target.as_bytes()) {
            continue;
        }
        let Some(ir) = schema.collection(d.collection) else {
            continue; // unreachable: `declared` comes from `schema`
        };
        for (id, bytes) in tx.list_collection(d.collection)? {
            let Ok(doc) = decode_document(ir, &bytes, &IdentityCodec) else {
                continue;
            };
            let Some(Value::String(target)) = doc.get(d.field) else {
                continue;
            };
            let exists = !target.contains('\0') && tx.get(d.target, target.as_bytes())?.is_some();
            if !exists {
                dangling_count += 1;
                if dangling.len() < MAX_LISTED {
                    dangling.push(format!(
                        "{} {}: field {:?} references {} {}",
                        d.collection,
                        Value::String(String::from_utf8_lossy(&id).into_owned()),
                        d.field,
                        d.target,
                        Value::String(target.clone()),
                    ));
                }
            }
        }
        report
            .verified
            .push((d.collection.to_string(), d.field.to_string()));
    }
    if dangling_count > 0 {
        let more = dangling_count - dangling.len();
        return Err(NookError::Reference {
            msg: format!(
                "{dangling_count} stored document{} reference{} documents that do not exist: {}{}. \
                 Fix or remove them in a migration (or declare the field without s.ref until \
                 the data is fixed)",
                if dangling_count == 1 { "" } else { "s" },
                if dangling_count == 1 { "s" } else { "" },
                dangling.join("; "),
                if more > 0 {
                    format!("; and {more} more")
                } else {
                    String::new()
                },
            ),
        });
    }
    for (key, d) in declared {
        if stored.get(key).map(Vec::as_slice) != Some(d.target.as_bytes()) {
            tx.index_put(key, d.target.as_bytes())?;
        }
    }
    Ok(report)
}
