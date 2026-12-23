//! Fuzz harnesses shared by the cargo-fuzz targets in `fuzz/` and by the
//! deterministic smoke test `tests/fuzz_smoke.rs`.
//!
//! Every harness takes raw bytes. Inputs that parse as the harness's JSON
//! shape are used as written (so seed corpora stay human-readable); any
//! other bytes drive a structured generator built on [`arbitrary`], which
//! keeps random inputs close to the shapes the engine actually handles.
//!
//! A harness returns normally for every input it accepts or rejects with
//! a typed error. It panics only when an invariant is broken, and that
//! panic is the finding.
//!
//! Enabled by the `fuzzing` cargo feature. Not part of the public API.
#![allow(clippy::missing_panics_doc)]

use std::sync::atomic::{AtomicBool, Ordering};

use arbitrary::Unstructured;
use serde_json::{Map, Number, Value};

use crate::backup::{read_backup, write_backup, RestoreOptions};
use crate::codec::doc::{decode_document, encode_document, IdentityCodec};
use crate::codec::{
    collection_of_composite, collection_prefix_lower, collection_prefix_upper, encode_key,
    strip_collection_prefix,
};
use crate::collection::Collection;
use crate::database::Database;
use crate::error::{NookError, NookErrorKind};
use crate::query::{QueryOptions, SortDir};
use crate::schema::ir::SchemaIr;
use crate::schema::validate::validate_document;

type ArbResult<T> = arbitrary::Result<T>;

/// Deepest nesting the structured JSON generator produces.
const MAX_DEPTH: u32 = 4;

/// Strings the generators draw from. They cover the schema's enum
/// variants, id-like values, an email shape, a date, a NUL byte and
/// multi-byte characters.
const STRINGS: &[&str] = &[
    "",
    "1",
    "2",
    "3",
    "a",
    "b",
    "c",
    "AB1",
    "admin",
    "user",
    "guest",
    "x@y.z",
    "2026-01-01T00:00:00.000Z",
    "a\0b",
    "\u{e9}\u{1F600}",
    "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz",
];

/// Numbers around the edges of exact integer and float representation.
const NUMBERS: &[&str] = &[
    "0",
    "-0.0",
    "1",
    "1.0",
    "-1",
    "0.5",
    "150",
    "151",
    "9007199254740992",
    "9007199254740993",
    "9007199254740992.0",
    "9223372036854775807",
    "-9223372036854775808",
    "18446744073709551615",
    "1e308",
    "-1e308",
    "5e-324",
];

fn arb_str(u: &mut Unstructured<'_>) -> ArbResult<String> {
    if u.ratio(3, 4)? {
        Ok((*u.choose(STRINGS)?).to_string())
    } else {
        let s: &str = u.arbitrary()?;
        Ok(s.chars().take(64).collect())
    }
}

fn arb_number(u: &mut Unstructured<'_>) -> ArbResult<Value> {
    Ok(match u.int_in_range(0u8..=3)? {
        0 => {
            let n: &str = u.choose(NUMBERS)?;
            serde_json::from_str(n).unwrap_or(Value::Null)
        }
        1 => Value::from(u.arbitrary::<i64>()?),
        2 => Value::from(u.arbitrary::<u64>()?),
        _ => Number::from_f64(u.arbitrary::<f64>()?).map_or(Value::Null, Value::Number),
    })
}

/// Generates any JSON value, nested at most [`MAX_DEPTH`] levels. Object
/// keys come from `keys` most of the time.
fn arb_value(u: &mut Unstructured<'_>, depth: u32, keys: &[&str]) -> ArbResult<Value> {
    let top = if depth >= MAX_DEPTH { 3 } else { 5 };
    Ok(match u.int_in_range(0u8..=top)? {
        0 => Value::Null,
        1 => Value::Bool(u.arbitrary()?),
        2 => arb_number(u)?,
        3 => Value::String(arb_str(u)?),
        4 => {
            let n = u.int_in_range(0usize..=4)?;
            let mut items = Vec::with_capacity(n);
            for _ in 0..n {
                items.push(arb_value(u, depth + 1, keys)?);
            }
            Value::Array(items)
        }
        _ => {
            let n = u.int_in_range(0usize..=4)?;
            let mut map = Map::new();
            for _ in 0..n {
                let k = arb_key(u, keys)?;
                map.insert(k, arb_value(u, depth + 1, keys)?);
            }
            Value::Object(map)
        }
    })
}

