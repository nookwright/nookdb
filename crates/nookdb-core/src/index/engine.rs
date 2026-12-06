//! `index_entries` table: key codec, maintenance and range lookups.
//!
//! # Key layout
//!
//! ```text
//! {collection} 0x00 {index id} {component}* {doc_id}   ->   doc_id
//! ```
//!
//! - `index id` names the index: every field name string-escaped (see
//!   below) and terminated, then `00 00`. It is self-delimiting and no
//!   index id is a prefix of another, so the entries of `["a"]` and
//!   `["a", "b"]` never share a key prefix.
//! - one `component` per indexed field, in index order. Each starts with a
//!   type tag and is self-delimiting, so a tuple of components followed by
//!   the doc id needs no separators.
//! - `doc_id` last: entries with equal components are ordered by id, the
//!   same tie-break `find` uses when it sorts.
//!
//! # Component encoding (order-preserving)
//!
//! Byte order of encoded components equals the order `find` sorts values
//! in, so a key range is a value range and walking an index yields sorted
//! documents:
//!
//! | tag | type | payload |
//! | --- | --- | --- |
//! | `0x10` | boolean | `00` (false) or `01` (true) |
//! | `0x20` | number | 16 bytes, see `encode_number` |
//! | `0x30` | string | bytes with `00` escaped as `00 FF`, then `00 01` |
//! | `0x40` | array / object | none (all such values sort as equal) |
//! | `0xF0` | null or missing | none (sorts last) |
//!
//! The string escape keeps byte order (`"a"` < `"a\0b"` < `"ab"`) and makes
//! the encoding self-delimiting, so no two values collide and a value that
//! is a byte prefix of another never matches it.
//!
//! # Encrypted databases
//!
//! On an encrypted database (see [`crate::crypto`]):
//!
//! - a field not marked `.plaintext()` is stored as `0x50` followed by the
//!   32-byte HMAC-SHA256 of its encoding above (keyed, and bound to the
//!   collection and field). Equal values still share a component, so
//!   equality, `$in` and unique checks work; ranges, prefixes and sorts do
//!   not, and the planner never uses such a component for them;
//! - `doc_id` in the key is the document's token (as in the document table),
//!   and the value is the id sealed with AES-256-GCM (bound to the key), so
//!   index reads still return ids without the file revealing them.
use redb::TableDefinition;
use serde_json::{Number, Value};

use crate::crypto::keyring::AAD_INDEX;
use crate::crypto::Keyring;
use crate::error::NookError;
use crate::schema::ir::IndexIr;
use crate::storage::{ReadTx, WriteTx};

pub(crate) const INDEX_ENTRIES: TableDefinition<&[u8], &[u8]> =
    TableDefinition::new("index_entries");

/// Separator between the collection name and the index id.
const SEP: u8 = 0;

/// Type tag of an encoded boolean component.
pub(crate) const TAG_BOOL: u8 = 0x10;
/// Type tag of an encoded number component.
pub(crate) const TAG_NUMBER: u8 = 0x20;
/// Type tag of an encoded string component.
pub(crate) const TAG_STRING: u8 = 0x30;
/// Type tag of an encoded array or object component.
pub(crate) const TAG_OTHER: u8 = 0x40;
/// Type tag of a hashed component (encrypted database, field not marked
/// plaintext): followed by a 32-byte keyed hash.
pub(crate) const TAG_HASH: u8 = 0x50;
/// Payload length of a hashed component.
const HASH_LEN: usize = 32;
/// Type tag of an encoded null or missing component.
pub(crate) const TAG_NULL: u8 = 0xF0;

/// Payload length of a number component.
const NUMBER_LEN: usize = 16;

/// Appends `s` with every `00` byte escaped as `00 FF` (no terminator).
pub(crate) fn escape_into(s: &[u8], out: &mut Vec<u8>) {
    for &b in s {
        out.push(b);
        if b == 0 {
            out.push(0xFF);
        }
    }
}

