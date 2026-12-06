//! Full-text search over `searchable` string fields.
//!
//! A field declared `searchable` (`s.string().searchable()`, or an array of
//! strings) gets an inverted index in its own redb table,
//! `search_entries`. The index is written in the same write transaction as
//! the document (insert, insertMany, update, upsert and delete all go
//! through it), so a search never sees a document its index disagrees
//! with, and a search inside a transaction sees the transaction's own
//! writes. [`crate::index::sync_indexes`] builds the index for a field that
//! became searchable and drops it for one that no longer is.
//!
//! - [`tokenize`]: text to terms (word segmentation, case and accent
//!   folding).
//! - [`query`]: the query syntax (`word`, `prefix*`, `"a phrase"`,
//!   `-excluded`).
//! - [`exec`]: candidate selection and BM25 ranking.
//!
//! # Key layout
//!
//! ```text
//! P {collection} 00 {field} 00 01 {term} 00 {doc_id}   -> positions
//! D {collection} 00 {field} 00 01 {doc_id}             -> document length
//! S {collection} 00 {field} 00 01                      -> field statistics
//! ```
//!
//! `{field}` is escaped like an index id (`00` → `00 FF`). Terms never
//! contain a NUL byte, so the postings of every term starting with `nook`
//! form one key range: a prefix query is a range scan. Positions are
//! LEB128-encoded deltas; the document length is the number of terms
//! (`u32` LE); the statistics are the number of indexed documents and the
//! sum of their lengths (two `u64` LE), for BM25's `N` and average length.
//!
//! Keys starting with `\0` are bookkeeping (see [`sync`]).
//!
//! On an encrypted database (see [`crate::crypto`]) only fields marked
//! `.plaintext()` may be searchable (checked when the database is opened).
//! `{doc_id}` in the keys is then the document's token, and the document
//! length record also holds the id, sealed: `len (u32 LE) | sealed id`.
use std::collections::BTreeMap;

use redb::TableDefinition;
use serde_json::Value;

use crate::crypto::keyring::AAD_SEARCH;
use crate::crypto::Keyring;
use crate::error::NookError;
use crate::index::engine::{escape_into, id_ref, prefix_successor};
use crate::schema::ir::CollectionIr;
use crate::storage::{ReadTx, Visit, WriteTx};

pub mod exec;
pub mod query;
pub(crate) mod sync;
pub mod tokenize;

pub use exec::{ClausePlan, FieldTerms, RankedDoc, SearchOptions, SearchPlan};
pub use query::{Clause, Query, Slot};
pub use sync::SearchSyncReport;

pub(crate) const SEARCH_ENTRIES: TableDefinition<&[u8], &[u8]> =
    TableDefinition::new("search_entries");

const TAG_POSTING: u8 = b'P';
const TAG_DOC: u8 = b'D';
const TAG_STATS: u8 = b'S';

/// Positions of consecutive array items are this far apart (plus one), so
/// a phrase never matches across two items.
const ITEM_GAP: u32 = 1;

/// The storage a search reads: a committed snapshot or a write transaction.
pub(crate) trait SearchSource {
    fn search_get(&self, k: &[u8]) -> Result<Option<Vec<u8>>, NookError>;
    /// Calls `f` with every raw `(key, value)` pair in `[lo, hi)`, in key
    /// order, without copying them, until it returns `Ok(false)`.
    fn search_visit(&self, lo: &[u8], hi: &[u8], f: Visit<'_>) -> Result<(), NookError>;
    /// The keys the source reads with (`None`: unencrypted database).
    fn search_crypto(&self) -> Option<&Keyring>;
}

impl SearchSource for ReadTx {
    fn search_crypto(&self) -> Option<&Keyring> {
        Self::crypto(self)
    }
    fn search_get(&self, k: &[u8]) -> Result<Option<Vec<u8>>, NookError> {
        Self::search_get(self, k)
    }
    fn search_visit(&self, lo: &[u8], hi: &[u8], f: Visit<'_>) -> Result<(), NookError> {
        Self::search_visit(self, lo, hi, f)
    }
}

impl SearchSource for WriteTx<'_> {
    fn search_crypto(&self) -> Option<&Keyring> {
        Self::crypto(self)
    }
    fn search_get(&self, k: &[u8]) -> Result<Option<Vec<u8>>, NookError> {
        Self::search_get(self, k)
    }
    fn search_visit(&self, lo: &[u8], hi: &[u8], f: Visit<'_>) -> Result<(), NookError> {
        Self::search_visit(self, lo, hi, f)
    }
}