fn arb_key(u: &mut Unstructured<'_>, keys: &[&str]) -> ArbResult<String> {
    if !keys.is_empty() && u.ratio(4, 5)? {
        Ok((*u.choose(keys)?).to_string())
    } else {
        arb_str(u)
    }
}

/// Parses `data` as a JSON value when it is one; `None` otherwise.
fn json_input(data: &[u8]) -> Option<Value> {
    serde_json::from_slice(data).ok()
}

// ── 1. composite-key codec ──────────────────────────────────────────────────

/// Composite-key codec: `encode_key`, the prefix bounds,
/// `strip_collection_prefix` and `collection_of_composite`.
pub fn codec(data: &[u8]) {
    // Raw bytes as a stored composite key.
    if let Some(c) = collection_of_composite(data) {
        assert_ne!(c, "");
        assert!(data.starts_with(c.as_bytes()));
        assert_eq!(data.get(c.len()), Some(&0));
        assert!(strip_collection_prefix(data, c).is_some());
    }

    let mut u = Unstructured::new(data);
    let Ok(collection) = u.arbitrary::<String>() else {
        return;
    };
    let user_key = u.take_rest();

    match encode_key(&collection, user_key) {
        Ok(key) => {
            assert!(!collection.is_empty() && !collection.contains('\0'));
            assert_eq!(key.len(), collection.len() + 1 + user_key.len());
            assert_eq!(strip_collection_prefix(&key, &collection), Some(user_key));
            assert_eq!(collection_of_composite(&key), Some(collection.as_str()));
            let lo = collection_prefix_lower(&collection).expect("valid collection");
            let hi = collection_prefix_upper(&collection).expect("valid collection");
            assert!(lo.as_slice() <= key.as_slice());
            assert!(key.as_slice() < hi.as_slice());
        }
        Err(e) => {
            assert_eq!(e.kind(), NookErrorKind::InvalidArg);
            assert!(collection.is_empty() || collection.contains('\0'));
            assert!(collection_prefix_lower(&collection).is_err());
            assert!(collection_prefix_upper(&collection).is_err());
        }
    }
}

// ── 2. filter validation and matching ───────────────────────────────────────

/// Two collections with the same fields: `a` declares secondary indexes,
/// `b` does not. Every query must return the same documents from both, so
/// the index fast paths are checked against the full scan.
const FILTER_SCHEMA: &str = r#"{
  "a": {"idField":"id","fields":[
    {"name":"id","type":"id"},
    {"name":"name","type":"string","max":12},
    {"name":"role","type":"enum","variants":["admin","user","guest"]},
    {"name":"n","type":"number"},
    {"name":"f","type":"number","optional":true,"nullable":true},
    {"name":"flag","type":"boolean","optional":true},
    {"name":"tags","type":"array","optional":true,"items":{"type":"string"}}],
    "indexes":[{"field":"role"},{"field":"n"},{"field":"name"},{"fields":["role","n"]},
      {"fields":["name","role"],"unique":false}]},
  "b": {"idField":"id","fields":[
    {"name":"id","type":"id"},
    {"name":"name","type":"string","max":12},
    {"name":"role","type":"enum","variants":["admin","user","guest"]},
    {"name":"n","type":"number"},
    {"name":"f","type":"number","optional":true,"nullable":true},
    {"name":"flag","type":"boolean","optional":true},
    {"name":"tags","type":"array","optional":true,"items":{"type":"string"}}],
    "indexes":[]}
}"#;

const FILTER_FIELDS: &[&str] = &["id", "name", "role", "n", "f", "flag", "tags"];
const FILTER_KEYS: &[&str] = &[
    "id", "name", "role", "n", "f", "flag", "tags", "missing", "$or", "$and",
];
const OPERATORS: &[&str] = &[
    "$ne",
    "$in",
    "$nin",
    "$gt",
    "$gte",
    "$lt",
    "$lte",
    "$exists",
    "$startsWith",
    "$contains",
    "$all",
    "$regex",
    "$eq",
    "plain",
];

/// One filter case: documents to insert, then a filter and query options.
struct FilterCase {
    docs: Vec<Value>,
    filter: Value,
    options: QueryOptions,
}