/// Appends an order-preserving encoding of a JSON number.
///
/// `F` is the value rounded to the nearest `f64` (a monotone rounding),
/// with `-0` folded into `+0`, written as IEEE bits with the sign bit
/// flipped (and all bits flipped for negatives) so unsigned byte order is
/// numeric order. Two numbers that round to the same `F` can only be
/// integers above `2^53`; the exact difference `value - F` (small) follows
/// as a sign-flipped big-endian `i64`. The result orders exactly like
/// `crate::query::cmp_numbers`, and numerically equal values (`1`, `1.0`)
/// encode identically.
#[allow(
    clippy::cast_precision_loss,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss
)]
fn encode_number(n: &Number, out: &mut Vec<u8>) {
    let exact = n
        .as_i64()
        .map(i128::from)
        .or_else(|| n.as_u64().map(i128::from));
    // `i as f64` rounds to nearest; the result is integral and at most
    // 2^64 in magnitude, so `f as i128` is exact.
    let (f, diff) = exact.map_or_else(
        || (n.as_f64().unwrap_or(0.0), 0),
        |i| {
            let f = i as f64;
            (f, i - f as i128)
        },
    );
    let f = if f == 0.0 { 0.0 } else { f };
    let bits = f.to_bits();
    let ordered = if bits >> 63 == 1 {
        !bits
    } else {
        bits | (1 << 63)
    };
    out.extend_from_slice(&ordered.to_be_bytes());
    // |diff| <= 2^11 for any i64/u64, so it always fits.
    let diff = i64::try_from(diff).unwrap_or(0);
    out.extend_from_slice(&((diff as u64) ^ (1 << 63)).to_be_bytes());
}

/// Appends the encoded component for one field value. `None` (missing)
/// encodes like `null`.
pub(crate) fn encode_component(v: Option<&Value>, out: &mut Vec<u8>) {
    match v {
        None | Some(Value::Null) => out.push(TAG_NULL),
        Some(Value::Bool(b)) => {
            out.push(TAG_BOOL);
            out.push(u8::from(*b));
        }
        Some(Value::Number(n)) => {
            out.push(TAG_NUMBER);
            encode_number(n, out);
        }
        Some(Value::String(s)) => {
            out.push(TAG_STRING);
            escape_into(s.as_bytes(), out);
            out.extend_from_slice(&[0, 1]);
        }
        Some(Value::Array(_) | Value::Object(_)) => out.push(TAG_OTHER),
    }
}

/// The encoded component for `v` as a fresh vector.
#[must_use]
pub fn encode_index_value(v: &Value) -> Vec<u8> {
    let mut out = Vec::new();
    encode_component(Some(v), &mut out);
    out
}

/// Length of the encoded component at the start of `bytes`, or `None` if
/// `bytes` does not start with a complete component.
pub(crate) fn component_len(bytes: &[u8]) -> Option<usize> {
    match *bytes.first()? {
        TAG_BOOL => (bytes.len() >= 2).then_some(2),
        TAG_NUMBER => (bytes.len() > NUMBER_LEN).then_some(NUMBER_LEN + 1),
        TAG_STRING => {
            let mut i = 1;
            loop {
                match (bytes.get(i)?, bytes.get(i + 1)) {
                    (0, Some(1)) => return Some(i + 2),
                    (0, _) => i += 2,
                    _ => i += 1,
                }
            }
        }
        TAG_OTHER | TAG_NULL => Some(1),
        TAG_HASH => (bytes.len() > HASH_LEN).then_some(HASH_LEN + 1),
        _ => None,
    }
}

/// `true` when field `i` of `idx` is stored hashed: the database is
/// encrypted and the field is not marked plaintext.
pub(crate) fn is_hashed(crypto: Option<&Keyring>, idx: &IndexIr, i: usize) -> bool {
    crypto.is_some() && !idx.plaintext.get(i).copied().unwrap_or(false)
}