// ── keys ─────────────────────────────────────────────────────────────────────

/// `{tag} {collection} 00 {field escaped} 00 01`.
pub(crate) fn base(tag: u8, collection: &str, field: &str) -> Vec<u8> {
    let mut k = Vec::with_capacity(collection.len() + field.len() + 4);
    k.push(tag);
    k.extend_from_slice(collection.as_bytes());
    k.push(0);
    escape_into(field.as_bytes(), &mut k);
    k.extend_from_slice(&[0, 1]);
    k
}

/// Half-open range of every key of `tag` for `(collection, field)`.
pub(crate) fn tag_range(tag: u8, collection: &str, field: &str) -> (Vec<u8>, Vec<u8>) {
    let lo = base(tag, collection, field);
    let hi = prefix_successor(&lo).unwrap_or_default();
    (lo, hi)
}

fn posting_key(collection: &str, field: &str, term: &str, id: &[u8]) -> Vec<u8> {
    let mut k = base(TAG_POSTING, collection, field);
    k.extend_from_slice(term.as_bytes());
    k.push(0);
    k.extend_from_slice(id);
    k
}

fn doc_key(collection: &str, field: &str, id: &[u8]) -> Vec<u8> {
    let mut k = base(TAG_DOC, collection, field);
    k.extend_from_slice(id);
    k
}

fn stats_key(collection: &str, field: &str) -> Vec<u8> {
    base(TAG_STATS, collection, field)
}

/// Range of the postings of exactly `term`.
pub(crate) fn term_range(collection: &str, field: &str, term: &str) -> (Vec<u8>, Vec<u8>) {
    let mut lo = base(TAG_POSTING, collection, field);
    lo.extend_from_slice(term.as_bytes());
    let mut hi = lo.clone();
    lo.push(0);
    hi.push(1);
    (lo, hi)
}

/// Range of the postings of every term starting with `prefix`.
pub(crate) fn prefix_range(collection: &str, field: &str, prefix: &str) -> (Vec<u8>, Vec<u8>) {
    let mut lo = base(TAG_POSTING, collection, field);
    lo.extend_from_slice(prefix.as_bytes());
    let hi = prefix_successor(&lo).unwrap_or_default();
    (lo, hi)
}

/// Splits the part of a posting key after its base into `(term, doc_id)`.
pub(crate) fn split_posting(rest: &[u8]) -> Option<(&[u8], &[u8])> {
    let at = rest.iter().position(|&b| b == 0)?;
    Some((&rest[..at], &rest[at + 1..]))
}

// ── value codecs ─────────────────────────────────────────────────────────────

fn encode_positions(positions: &[u32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(positions.len());
    let mut prev = 0;
    for &p in positions {
        let mut d = p - prev;
        prev = p;
        loop {
            // Low 7 bits; the cast keeps exactly them.
            #[allow(clippy::cast_possible_truncation)]
            let byte = (d & 0x7F) as u8;
            d >>= 7;
            if d == 0 {
                out.push(byte);
                break;
            }
            out.push(byte | 0x80);
        }
    }
    out
}

pub(crate) fn decode_positions(bytes: &[u8]) -> Result<Vec<u32>, NookError> {
    let corrupt = || NookError::Corruption {
        msg: "malformed full-text posting".to_string(),
    };
    let mut out = Vec::new();
    let mut prev: u32 = 0;
    let mut cur: u32 = 0;
    let mut shift = 0;
    for &b in bytes {
        if shift > 28 {
            return Err(corrupt());
        }
        cur |= u32::from(b & 0x7F) << shift;
        if b & 0x80 == 0 {
            prev = prev.checked_add(cur).ok_or_else(corrupt)?;
            out.push(prev);
            cur = 0;
            shift = 0;
        } else {
            shift += 7;
        }
    }
    if shift != 0 {
        return Err(corrupt());
    }
    Ok(out)
}

fn decode_u32(bytes: &[u8]) -> Result<u32, NookError> {
    <[u8; 4]>::try_from(bytes)
        .map(u32::from_le_bytes)
        .map_err(|_| NookError::Corruption {
            msg: "malformed full-text document length".to_string(),
        })
}

/// The length of a document length record: its first four bytes (the rest
/// is the sealed id on an encrypted database).
fn record_len(bytes: &[u8]) -> Result<u32, NookError> {
    decode_u32(bytes.get(..4).unwrap_or(bytes))
}

/// The value of the document length record `key`: the length, followed by
/// the sealed id on an encrypted database.
fn doc_record(
    crypto: Option<&Keyring>,
    key: &[u8],
    len: u32,
    id: &[u8],
) -> Result<Vec<u8>, NookError> {
    let mut out = len.to_le_bytes().to_vec();
    if let Some(k) = crypto {
        out.extend_from_slice(&k.seal_id(AAD_SEARCH, key, id)?);
    }
    Ok(out)
}

/// `(documents, total length)` of one searchable field.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct FieldStats {
    pub docs: u64,
    pub total_len: u64,
}