impl FilterCase {
    /// JSON form: `{"docs":[...],"filter":{...},"options":{...}}`.
    fn from_json(v: &Value) -> Option<Self> {
        let obj = v.as_object()?;
        let docs = obj.get("docs")?.as_array()?.clone();
        let filter = obj.get("filter").cloned().unwrap_or(Value::Null);
        let options = obj
            .get("options")
            .map(|o| QueryOptions::parse(Some(&o.to_string())).unwrap_or_default())
            .unwrap_or_default();
        Some(Self {
            docs,
            filter,
            options,
        })
    }

    fn arbitrary(u: &mut Unstructured<'_>) -> ArbResult<Self> {
        let n = u.int_in_range(0usize..=40)?;
        let mut docs = Vec::with_capacity(n);
        for _ in 0..n {
            docs.push(arb_filter_doc(u)?);
        }
        let filter = if u.ratio(1, 16)? {
            arb_value(u, 0, FILTER_KEYS)?
        } else {
            arb_filter(u, 0)?
        };
        let mut options = QueryOptions::default();
        for _ in 0..u.int_in_range(0usize..=2)? {
            let field = arb_key(u, FILTER_FIELDS)?;
            let dir = if u.arbitrary()? {
                SortDir::Asc
            } else {
                SortDir::Desc
            };
            options.sort.push((field, dir));
        }
        if u.ratio(1, 4)? {
            options.limit = Some(usize::from(u.arbitrary::<u8>()? % 16));
        }
        if u.ratio(1, 4)? {
            options.offset = usize::from(u.arbitrary::<u8>()? % 16);
        }
        Ok(Self {
            docs,
            filter,
            options,
        })
    }
}

/// A value of the type `field` declares, mostly; sometimes any value.
fn arb_typed(u: &mut Unstructured<'_>, field: &str) -> ArbResult<Value> {
    if u.ratio(1, 8)? {
        return arb_value(u, 1, FILTER_KEYS);
    }
    Ok(match field {
        "id" => Value::String((*u.choose(&["1", "2", "3", "4", "5", "6", "7", "8"])?).into()),
        "name" => Value::String(arb_str(u)?),
        "role" => Value::String((*u.choose(&["admin", "user", "guest", "root"])?).into()),
        "n" | "f" => {
            if u.ratio(1, 2)? {
                Value::from(u.int_in_range(-3i64..=3)?)
            } else {
                arb_number(u)?
            }
        }
        "flag" => Value::Bool(u.arbitrary()?),
        "tags" => {
            let n = u.int_in_range(0usize..=3)?;
            let mut items = Vec::with_capacity(n);
            for _ in 0..n {
                items.push(Value::String((*u.choose(&["a", "b", "c"])?).into()));
            }
            Value::Array(items)
        }
        _ => arb_value(u, 1, FILTER_KEYS)?,
    })
}

fn arb_filter_doc(u: &mut Unstructured<'_>) -> ArbResult<Value> {
    let mut map = Map::new();
    for field in FILTER_FIELDS {
        if u.ratio(7, 8)? {
            map.insert((*field).to_string(), arb_typed(u, field)?);
        }
    }
    if u.ratio(1, 16)? {
        map.insert("extra".into(), Value::Null);
    }
    Ok(Value::Object(map))
}

/// Item of the array field `tags`, mostly; sometimes any value.
fn arb_item(u: &mut Unstructured<'_>, field: &str) -> ArbResult<Value> {
    if field == "tags" && u.ratio(3, 4)? {
        Ok(Value::String((*u.choose(&["a", "b", "c", "d"])?).into()))
    } else {
        arb_typed(u, field)
    }
}