/// `true` when some field of `idx` is stored hashed.
pub(crate) fn has_hashed(crypto: Option<&Keyring>, idx: &IndexIr) -> bool {
    (0..idx.fields.len()).any(|i| is_hashed(crypto, idx, i))
}

/// Appends the hashed component standing for the encoded component `enc`
/// of `field`.
pub(crate) fn push_hashed(
    k: &Keyring,
    collection: &str,
    field: &str,
    enc: &[u8],
    out: &mut Vec<u8>,
) {
    out.push(TAG_HASH);
    out.extend_from_slice(&k.index_hash(collection, field, enc));
}

/// The component of field `i` of `idx` for the encoded component `enc`:
/// `enc` itself, or its hashed form.
pub(crate) fn stored_component(
    crypto: Option<&Keyring>,
    collection: &str,
    idx: &IndexIr,
    i: usize,
    enc: Vec<u8>,
) -> Vec<u8> {
    match crypto {
        Some(k) if is_hashed(crypto, idx, i) => {
            let mut out = Vec::with_capacity(HASH_LEN + 1);
            push_hashed(k, collection, &idx.fields[i], &enc, &mut out);
            out
        }
        _ => enc,
    }
}

/// The bytes a document id occupies at the end of an index key: the id, or
/// its token on an encrypted database.
pub(crate) fn id_ref(crypto: Option<&Keyring>, collection: &str, id: &[u8]) -> Vec<u8> {
    crypto.map_or_else(|| id.to_vec(), |k| k.doc_token(collection, id).to_vec())
}

/// The document id stored as the value of the index entry `key`.
///
/// # Errors
///
/// `NookError::Corruption` when a sealed id fails authentication.
pub(crate) fn open_entry_id(
    crypto: Option<&Keyring>,
    key: &[u8],
    value: Vec<u8>,
) -> Result<Vec<u8>, NookError> {
    match crypto {
        None => Ok(value),
        Some(k) => k.open_id(AAD_INDEX, key, &value),
    }
}

/// The smallest byte string greater than every string that starts with
/// `p`, or `None` when no such string exists (`p` is all `FF`).
#[must_use]
pub(crate) fn prefix_successor(p: &[u8]) -> Option<Vec<u8>> {
    let mut out = p.to_vec();
    while let Some(last) = out.pop() {
        if last < 0xFF {
            out.push(last + 1);
            return Some(out);
        }
    }
    None
}

/// `{collection} 0x00 {index id}`: the prefix every entry of the index
/// over `fields` starts with.
pub(crate) fn index_prefix(collection: &str, fields: &[String]) -> Vec<u8> {
    let names: usize = fields.iter().map(|f| f.len() + 2).sum();
    let mut k = Vec::with_capacity(collection.len() + names + 3);
    k.extend_from_slice(collection.as_bytes());
    k.push(SEP);
    for f in fields {
        escape_into(f.as_bytes(), &mut k);
        k.extend_from_slice(&[0, 1]);
    }
    k.extend_from_slice(&[0, 0]);
    k
}

/// Appends the stored components of `doc` for every field of `idx`
/// (hashed where [`is_hashed`]).
fn encode_components(
    crypto: Option<&Keyring>,
    collection: &str,
    idx: &IndexIr,
    doc: &Value,
    out: &mut Vec<u8>,
) {
    let mut enc = Vec::new();
    for (i, f) in idx.fields.iter().enumerate() {
        match crypto {
            Some(k) if is_hashed(crypto, idx, i) => {
                enc.clear();
                encode_component(doc.get(f), &mut enc);
                push_hashed(k, collection, f, &enc, out);
            }
            _ => encode_component(doc.get(f), out),
        }
    }
}

/// The encoded component tuple of `doc` under `idx` (no prefix, no id), in
/// the plaintext encoding: used to compare tuples in memory.
pub(crate) fn encode_tuple(idx: &IndexIr, doc: &Value) -> Vec<u8> {
    let mut out = Vec::new();
    encode_components(None, "", idx, doc, &mut out);
    out
}