impl FieldStats {
    fn decode(bytes: &[u8]) -> Result<Self, NookError> {
        let corrupt = || NookError::Corruption {
            msg: "malformed full-text statistics".to_string(),
        };
        if bytes.len() != 16 {
            return Err(corrupt());
        }
        let (a, b) = bytes.split_at(8);
        Ok(Self {
            docs: u64::from_le_bytes(a.try_into().map_err(|_| corrupt())?),
            total_len: u64::from_le_bytes(b.try_into().map_err(|_| corrupt())?),
        })
    }

    fn encode(self) -> [u8; 16] {
        let mut out = [0; 16];
        out[..8].copy_from_slice(&self.docs.to_le_bytes());
        out[8..].copy_from_slice(&self.total_len.to_le_bytes());
        out
    }
}

pub(crate) fn read_stats<S: SearchSource + ?Sized>(
    src: &S,
    collection: &str,
    field: &str,
) -> Result<FieldStats, NookError> {
    src.search_get(&stats_key(collection, field))?
        .map_or_else(|| Ok(FieldStats::default()), |b| FieldStats::decode(&b))
}

/// The length and id of the document stored under `doc_ref` (its id, or
/// its token on an encrypted database) in the index of `field`.
pub(crate) fn read_doc<S: SearchSource + ?Sized>(
    src: &S,
    collection: &str,
    field: &str,
    doc_ref: &[u8],
) -> Result<Option<(u32, Vec<u8>)>, NookError> {
    let key = doc_key(collection, field, doc_ref);
    let Some(b) = src.search_get(&key)? else {
        return Ok(None);
    };
    let len = record_len(&b)?;
    let id = match src.search_crypto() {
        None => doc_ref.to_vec(),
        Some(k) => k.open_id(AAD_SEARCH, &key, b.get(4..).unwrap_or_default())?,
    };
    Ok(Some((len, id)))
}

// ── maintenance ──────────────────────────────────────────────────────────────

/// The terms of a field value with their positions, and the value's length
/// in terms; `None` when the value is not text (missing, null, ...).
fn field_terms(value: Option<&Value>) -> Option<(BTreeMap<String, Vec<u32>>, u32)> {
    let mut terms: BTreeMap<String, Vec<u32>> = BTreeMap::new();
    let mut pos: u32 = 0;
    let mut len: u32 = 0;
    let mut add = |text: &str, pos: &mut u32, len: &mut u32| {
        for term in tokenize::tokenize(text) {
            terms.entry(term).or_default().push(*pos);
            *pos = pos.saturating_add(1);
            *len = len.saturating_add(1);
        }
    };
    match value? {
        Value::String(s) => add(s, &mut pos, &mut len),
        Value::Array(items) => {
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    pos = pos.saturating_add(ITEM_GAP);
                }
                if let Value::String(s) = item {
                    add(s, &mut pos, &mut len);
                }
            }
        }
        _ => return None,
    }
    Some((terms, len))
}

/// Adds `doc` (stored under `id`) to the full-text index of every
/// searchable field of `ir`. Part of every write path of
/// [`crate::collection::Collection`].
///
/// # Errors
///
/// Storage errors.
pub(crate) fn index_doc(
    tx: &mut WriteTx<'_>,
    collection: &str,
    ir: &CollectionIr,
    doc: &Value,
    id: &[u8],
) -> Result<(), NookError> {
    for field in ir.searchable_fields() {
        index_field(tx, collection, field, doc, id)?;
    }
    Ok(())
}