fn arb_filter(u: &mut Unstructured<'_>, depth: u32) -> ArbResult<Value> {
    let mut map = Map::new();
    if depth < 2 && u.ratio(1, 4)? {
        let op = if u.arbitrary()? { "$or" } else { "$and" };
        let mut subs = Vec::new();
        for _ in 0..u.int_in_range(0usize..=3)? {
            subs.push(arb_filter(u, depth + 1)?);
        }
        map.insert(op.to_string(), Value::Array(subs));
    }
    for _ in 0..u.int_in_range(0usize..=3)? {
        let field = arb_key(u, FILTER_KEYS)?;
        let cond = if u.ratio(1, 2)? {
            arb_typed(u, &field)?
        } else {
            let mut ops = Map::new();
            for _ in 0..u.int_in_range(1usize..=2)? {
                let op: &str = u.choose(OPERATORS)?;
                let operand = match op {
                    "$in" | "$nin" | "$all" if u.ratio(3, 4)? => {
                        let n = u.int_in_range(0usize..=3)?;
                        let mut items = Vec::with_capacity(n);
                        for _ in 0..n {
                            items.push(arb_item(u, &field)?);
                        }
                        Value::Array(items)
                    }
                    "$exists" if u.ratio(3, 4)? => Value::Bool(u.arbitrary()?),
                    "$startsWith" if u.ratio(3, 4)? => {
                        let s = arb_str(u)?;
                        let cut = u.int_in_range(0usize..=s.chars().count())?;
                        Value::String(s.chars().take(cut).collect())
                    }
                    "$gt" | "$gte" | "$lt" | "$lte" if u.ratio(1, 4)? => Value::String(arb_str(u)?),
                    "$contains" => arb_item(u, &field)?,
                    _ => arb_typed(u, &field)?,
                };
                ops.insert(op.to_string(), operand);
            }
            Value::Object(ops)
        };
        map.insert(field, cond);
    }
    Ok(Value::Object(map))
}

/// Owns a scratch in-memory database for [`FilterHarness::run`]. Every
/// run happens inside a write transaction that is rolled back, so runs are
/// independent.
pub struct FilterHarness {
    db: Database,
    schema: SchemaIr,
}

impl Default for FilterHarness {
    fn default() -> Self {
        Self::new()
    }
}

impl FilterHarness {
    #[must_use]
    pub fn new() -> Self {
        let db = Database::open_in_memory().expect("open db");
        let schema = SchemaIr::compile(FILTER_SCHEMA).expect("filter schema compiles");
        Self { db, schema }
    }

    /// Inserts the case's documents, then runs `find`, `count` and `delete`
    /// with its filter. Typed errors are fine; a panic, or a disagreement
    /// between the indexed and the unindexed collection, is a finding.
    pub fn run(&self, data: &[u8]) {
        let case = json_input(data).and_then(|v| FilterCase::from_json(&v));
        let case = match case {
            Some(c) => c,
            None => match FilterCase::arbitrary(&mut Unstructured::new(data)) {
                Ok(c) => c,
                Err(_) => return,
            },
        };
        let a = Collection::new(&self.db, &self.schema, "a").expect("collection a");
        let b = Collection::new(&self.db, &self.schema, "b").expect("collection b");

        let outcome = self.db.write_discard(|tx| {
            let mut inserted = 0usize;
            for doc in &case.docs {
                let ra = a.insert_in_tx(tx, doc);
                let rb = b.insert_in_tx(tx, doc);
                assert_eq!(
                    ra.as_ref().map_err(NookError::kind).err(),
                    rb.as_ref().map_err(NookError::kind).err(),
                    "insert outcome differs between the indexed and plain collection for {doc}"
                );
                if ra.is_ok() {
                    inserted += 1;
                }
            }

            let fa = a.find_in_tx(tx, &case.filter, &case.options);
            let fb = b.find_in_tx(tx, &case.filter, &case.options);
            let ca = a.count_in_tx(tx, &case.filter, &case.options);
            match (&fa, &fb) {
                (Ok(da), Ok(db)) => {
                    assert!(da.len() <= inserted);
                    assert_eq!(ca.as_ref().ok(), Some(&da.len()), "count != find length");
                    let cb = b.count_in_tx(tx, &case.filter, &case.options);
                    assert_eq!(cb.as_ref().ok(), Some(&db.len()), "count != find length");
                    let plan = a
                        .explain_in_tx(tx, &case.filter, &case.options)
                        .expect("explain succeeds where find does");
                    assert_eq!(plan.returned, da.len(), "explain disagrees with find");
                    let comparable = case.options.has_sort()
                        || (case.options.limit.is_none() && case.options.offset == 0);
                    if comparable {
                        let (sa, sb) = if case.options.has_sort() {
                            (ids(da), ids(db))
                        } else {
                            (sorted_ids(da), sorted_ids(db))
                        };
                        assert_eq!(
                            sa, sb,
                            "indexed and plain collections disagree for filter {}",
                            case.filter
                        );
                    }
                }
                (Err(ea), Err(eb)) => {
                    assert_eq!(ea.kind(), eb.kind());
                    assert!(matches!(
                        ea.kind(),
                        NookErrorKind::InvalidArg | NookErrorKind::Schema
                    ));
                    assert_eq!(ca.map_err(|e| e.kind()).err(), Some(ea.kind()));
                }
                _ => panic!(
                    "find succeeded on one collection only: {:?} / {:?}",
                    fa.as_ref().map(Vec::len),
                    fb.as_ref().map(Vec::len)
                ),
            }

            // Reads accept non-object filters as match-all, writes reject them.
            if !case.filter.is_object() {
                let err = a.delete_in_tx(tx, &case.filter).unwrap_err();
                assert_eq!(err.kind(), NookErrorKind::InvalidArg);
                assert_eq!(
                    a.count_in_tx(tx, &case.filter, &QueryOptions::default())?,
                    inserted
                );
                return Ok(());
            }

            // Delete what the filter matches; nothing must match afterwards.
            let all = QueryOptions::default();
            if let Ok(matched) = a.find_in_tx(tx, &case.filter, &all) {
                let removed = a.delete_in_tx(tx, &case.filter)?;
                assert_eq!(removed, matched.len(), "delete count != match count");
                let left = a.find_in_tx(tx, &case.filter, &all)?;
                assert!(left.is_empty(), "documents still match after delete");
                let rest = a.count_in_tx(tx, &Value::Object(Map::new()), &all)?;
                assert_eq!(rest + removed, inserted);
            }
            Ok(())
        });
        if let Err(e) = outcome {
            panic!("unexpected error from the filter harness transaction: {e}");
        }
    }
}