fn entry_key(
    crypto: Option<&Keyring>,
    collection: &str,
    idx: &IndexIr,
    doc: &Value,
    doc_id: &[u8],
) -> Vec<u8> {
    let mut k = index_prefix(collection, &idx.fields);
    encode_components(crypto, collection, idx, doc, &mut k);
    k.extend_from_slice(&id_ref(crypto, collection, doc_id));
    k
}

/// Half-open key range `[lo, hi)` holding every entry whose encoded
/// component tuple starts with `components` (which may be empty: then the
/// whole index).
pub(crate) fn tuple_range(
    collection: &str,
    fields: &[String],
    components: &[u8],
) -> (Vec<u8>, Vec<u8>) {
    let mut lo = index_prefix(collection, fields);
    lo.extend_from_slice(components);
    // The prefix starts with a non-empty collection name followed by `00`,
    // so it is never all `FF` and always has a successor.
    let hi = prefix_successor(&lo).unwrap_or_default();
    (lo, hi)
}

/// Half-open key range `[lo, hi)` selecting every entry of the index over
/// `fields`, whatever its values. Used to drop an index that the schema no
/// longer declares.
pub(crate) fn index_range(collection: &str, fields: &[String]) -> (Vec<u8>, Vec<u8>) {
    tuple_range(collection, fields, &[])
}

/// Inserts the entry for `doc` (stored under `doc_id`) into `idx`. A
/// missing field is indexed as `null`.
///
/// # Errors
///
/// Returns `NookError::Storage` on underlying failure.
pub fn put_doc_entry(
    tx: &mut WriteTx<'_>,
    collection: &str,
    idx: &IndexIr,
    doc: &Value,
    doc_id: &[u8],
) -> Result<(), NookError> {
    let key = entry_key(tx.crypto(), collection, idx, doc, doc_id);
    match tx.crypto() {
        None => tx.index_put(&key, doc_id),
        Some(k) => {
            let sealed = k.seal_id(AAD_INDEX, &key, doc_id)?;
            tx.index_put(&key, &sealed)
        }
    }
}

/// Removes the entry for `doc` (stored under `doc_id`) from `idx`.
///
/// # Errors
///
/// Returns `NookError::Storage` on underlying failure.
pub fn delete_doc_entry(
    tx: &mut WriteTx<'_>,
    collection: &str,
    idx: &IndexIr,
    doc: &Value,
    doc_id: &[u8],
) -> Result<(), NookError> {
    tx.index_delete(&entry_key(tx.crypto(), collection, idx, doc, doc_id))
}

/// `true` when `idx` already holds an entry with the same component tuple
/// as `doc`, in the uncommitted state of `tx` (so two colliding inserts in
/// one transaction conflict). Used for unique-index checks.
///
/// # Errors
///
/// Returns `NookError::Storage` on underlying failure.
pub fn tuple_exists_writing(
    tx: &WriteTx<'_>,
    collection: &str,
    idx: &IndexIr,
    doc: &Value,
) -> Result<bool, NookError> {
    let mut tuple = Vec::new();
    encode_components(tx.crypto(), collection, idx, doc, &mut tuple);
    let (lo, hi) = tuple_range(collection, &idx.fields, &tuple);
    Ok(tx.index_range_count(&lo, &hi)? > 0)
}