/// Indexes `doc` (stored under `id`) under one searchable field. Indexing
/// a document twice replaces its length, so a build after incremental
/// writes stays consistent.
pub(crate) fn index_field(
    tx: &mut WriteTx<'_>,
    collection: &str,
    field: &str,
    doc: &Value,
    id: &[u8],
) -> Result<(), NookError> {
    let Some((terms, len)) = field_terms(doc.get(field)) else {
        return Ok(());
    };
    let r = id_ref(tx.crypto(), collection, id);
    for (term, positions) in &terms {
        tx.search_put(
            &posting_key(collection, field, term, &r),
            &encode_positions(positions),
        )?;
    }
    let dk = doc_key(collection, field, &r);
    let mut stats = read_stats(&*tx, collection, field)?;
    if let Some(old) = tx.search_get(&dk)? {
        // Already indexed (an earlier build): replace its length.
        stats.total_len = stats.total_len.saturating_sub(u64::from(record_len(&old)?));
    } else {
        stats.docs += 1;
    }
    stats.total_len += u64::from(len);
    let record = doc_record(tx.crypto(), &dk, len, id)?;
    tx.search_put(&dk, &record)?;
    tx.search_put(&stats_key(collection, field), &stats.encode())
}

/// Removes `doc` (stored under `id`) from the full-text index of every
/// searchable field of `ir`.
///
/// # Errors
///
/// Storage errors.
pub(crate) fn unindex_doc(
    tx: &mut WriteTx<'_>,
    collection: &str,
    ir: &CollectionIr,
    doc: &Value,
    id: &[u8],
) -> Result<(), NookError> {
    let r = id_ref(tx.crypto(), collection, id);
    for field in ir.searchable_fields() {
        let Some((terms, _)) = field_terms(doc.get(field)) else {
            continue;
        };
        for term in terms.keys() {
            tx.search_delete(&posting_key(collection, field, term, &r))?;
        }
        let dk = doc_key(collection, field, &r);
        if let Some(old) = tx.search_get(&dk)? {
            let mut stats = read_stats(&*tx, collection, field)?;
            stats.docs = stats.docs.saturating_sub(1);
            stats.total_len = stats.total_len.saturating_sub(u64::from(record_len(&old)?));
            tx.search_delete(&dk)?;
            tx.search_put(&stats_key(collection, field), &stats.encode())?;
        }
    }
    Ok(())
}

/// Removes every posting, length and statistic of `(collection, field)`.
pub(crate) fn drop_field(
    tx: &mut WriteTx<'_>,
    collection: &str,
    field: &str,
) -> Result<(), NookError> {
    for tag in [TAG_POSTING, TAG_DOC, TAG_STATS] {
        let (lo, hi) = tag_range(tag, collection, field);
        for (k, _) in tx.search_range(&lo, &hi)? {
            tx.search_delete(&k)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn positions_round_trip() {
        for ps in [
            vec![],
            vec![0],
            vec![0, 1, 2],
            vec![5, 200, 70_000, u32::MAX],
        ] {
            assert_eq!(decode_positions(&encode_positions(&ps)).unwrap(), ps);
        }
        assert!(decode_positions(&[0x80]).is_err());
        assert!(decode_positions(&[0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0x01]).is_err());
    }

    #[test]
    fn term_ranges_are_exact_and_prefix_ranges_cover_longer_terms() {
        let k = |t: &str| posting_key("c", "body", t, b"id");
        let (lo, hi) = term_range("c", "body", "nook");
        assert!(lo <= k("nook") && k("nook") < hi);
        assert!(!(lo <= k("nookdb") && k("nookdb") < hi));
        let (lo, hi) = prefix_range("c", "body", "nook");
        for t in ["nook", "nookdb", "nookwright"] {
            assert!(lo <= k(t) && k(t) < hi, "{t}");
        }
        assert!(!(lo <= k("noo") && k("noo") < hi));
        assert!(!(lo <= k("nool") && k("nool") < hi));
    }

    #[test]
    fn field_names_do_not_bleed_into_each_other() {
        let (lo, hi) = tag_range(TAG_POSTING, "c", "a");
        let other = posting_key("c", "ab", "x", b"1");
        assert!(!(lo <= other && other < hi));
        let other = posting_key("c\u{1}", "a", "x", b"1");
        assert!(!(lo <= other && other < hi));
    }

    #[test]
    fn array_items_are_separated_by_a_gap() {
        let (terms, len) = field_terms(Some(&serde_json::json!(["local first", "sync"]))).unwrap();
        assert_eq!(len, 3);
        assert_eq!(terms["local"], [0]);
        assert_eq!(terms["first"], [1]);
        assert_eq!(terms["sync"], [3]);
        assert!(field_terms(Some(&Value::Null)).is_none());
        assert!(field_terms(None).is_none());
    }
}