fn ids(docs: &[Value]) -> Vec<String> {
    docs.iter()
        .map(|d| {
            d.get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string()
        })
        .collect()
}

fn sorted_ids(docs: &[Value]) -> Vec<String> {
    let mut v = ids(docs);
    v.sort();
    v
}

// ── 3. `.nbkp` restore parser ───────────────────────────────────────────────

/// The schema hash variant B restores against.
const RESTORE_SCHEMA_HASH: [u8; 32] = [0x11; 32];

/// Owns a scratch in-memory database for [`RestoreHarness::run`]. The
/// database is emptied before each restore attempt that follows a
/// successful one, so every run starts from the same state.
pub struct RestoreHarness {
    db: Database,
    dirty: AtomicBool,
}

impl Default for RestoreHarness {
    fn default() -> Self {
        Self::new()
    }
}

impl RestoreHarness {
    #[must_use]
    pub fn new() -> Self {
        let db = Database::open_in_memory().expect("open db");
        Self {
            db,
            dirty: AtomicBool::new(false),
        }
    }

    /// Restores `data` twice: as written (into an empty database, no
    /// overwrite), and with a correct CRC32 footer appended (overwrite on,
    /// checked against a fixed schema hash) so mutated bodies reach the
    /// write path. Either must return `Ok` or a typed error; a successful
    /// restore must survive a backup/restore round trip unchanged.
    pub fn run(&self, data: &[u8]) {
        self.attempt(
            data,
            RestoreOptions {
                allow_overwrite: false,
                skip_schema_check: false,
                current_schema_hash: None,
                backup_key: None,
            },
        );
        let mut fixed = data.to_vec();
        fixed.extend_from_slice(&crc32fast::hash(data).to_be_bytes());
        self.attempt(
            &fixed,
            RestoreOptions {
                allow_overwrite: true,
                skip_schema_check: false,
                current_schema_hash: Some(RESTORE_SCHEMA_HASH),
                backup_key: None,
            },
        );
    }

    fn reset(&self) {
        if self.dirty.swap(false, Ordering::SeqCst) {
            // A method path is not general enough over the transaction lifetime.
            #[allow(clippy::redundant_closure_for_method_calls)]
            self.db
                .write(|tx| tx.clear_entries())
                .expect("clear scratch database");
        }
    }