/// Returns all doc ids indexed under the single-field index on `field` of
/// `collection` with a value equal to `value`, in id order.
///
/// On an encrypted database the field is looked up as a hashed component
/// (a field not marked `.plaintext()`).
///
/// # Errors
///
/// Returns `NookError::Storage` on underlying failure, or
/// `NookError::Corruption` when an entry fails authentication.
pub fn lookup_eq(
    tx: &ReadTx,
    collection: &str,
    field: &str,
    value: &Value,
) -> Result<Vec<Vec<u8>>, NookError> {
    let idx = IndexIr::new(vec![field.to_string()], false);
    let comp = stored_component(tx.crypto(), collection, &idx, 0, encode_index_value(value));
    let (lo, hi) = tuple_range(collection, &idx.fields, &comp);
    let mut ids = tx
        .index_range_entries(&lo, &hi)?
        .into_iter()
        .map(|(k, v)| open_entry_id(tx.crypto(), &k, v))
        .collect::<Result<Vec<_>, _>>()?;
    ids.sort();
    Ok(ids)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::Database;
    use serde_json::json;

    fn db() -> Database {
        Database::open_in_memory().unwrap()
    }

    fn single(field: &str) -> IndexIr {
        IndexIr::new(vec![field.to_string()], false)
    }

    fn enc(s: &str) -> Vec<u8> {
        encode_index_value(&serde_json::from_str(s).unwrap())
    }

    #[test]
    fn number_encoding_orders_like_cmp_numbers() {
        let values = [
            "-1e308",
            "-9223372036854775808",
            "-1.5",
            "-1",
            "-0.5",
            "-5e-324",
            "0",
            "5e-324",
            "0.5",
            "1",
            "1.5",
            "2",
            "9007199254740991",
            "9007199254740992",
            "9007199254740993",
            "9007199254740994",
            "9223372036854775807",
            "18446744073709551615",
            "1e300",
        ];
        for w in values.windows(2) {
            assert!(enc(w[0]) < enc(w[1]), "{} < {}", w[0], w[1]);
        }
        for a in &values {
            for b in &values {
                let x: Number = serde_json::from_str(a).unwrap();
                let y: Number = serde_json::from_str(b).unwrap();
                assert_eq!(
                    crate::query::cmp_numbers(&x, &y),
                    enc(a).cmp(&enc(b)),
                    "{a} vs {b}"
                );
            }
        }
    }

    #[test]
    fn numerically_equal_numbers_encode_identically() {
        assert_eq!(enc("1"), enc("1.0"));
        assert_eq!(enc("0"), enc("-0.0"));
        assert_eq!(enc("9007199254740992"), enc("9007199254740992.0"));
        assert_ne!(enc("9007199254740993"), enc("9007199254740992.0"));
    }

    #[test]
    fn string_encoding_is_order_preserving_and_collision_free() {
        let values = [
            "",
            "\u{0}",
            "a",
            "a\u{0}",
            "a\u{0}b",
            "ab",
            "b",
            "\u{e9}",
            "\u{1F600}",
        ];
        for w in values.windows(2) {
            assert!(
                encode_index_value(&json!(w[0])) < encode_index_value(&json!(w[1])),
                "{:?} < {:?}",
                w[0],
                w[1]
            );
        }
    }

    #[test]
    fn type_tags_order_bool_number_string_other_null() {
        let ordered = [
            "false", "true", "-1", "1e300", "\"\"", "\"zzz\"", "[1]", "null",
        ];
        for w in ordered.windows(2) {
            assert!(enc(w[0]) < enc(w[1]), "{} < {}", w[0], w[1]);
        }
        assert_eq!(enc("[1]"), enc("{\"a\":1}"));
    }

    #[test]
    fn component_len_reads_back_every_encoding() {
        for v in ["true", "-3.25", "\"a\\u0000b\"", "\"\"", "null", "[1,2]"] {
            let mut bytes = enc(v);
            let n = bytes.len();
            bytes.extend_from_slice(b"doc-id");
            assert_eq!(component_len(&bytes), Some(n), "{v}");
        }
        assert_eq!(component_len(&[TAG_STRING, b'a', 0]), None);
        assert_eq!(component_len(&[0x99]), None);
    }

    #[test]
    fn index_ids_are_prefix_free() {
        let a = index_prefix("c", &["a".into()]);
        let ab = index_prefix("c", &["a".into(), "b".into()]);
        let a0b = index_prefix("c", &["a\u{0}b".into()]);
        for (x, y) in [(&a, &ab), (&a, &a0b), (&ab, &a0b)] {
            assert!(!x.starts_with(y) && !y.starts_with(x));
        }
    }

    #[test]
    fn prefix_successor_skips_trailing_ff() {
        assert_eq!(prefix_successor(&[1, 2]), Some(vec![1, 3]));
        assert_eq!(prefix_successor(&[1, 0xFF, 0xFF]), Some(vec![2]));
        assert_eq!(prefix_successor(&[0xFF]), None);
    }

    #[test]
    fn put_then_lookup_returns_doc_ids_and_delete_removes_them() {
        let db = db();
        let idx = single("role");
        db.write(|tx| {
            put_doc_entry(tx, "u", &idx, &json!({"role":"admin"}), b"u1")?;
            put_doc_entry(tx, "u", &idx, &json!({"role":"admin"}), b"u2")?;
            put_doc_entry(tx, "u", &idx, &json!({"role":"user"}), b"u3")
        })
        .unwrap();
        let hits = db
            .read(|tx| lookup_eq(tx, "u", "role", &json!("admin")))
            .unwrap();
        assert_eq!(hits, vec![b"u1".to_vec(), b"u2".to_vec()]);
        db.write(|tx| delete_doc_entry(tx, "u", &idx, &json!({"role":"admin"}), b"u1"))
            .unwrap();
        let hits = db
            .read(|tx| lookup_eq(tx, "u", "role", &json!("admin")))
            .unwrap();
        assert_eq!(hits, vec![b"u2".to_vec()]);
    }

    /// `"a"`, `"a\0b"` and `"ab"` are distinct values: an equality lookup
    /// of one never returns another, whatever the doc ids look like.
    #[test]
    fn value_prefixes_and_nul_bytes_do_not_cross_match() {
        let db = db();
        let idx = single("name");
        db.write(|tx| {
            put_doc_entry(tx, "u", &idx, &json!({"name":"a"}), b"b")?;
            put_doc_entry(tx, "u", &idx, &json!({"name":"a\u{0}b"}), b"c")?;
            put_doc_entry(tx, "u", &idx, &json!({"name":"ab"}), b"d")
        })
        .unwrap();
        for (v, id) in [("a", b"b"), ("a\u{0}b", b"c"), ("ab", b"d")] {
            let hits = db.read(|tx| lookup_eq(tx, "u", "name", &json!(v))).unwrap();
            assert_eq!(hits, vec![id.to_vec()], "{v:?}");
        }
    }

    /// A field name that is a byte-prefix of another field name must not
    /// cross-match.
    #[test]
    fn adjacent_field_names_do_not_bleed() {
        let db = db();
        db.write(|tx| {
            put_doc_entry(tx, "u", &single("role"), &json!({"role":"x"}), b"r1")?;
            put_doc_entry(tx, "u", &single("roles"), &json!({"roles":"x"}), b"r2")
        })
        .unwrap();
        let hits = db
            .read(|tx| lookup_eq(tx, "u", "role", &json!("x")))
            .unwrap();
        assert_eq!(hits, vec![b"r1".to_vec()]);
    }

    #[test]
    fn unique_tuple_check_sees_the_write_transaction() {
        let db = db();
        let idx = IndexIr::new(vec!["a".into(), "b".into()], true);
        db.write(|tx| {
            put_doc_entry(tx, "u", &idx, &json!({"a":1,"b":"x"}), b"1")?;
            assert!(tuple_exists_writing(
                tx,
                "u",
                &idx,
                &json!({"a":1.0,"b":"x"})
            )?);
            assert!(!tuple_exists_writing(
                tx,
                "u",
                &idx,
                &json!({"a":1,"b":"y"})
            )?);
            Ok(())
        })
        .unwrap();
    }
}
