//! Encryption at rest.
//!
//! A database opened with an [`EncryptionKey`] keeps every document, index
//! id, and change log entry encrypted on disk, so a copied or stolen file
//! (or `.nbkp` backup) reveals nothing of its contents without the key.
//! It does not protect against code running inside the process that holds
//! the key.
//!
//! # Layout on disk
//!
//! - The `encryption` table holds the key header: a random per-file salt
//!   and a check value that lets [`crate::Database::open_with_key`] reject a
//!   wrong key without reading any user data.
//! - Documents: stored key `{collection}\0{token}`, where the token is an
//!   HMAC-SHA256 of the id; stored value `AES-256-GCM(id | json)` with the
//!   stored key as associated data, so a value cannot be moved to another
//!   record or collection.
//! - Indexes: the value of an encrypted field is an HMAC-SHA256 (equality
//!   only); entries end with the token and store the id sealed. Fields
//!   marked `.plaintext()` keep their order-preserving encoding.
//! - Full-text search: only over `.plaintext()` fields (refused otherwise,
//!   see [`check_schema`]); postings end with the token.
//! - Change log entries are sealed as a whole, apart from their commit time
//!   (needed to trim the log by age).
//! - Attachments: content is stored under a keyed hash of its SHA-256, in
//!   chunks sealed with AES-256-GCM and bound to that id and their index
//!   (see [`crate::attachments`]).
//!
//! Collection names, the names of indexed and searchable fields, document
//! counts and approximate sizes are not hidden. Each value is authenticated
//! on its own: deleting a record, or putting one back to an older sealed
//! version of itself, is not detected.
//! See the "Encryption at rest" guide for the full threat model.
use std::sync::Arc;

use redb::{ReadableTableMetadata, TableDefinition};

use crate::error::NookError;
use crate::schema::ir::SchemaIr;

pub(crate) mod keyring;
mod rekey;

pub use keyring::{EncryptionKey, Keyring, KEY_LEN, SEAL_OVERHEAD};

/// The key header table.
pub(crate) const ENCRYPTION: TableDefinition<&str, &[u8]> = TableDefinition::new("encryption");
/// Key of the header record in [`ENCRYPTION`].
const HEADER_KEY: &str = "header";

fn redb_err(e: impl std::fmt::Display) -> NookError {
    NookError::Transaction { msg: e.to_string() }
}

/// The key header stored in `db`, or `None` for an unencrypted database.
pub(crate) fn read_header(db: &redb::Database) -> Result<Option<Vec<u8>>, NookError> {
    let txn = db.begin_read().map_err(redb_err)?;
    let table = match txn.open_table(ENCRYPTION) {
        Ok(t) => t,
        Err(redb::TableError::TableDoesNotExist(_)) => return Ok(None),
        Err(e) => return Err(crate::database::map_redb_table_error(e)),
    };
    let v = table
        .get(HEADER_KEY)
        .map_err(crate::database::map_redb_storage_error)?;
    Ok(v.map(|v| v.value().to_vec()))
}

/// Writes (or, for `None`, removes) the key header inside `txn`.
pub(crate) fn write_header(
    txn: &redb::WriteTransaction,
    ring: Option<&Keyring>,
) -> Result<(), NookError> {
    match ring {
        Some(r) => {
            let mut t = txn
                .open_table(ENCRYPTION)
                .map_err(crate::database::map_redb_table_error)?;
            t.insert(HEADER_KEY, r.header().as_slice())
                .map_err(crate::database::map_redb_storage_error)?;
        }
        None => {
            txn.delete_table(ENCRYPTION)
                .map_err(crate::database::map_redb_table_error)?;
        }
    }
    Ok(())
}

/// `true` when `table` is absent or empty in `txn`.
fn table_is_empty<K: redb::Key + 'static, V: redb::Value + 'static>(
    txn: &redb::ReadTransaction,
    def: TableDefinition<K, V>,
) -> Result<bool, NookError> {
    match txn.open_table(def) {
        Ok(t) => Ok(t.len().map_err(crate::database::map_redb_storage_error)? == 0),
        Err(redb::TableError::TableDoesNotExist(_)) => Ok(true),
        Err(e) => Err(crate::database::map_redb_table_error(e)),
    }
}

/// `true` when `db` holds no document, no attachment content and no change
/// log entry, so it can become encrypted without leaving any plaintext
/// behind.
fn holds_no_data(db: &redb::Database) -> Result<bool, NookError> {
    let txn = db.begin_read().map_err(redb_err)?;
    Ok(table_is_empty(&txn, crate::storage::ENTRIES)?
        && table_is_empty(&txn, crate::attachments::ATTACHMENTS)?
        && table_is_empty(&txn, crate::changelog::LOG)?)
}

/// The keyring a database opened with `key` uses, after checking `key`
/// against the file:
///
/// - an encrypted file needs its key;
/// - an unencrypted file holding data cannot be opened with a key;
/// - an unencrypted file holding no data becomes encrypted with `key`
///   (a new random salt and check value are written).
///
/// # Errors
///
/// `NookError::Encryption` for a missing, wrong or unexpected key.
pub(crate) fn attach(
    db: &redb::Database,
    key: Option<&EncryptionKey>,
) -> Result<Option<Arc<Keyring>>, NookError> {
    match (read_header(db)?, key) {
        (None, None) => Ok(None),
        (Some(_), None) => Err(NookError::Encryption {
            msg: "the database is encrypted: open it with its encryption key \
                  (encryption: { key })"
                .to_string(),
        }),
        (Some(header), Some(key)) => Ok(Some(Arc::new(Keyring::from_header(key, &header)?))),
        (None, Some(key)) => {
            if !holds_no_data(db)? {
                return Err(NookError::Encryption {
                    msg: "the database is not encrypted, so it cannot be opened with an \
                          encryption key. To encrypt it, back it up and restore the backup \
                          into a new database opened with the key"
                        .to_string(),
                });
            }
            let ring = Keyring::generate(key)?;
            let txn = db.begin_write().map_err(redb_err)?;
            {
                // No documents: whatever the index and search tables hold is
                // bookkeeping only. Start them over so they are rebuilt with
                // encrypted entries.
                for def in [
                    crate::index::engine::INDEX_ENTRIES,
                    crate::search::SEARCH_ENTRIES,
                ] {
                    txn.delete_table(def)
                        .map_err(crate::database::map_redb_table_error)?;
                }
                write_header(&txn, Some(&ring))?;
            }
            txn.commit().map_err(redb_err)?;
            Ok(Some(Arc::new(ring)))
        }
    }
}

/// Checks that `schema` can be used on an encrypted database: full-text
/// search needs its terms on disk, so a `searchable` field must be marked
/// `.plaintext()`.
///
/// # Errors
///
/// `NookError::Schema` naming the first offending field.
pub fn check_schema(schema: &SchemaIr) -> Result<(), NookError> {
    for (cname, c) in schema.collections() {
        for f in &c.fields {
            if f.searchable && !f.plaintext {
                return Err(NookError::Schema {
                    msg: format!(
                        "field {:?} in collection {cname:?} is searchable, but full-text search \
                         cannot run over encrypted values: its search index would store the \
                         words in clear. Mark it .plaintext() to keep its search index \
                         unencrypted (the document itself stays encrypted), or drop \
                         .searchable()",
                        f.name
                    ),
                });
            }
        }
    }
    Ok(())
}