    fn attempt(&self, data: &[u8], opts: RestoreOptions) {
        self.reset();
        let mut reader = data;
        match read_backup(&self.db, &mut reader, opts) {
            Ok(stats) => {
                self.dirty.store(true, Ordering::SeqCst);
                assert!(stats.bytes_read <= u64::try_from(data.len()).unwrap_or(u64::MAX));
                let before = self
                    .db
                    .read(crate::storage::ReadTx::list_entries_raw)
                    .expect("list restored entries");
                assert!(u64::try_from(before.len()).unwrap_or(u64::MAX) <= stats.entry_count);

                let mut buf = Vec::new();
                write_backup(&self.db, &mut buf, None).expect("back up restored database");
                let again = read_backup(
                    &self.db,
                    &mut buf.as_slice(),
                    RestoreOptions {
                        allow_overwrite: true,
                        ..RestoreOptions::default()
                    },
                )
                .expect("restore the re-written backup");
                assert_eq!(again.entry_count, u64::try_from(before.len()).unwrap_or(0));
                let after = self
                    .db
                    .read(crate::storage::ReadTx::list_entries_raw)
                    .expect("list entries after round trip");
                assert_eq!(before, after, "backup round trip changed the database");
            }
            Err(e) => {
                assert!(
                    matches!(
                        e.kind(),
                        NookErrorKind::Corruption
                            | NookErrorKind::Schema
                            | NookErrorKind::Conflict
                            // An encrypted backup restored without its key.
                            | NookErrorKind::Encryption
                    ),
                    "unexpected restore error kind: {e}"
                );
            }
        }
    }
}

// ── 4. schema descriptor compiler ───────────────────────────────────────────

const COLLECTION_NAMES: &[&str] = &["users", "posts", "a", "_meta", "", "x\0y"];
const FIELD_NAMES: &[&str] = &["id", "key", "name", "role", "tags", "n", ""];
const FIELD_TYPES: &[&str] = &[
    "id", "string", "number", "boolean", "enum", "date", "array", "bogus",
];
const PATTERNS: &[&str] = &[
    "^a$",
    "[a-z]+",
    "\\d{2,3}",
    "(",
    "(?i)caf\u{e9}",
    "a{1000}{1000}",
    "\\p{Greek}",
    "",
];

fn arb_field_desc(u: &mut Unstructured<'_>, depth: u32) -> ArbResult<Value> {
    let mut m = Map::new();
    if depth == 0 || u.ratio(1, 4)? {
        m.insert("name".into(), Value::String(arb_key(u, FIELD_NAMES)?));
    }
    let ty: &str = u.choose(FIELD_TYPES)?;
    if u.ratio(15, 16)? {
        m.insert("type".into(), Value::String(ty.into()));
    }
    for flag in ["optional", "nullable", "int", "email"] {
        if u.ratio(1, 4)? {
            m.insert(flag.into(), Value::Bool(u.arbitrary()?));
        }
    }
    for bound in ["min", "max"] {
        if u.ratio(1, 4)? {
            m.insert(bound.into(), arb_number(u)?);
        }
    }
    if u.ratio(1, 4)? {
        let re = if u.ratio(3, 4)? {
            (*u.choose(PATTERNS)?).to_string()
        } else {
            arb_str(u)?
        };
        m.insert("regex".into(), Value::String(re));
    }
    if ty == "enum" || u.ratio(1, 8)? {
        let n = u.int_in_range(0usize..=3)?;
        let mut vs = Vec::with_capacity(n);
        for _ in 0..n {
            vs.push(Value::String(arb_str(u)?));
        }
        m.insert("variants".into(), Value::Array(vs));
    }
    if (ty == "array" && u.ratio(7, 8)?) || u.ratio(1, 16)? {
        let items = if depth < 3 {
            arb_field_desc(u, depth + 1)?
        } else {
            arb_value(u, MAX_DEPTH, &[])?
        };
        m.insert("items".into(), items);
    }
    if u.ratio(1, 32)? {
        m.insert(arb_str(u)?, arb_value(u, 2, &[])?);
    }
    Ok(Value::Object(m))
}

fn arb_descriptor(u: &mut Unstructured<'_>) -> ArbResult<Value> {
    let mut root = Map::new();
    for _ in 0..u.int_in_range(0usize..=3)? {
        let name = arb_key(u, COLLECTION_NAMES)?;
        let mut c = Map::new();
        if u.ratio(15, 16)? {
            c.insert("idField".into(), Value::String(arb_key(u, FIELD_NAMES)?));
        }
        let mut fields = Vec::new();
        if u.ratio(3, 4)? {
            let mut id = Map::new();
            id.insert("name".into(), Value::String("id".into()));
            id.insert("type".into(), Value::String("id".into()));
            fields.push(Value::Object(id));
        }
        for _ in 0..u.int_in_range(0usize..=5)? {
            fields.push(arb_field_desc(u, 0)?);
        }
        c.insert("fields".into(), Value::Array(fields));
        if u.ratio(1, 2)? {
            let mut idx = Vec::new();
            for _ in 0..u.int_in_range(0usize..=2)? {
                let mut i = Map::new();
                if u.ratio(2, 3)? {
                    i.insert("field".into(), Value::String(arb_key(u, FIELD_NAMES)?));
                } else {
                    let mut list = Vec::new();
                    for _ in 0..u.int_in_range(0usize..=3)? {
                        list.push(Value::String(arb_key(u, FIELD_NAMES)?));
                    }
                    i.insert("fields".into(), Value::Array(list));
                }
                if u.arbitrary()? {
                    i.insert("unique".into(), Value::Bool(u.arbitrary()?));
                }
                idx.push(Value::Object(i));
            }
            c.insert("indexes".into(), Value::Array(idx));
        }
        root.insert(name, Value::Object(c));
    }
    Ok(Value::Object(root))
}

/// Schema compiler: `data` as descriptor text, and a descriptor generated
/// from `data`. Compilation must return `Ok` or a `Schema` error.
pub fn schema_compile(data: &[u8]) {
    if let Ok(text) = std::str::from_utf8(data) {
        check_compile(text);
    }
    if let Ok(desc) = arb_descriptor(&mut Unstructured::new(data)) {
        check_compile(&desc.to_string());
    }
}

fn check_compile(text: &str) {
    match SchemaIr::compile(text) {
        Ok(ir) => {
            let again = SchemaIr::compile(text).expect("compile is deterministic");
            assert_eq!(ir.schema_hash(), again.schema_hash());
            for (name, c) in ir.collections() {
                assert_ne!(name, "_meta");
                assert!(c.field(&c.id_field).is_some());
                for idx in &c.indexes {
                    assert_ne!(idx.fields.len(), 0, "index lists no fields");
                    for (i, name) in idx.fields.iter().enumerate() {
                        assert!(!idx.fields[..i].contains(name), "repeated index field");
                        let f = c.field(name).expect("index field exists");
                        assert!(!f.optional && !f.nullable);
                        assert!(!matches!(f.ty, crate::schema::ir::FieldType::Array(_)));
                    }
                }
                for f in &c.fields {
                    assert_eq!(f.regex.is_some(), f.compiled_regex.is_some());
                }
                // Validation against any compiled schema must not panic.
                let _ = validate_document(c, &Value::Object(Map::new()));
                let mut doc = Map::new();
                for f in &c.fields {
                    doc.insert(f.name.clone(), Value::String("a".into()));
                }
                let _ = validate_document(c, &Value::Object(doc));
            }
        }
        Err(e) => assert_eq!(e.kind(), NookErrorKind::Schema, "{e}"),
    }
}

// ── 5. document validator ───────────────────────────────────────────────────

/// A fixed schema using every field type and constraint, including arrays
/// of enums, nested arrays and regex-checked array items.
pub const RICH_SCHEMA: &str = r#"{"r":{"idField":"id","fields":[
  {"name":"id","type":"id","regex":"^[a-z0-9-]{1,12}$"},
  {"name":"email","type":"string","email":true,"min":3,"max":40},
  {"name":"age","type":"number","int":true,"min":0,"max":150,"optional":true},
  {"name":"score","type":"number","min":-1.5,"max":1e9,"nullable":true},
  {"name":"role","type":"enum","variants":["admin","user","guest"]},
  {"name":"active","type":"boolean","optional":true},
  {"name":"born","type":"date","optional":true,"nullable":true},
  {"name":"tags","type":"array","optional":true,
   "items":{"type":"enum","variants":["a","b","c"]}},
  {"name":"matrix","type":"array","optional":true,
   "items":{"type":"array","nullable":true,
     "items":{"type":"number","int":true,"min":-10,"max":10}}},
  {"name":"codes","type":"array","optional":true,
   "items":{"type":"string","regex":"^[A-Z]{2}\\d$","nullable":true,"max":3}}
],"indexes":[{"field":"role"}]}}"#;

const RICH_FIELDS: &[&str] = &[
    "id", "email", "age", "score", "role", "active", "born", "tags", "matrix", "codes",
];

fn arb_rich_value(u: &mut Unstructured<'_>, field: &str) -> ArbResult<Value> {
    if u.ratio(1, 6)? {
        return arb_value(u, 1, RICH_FIELDS);
    }
    Ok(match field {
        "id" => Value::String(
            (*u.choose(&["abc", "a-1", "", "UPPER", "x".repeat(13).as_str()])?).to_string(),
        ),
        "email" => Value::String((*u.choose(&["x@y.z", "no-at", "@", "a@b"])?).into()),
        "age" | "score" => {
            if u.ratio(1, 2)? {
                Value::from(u.int_in_range(-2i64..=160)?)
            } else {
                arb_number(u)?
            }
        }
        "role" => Value::String((*u.choose(&["admin", "user", "guest", "Admin"])?).into()),
        "active" => Value::Bool(u.arbitrary()?),
        "born" => Value::String(arb_str(u)?),
        "tags" => arb_array(u, |u| {
            Ok(Value::String((*u.choose(&["a", "b", "c", "d"])?).into()))
        })?,
        "matrix" => arb_array(u, |u| {
            if u.ratio(1, 6)? {
                return Ok(Value::Null);
            }
            arb_array(u, |u| Ok(Value::from(u.int_in_range(-12i64..=12)?)))
        })?,
        "codes" => arb_array(u, |u| {
            Ok(match u.int_in_range(0u8..=3)? {
                0 => Value::Null,
                1 => Value::String("AB1".into()),
                2 => Value::String("ab1".into()),
                _ => Value::String(arb_str(u)?),
            })
        })?,
        _ => arb_value(u, 1, RICH_FIELDS)?,
    })
}

fn arb_array(
    u: &mut Unstructured<'_>,
    mut item: impl FnMut(&mut Unstructured<'_>) -> ArbResult<Value>,
) -> ArbResult<Value> {
    let n = u.int_in_range(0usize..=4)?;
    let mut items = Vec::with_capacity(n);
    for _ in 0..n {
        items.push(item(u)?);
    }
    Ok(Value::Array(items))
}

fn arb_rich_doc(u: &mut Unstructured<'_>) -> ArbResult<Value> {
    if u.ratio(1, 32)? {
        return arb_value(u, 0, RICH_FIELDS);
    }
    let mut map = Map::new();
    for field in RICH_FIELDS {
        match u.int_in_range(0u8..=7)? {
            0 => {}
            1 => {
                map.insert((*field).to_string(), Value::Null);
            }
            _ => {
                map.insert((*field).to_string(), arb_rich_value(u, field)?);
            }
        }
    }
    if u.ratio(1, 32)? {
        map.insert(arb_str(u)?, Value::Null);
    }
    Ok(Value::Object(map))
}

fn rich_schema() -> &'static SchemaIr {
    static SCHEMA: std::sync::OnceLock<SchemaIr> = std::sync::OnceLock::new();
    SCHEMA.get_or_init(|| SchemaIr::compile(RICH_SCHEMA).expect("rich schema compiles"))
}

/// Document validator: `data` as a JSON document, and a document generated
/// from `data`, validated against [`RICH_SCHEMA`].
pub fn validate(data: &[u8]) {
    if let Some(doc) = json_input(data) {
        check_validate(&doc);
    }
    if let Ok(doc) = arb_rich_doc(&mut Unstructured::new(data)) {
        check_validate(&doc);
    }
}

fn check_validate(doc: &Value) {
    let c = rich_schema().collection("r").expect("collection r");
    let first = validate_document(c, doc);
    let second = validate_document(c, doc);
    assert_eq!(
        first.is_ok(),
        second.is_ok(),
        "validation is not deterministic"
    );
    match first {
        Ok(()) => {
            let obj = doc.as_object().expect("a valid document is an object");
            let id = obj["id"].as_str().expect("id is a string");
            assert!(!id.is_empty() && id.len() <= 12);
            if let Some(age) = obj.get("age") {
                let age = age.as_f64().expect("age is a number");
                assert!((0.0..=150.0).contains(&age) && age.fract() == 0.0);
            }
            if let Some(Value::Array(rows)) = obj.get("matrix") {
                for row in rows.iter().filter_map(Value::as_array) {
                    for v in row {
                        let n = v.as_f64().expect("matrix cell is a number");
                        assert!((-10.0..=10.0).contains(&n));
                    }
                }
            }
            let bytes = encode_document(c, doc, &IdentityCodec).expect("encode valid doc");
            let back = decode_document(c, &bytes, &IdentityCodec).expect("decode valid doc");
            assert_eq!(&back, doc, "document codec round trip changed the document");
        }
        Err(e) => assert_eq!(e.kind(), NookErrorKind::Schema, "{e}"),
    }
}
