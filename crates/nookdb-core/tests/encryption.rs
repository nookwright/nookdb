//! Encryption at rest: keys, document and index protection, change log,
//! backups, rekey, and a scan of the raw files for leaked plaintext.

use std::path::Path;

use nookdb_core::collection::{AggregateSpec, Collection};
use nookdb_core::index::sync_indexes;
use nookdb_core::query::QueryOptions;
use nookdb_core::schema::ir::SchemaIr;
use nookdb_core::search::SearchOptions;
use nookdb_core::{
    backup_to_path, restore_from_path, ChangeLogOptions, Database, EncryptionKey, NookErrorKind,
    RestoreOptions, UndoOptions,
};
use redb::{ReadableTable, TableDefinition};
use serde_json::{json, Value};

const ENTRIES: TableDefinition<&[u8], &[u8]> = TableDefinition::new("entries");

/// Strings that must never reach the disk of an encrypted database.
const MARKERS: [&str; 6] = [
    "SECRETIDMARKER",
    "SECRETNAMEMARKER",
    "secretemailmarker",
    "SECRETNOTEMARKER",
    "SECRETROLEMARKER",
    "SECRETFILEMARKER",
];

const SCHEMA: &str = r#"{
  "users": {"idField":"id","fields":[
    {"name":"id","type":"id"},
    {"name":"name","type":"string"},
    {"name":"email","type":"string"},
    {"name":"role","type":"string"},
    {"name":"age","type":"number"},
    {"name":"joined","type":"date","plaintext":true}],
   "indexes":[{"field":"email","unique":true},{"field":"role"},{"field":"age"},
              {"field":"joined"},{"fields":["role","joined"]}]},
  "posts": {"idField":"id","fields":[
    {"name":"id","type":"id"},
    {"name":"authorId","type":"ref","ref":{"collection":"users","onDelete":"cascade"}},
    {"name":"note","type":"string"},
    {"name":"file","type":"attachment","optional":true}],
   "indexes":[]}
}"#;

/// The error of an open that must fail.
fn open_err(r: Result<Database, nookdb_core::NookError>) -> nookdb_core::NookError {
    match r {
        Ok(_) => panic!("the open succeeded"),
        Err(e) => e,
    }
}

fn key(b: u8) -> EncryptionKey {
    EncryptionKey::from_bytes(&[b; 32]).unwrap()
}

fn schema() -> SchemaIr {
    SchemaIr::compile(SCHEMA).unwrap()
}

fn open(path: &Path, k: Option<&EncryptionKey>, s: &SchemaIr) -> Database {
    let db = Database::open_with_key(path, k).unwrap();
    sync_indexes(&db, s).unwrap();
    db
}

fn user(id: &str, name: &str, email: &str, role: &str, age: i64, joined: &str) -> Value {
    json!({"id": id, "name": name, "email": email, "role": role, "age": age, "joined": joined})
}

fn seed(db: &Database, s: &SchemaIr) {
    let users = Collection::new(db, s, "users").unwrap();
    users
        .insert(&user(
            "SECRETIDMARKER-1",
            "SECRETNAMEMARKER Ada",
            "secretemailmarker.ada@x.io",
            "SECRETROLEMARKER",
            36,
            "2024-01-02T00:00:00.000Z",
        ))
        .unwrap();
    users
        .insert(&user(
            "u2",
            "Bob",
            "bob@x.io",
            "admin",
            41,
            "2024-01-01T00:00:00.000Z",
        ))
        .unwrap();
    users
        .insert(&user(
            "u3",
            "Cy",
            "cy@x.io",
            "admin",
            29,
            "2024-01-01T00:00:00.000Z",
        ))
        .unwrap();
    let posts = Collection::new(db, s, "posts").unwrap();
    posts
        .insert(
            &json!({"id": "p1", "authorId": "SECRETIDMARKER-1", "note": "SECRETNOTEMARKER hello"}),
        )
        .unwrap();
}

/// Content of the attachment [`attach_marker_file`] stores: two chunks and
/// a bit, every one of them holding the marker.
fn marker_file() -> Vec<u8> {
    let mut data = b"SECRETFILEMARKER ".repeat(70_000);
    data.extend_from_slice(b"SECRETFILEMARKER end");
    data
}

/// Stores [`marker_file`] as the attachment of post `p1`, named after the
/// marker too.
fn attach_marker_file(db: &Database, s: &SchemaIr) -> nookdb_core::AttachmentMeta {
    let posts = Collection::new(db, s, "posts").unwrap();
    posts
        .put_attachment(
            "p1",
            "file",
            &marker_file(),
            &nookdb_core::AttachmentInput {
                name: "SECRETFILEMARKER.txt".to_string(),
                mime: Some("text/plain".to_string()),
                id: None,
            },
        )
        .unwrap()
}

/// The 32 raw bytes of a lower-case hex SHA-256.
fn digest_bytes(hex: &str) -> Vec<u8> {
    (0..32)
        .map(|i| u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).unwrap())
        .collect()
}

fn ids(docs: &[Value]) -> Vec<String> {
    docs.iter()
        .map(|d| d["id"].as_str().unwrap().to_string())
        .collect()
}

fn opts(json: &str) -> QueryOptions {
    QueryOptions::parse(Some(json)).unwrap()
}

/// Every stored `(key, value)` of the document table, read with redb
/// directly (the database must be closed).
fn raw_entries(path: &Path) -> Vec<(Vec<u8>, Vec<u8>)> {
    let db = redb::Database::open(path).unwrap();
    let txn = db.begin_read().unwrap();
    let t = txn.open_table(ENTRIES).unwrap();
    t.iter()
        .unwrap()
        .map(|r| {
            let (k, v) = r.unwrap();
            (k.value().to_vec(), v.value().to_vec())
        })
        .collect()
}

/// Rewrites the stored value of the document table under `k` (database
/// closed).
fn raw_put(path: &Path, k: &[u8], v: &[u8]) {
    let db = redb::Database::open(path).unwrap();
    let txn = db.begin_write().unwrap();
    {
        let mut t = txn.open_table(ENTRIES).unwrap();
        t.insert(k, v).unwrap();
    }
    txn.commit().unwrap();
}

fn contains(hay: &[u8], needle: &[u8]) -> bool {
    hay.windows(needle.len()).any(|w| w == needle)
}

fn assert_no_markers(bytes: &[u8], what: &str) {
    for m in MARKERS {
        assert!(!contains(bytes, m.as_bytes()), "{what} contains {m:?}");
        // Also the UTF-16 spelling, in case anything ever widens strings.
        let wide: Vec<u8> = m.bytes().flat_map(|b| [b, 0]).collect();
        assert!(!contains(bytes, &wide), "{what} contains UTF-16 {m:?}");
    }
}

// ── keys ─────────────────────────────────────────────────────────────────────

#[test]
fn round_trip_across_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("enc.nookdb");
    let s = schema();
    {
        let db = open(&path, Some(&key(1)), &s);
        assert!(db.is_encrypted());
        seed(&db, &s);
    }
    let db = open(&path, Some(&key(1)), &s);
    let users = Collection::new(&db, &s, "users").unwrap();
    assert_eq!(
        ids(&users.find(&json!({})).unwrap()),
        ["SECRETIDMARKER-1", "u2", "u3"],
        "an unsorted find returns id order, as on an unencrypted database"
    );
    let ada = users
        .find_one(&json!({"id": "SECRETIDMARKER-1"}))
        .unwrap()
        .unwrap();
    assert_eq!(ada["name"], "SECRETNAMEMARKER Ada");
    assert_eq!(users.count(&json!({})).unwrap(), 3);
}

#[test]
fn wrong_missing_and_unexpected_keys_are_refused() {
    let dir = tempfile::tempdir().unwrap();
    let enc = dir.path().join("enc.nookdb");
    let plain = dir.path().join("plain.nookdb");
    let s = schema();
    {
        let db = open(&enc, Some(&key(1)), &s);
        seed(&db, &s);
        let p = open(&plain, None, &s);
        seed(&p, &s);
    }
    let wrong = open_err(Database::open_with_key(&enc, Some(&key(2))));
    assert_eq!(wrong.kind(), NookErrorKind::Encryption);
    assert!(wrong.to_string().contains("wrong encryption key"));
    let missing = open_err(Database::open(&enc));
    assert_eq!(missing.kind(), NookErrorKind::Encryption);
    assert!(missing.to_string().contains("is encrypted"));
    let unexpected = open_err(Database::open_with_key(&plain, Some(&key(1))));
    assert_eq!(unexpected.kind(), NookErrorKind::Encryption);
    assert!(unexpected.to_string().contains("not encrypted"));
    // The plaintext file is untouched by the refused open.
    let p = open(&plain, None, &s);
    assert!(!p.is_encrypted());
    assert_eq!(
        Collection::new(&p, &s, "users")
            .unwrap()
            .count(&json!({}))
            .unwrap(),
        3
    );
}

#[test]
fn an_empty_unencrypted_file_becomes_encrypted() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("fresh.nookdb");
    let s = schema();
    drop(open(&path, None, &s));
    let db = open(&path, Some(&key(9)), &s);
    assert!(db.is_encrypted());
    seed(&db, &s);
    drop(db);
    assert_eq!(
        open_err(Database::open(&path)).kind(),
        NookErrorKind::Encryption
    );
}

#[test]
fn a_key_must_be_32_bytes() {
    for len in [0, 16, 31, 33, 64] {
        let e = EncryptionKey::from_bytes(&vec![1u8; len]).unwrap_err();
        assert_eq!(e.kind(), NookErrorKind::InvalidArg);
    }
    assert!(format!("{:?}", key(0x41)).contains("redacted"));
}

// ── stored values ────────────────────────────────────────────────────────────

#[test]
fn every_write_uses_a_fresh_nonce() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("n.nookdb");
    let s = schema();
    let first;
    {
        let db = open(&path, Some(&key(1)), &s);
        let users = Collection::new(&db, &s, "users").unwrap();
        // Two documents with identical content apart from the id, and one
        // written twice with the same value.
        users
            .insert(&user(
                "a",
                "same",
                "a@x",
                "r",
                1,
                "2024-01-01T00:00:00.000Z",
            ))
            .unwrap();
        users
            .insert(&user(
                "b",
                "same",
                "b@x",
                "r",
                1,
                "2024-01-01T00:00:00.000Z",
            ))
            .unwrap();
        drop(db);
        first = raw_entries(&path);
        let db = open(&path, Some(&key(1)), &s);
        let users = Collection::new(&db, &s, "users").unwrap();
        users
            .update(&json!({"id": "a"}), &json!({"$set": {"name": "other"}}))
            .unwrap();
        users
            .update(&json!({"id": "a"}), &json!({"$set": {"name": "same"}}))
            .unwrap();
    }
    let second = raw_entries(&path);
    let nonces: Vec<&[u8]> = first
        .iter()
        .chain(&second)
        .map(|(_, v)| &v[1..13])
        .collect();
    let mut unique = nonces.clone();
    unique.sort();
    unique.dedup();
    // `b` is unchanged, so its value appears in both snapshots; every other
    // write, including rewriting `a` with its original content, drew a new
    // nonce.
    assert_eq!(unique.len(), nonces.len() - 1);
}

#[test]
fn ids_are_not_stored_in_clear_and_tokens_differ_per_file() {
    let dir = tempfile::tempdir().unwrap();
    let s = schema();
    let mut keys_of = Vec::new();
    for name in ["a.nookdb", "b.nookdb"] {
        let path = dir.path().join(name);
        {
            let db = open(&path, Some(&key(1)), &s);
            seed(&db, &s);
        }
        let raw = raw_entries(&path);
        for (k, _) in &raw {
            assert!(!contains(k, b"SECRETIDMARKER"));
            assert!(!contains(k, b"u2"));
        }
        keys_of.push(raw.into_iter().map(|(k, _)| k).collect::<Vec<_>>());
    }
    // Same key, same ids, different files: unrelated tokens (per-file salt).
    assert!(keys_of[0].iter().all(|k| !keys_of[1].contains(k)));
}

#[test]
fn swapping_values_between_records_is_detected() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("swap.nookdb");
    let s = schema();
    {
        let db = open(&path, Some(&key(1)), &s);
        seed(&db, &s);
    }
    let raw = raw_entries(&path);
    let users: Vec<_> = raw
        .iter()
        .filter(|(k, _)| k.starts_with(b"users\0"))
        .collect();
    let (k0, v0) = users[0].clone();
    let (k1, v1) = users[1].clone();
    raw_put(&path, &k0, &v1);
    raw_put(&path, &k1, &v0);
    let db = Database::open_with_key(&path, Some(&key(1))).unwrap();
    let c = Collection::new(&db, &s, "users").unwrap();
    let e = c.find(&json!({})).unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Corruption);
    assert!(e.to_string().contains("failed authentication"));
    for m in MARKERS {
        assert!(!e.to_string().contains(m), "error leaks plaintext");
    }
}

#[test]
fn moving_a_value_to_another_collection_is_detected() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("move.nookdb");
    {
        let db = Database::open_with_key(&path, Some(&key(1))).unwrap();
        db.write(|tx| {
            tx.put("a", b"same-id", b"from a")?;
            tx.put("b", b"same-id", b"from b")
        })
        .unwrap();
    }
    let raw = raw_entries(&path);
    let (ka, va) = raw
        .iter()
        .find(|(k, _)| k.starts_with(b"a\0"))
        .unwrap()
        .clone();
    let (kb, _) = raw
        .iter()
        .find(|(k, _)| k.starts_with(b"b\0"))
        .unwrap()
        .clone();
    raw_put(&path, &kb, &va);
    let db = Database::open_with_key(&path, Some(&key(1))).unwrap();
    assert_eq!(
        db.read(|tx| tx.get("a", b"same-id")).unwrap().unwrap(),
        b"from a"
    );
    assert_eq!(
        db.read(|tx| tx.get("b", b"same-id")).unwrap_err().kind(),
        NookErrorKind::Corruption
    );
    drop(ka);
}

#[test]
fn tampering_is_detected() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("t.nookdb");
    {
        let db = Database::open_with_key(&path, Some(&key(1))).unwrap();
        db.write(|tx| tx.put("c", b"k", b"{\"v\":1}")).unwrap();
    }
    let (k, mut v) = raw_entries(&path).pop().unwrap();
    for i in [0, 5, v.len() / 2, v.len() - 1] {
        v[i] ^= 0x01;
        raw_put(&path, &k, &v);
        let db = Database::open_with_key(&path, Some(&key(1))).unwrap();
        assert_eq!(
            db.read(|tx| tx.get("c", b"k")).unwrap_err().kind(),
            NookErrorKind::Corruption,
            "flipped byte {i}"
        );
        drop(db);
        v[i] ^= 0x01;
    }
    raw_put(&path, &k, &v[..v.len() - 1]);
    let db = Database::open_with_key(&path, Some(&key(1))).unwrap();
    assert!(db.read(|tx| tx.get("c", b"k")).is_err(), "truncated value");
}

// ── indexes ──────────────────────────────────────────────────────────────────

#[test]
fn equality_indexes_work_through_keyed_hashes() {
    let s = schema();
    let db = Database::open_in_memory_with_key(Some(&key(1))).unwrap();
    sync_indexes(&db, &s).unwrap();
    seed(&db, &s);
    let users = Collection::new(&db, &s, "users").unwrap();
    let none = QueryOptions::default();

    let f = json!({"email": "bob@x.io"});
    assert_eq!(ids(&users.find(&f).unwrap()), ["u2"]);
    let ex = users.explain_with(&f, &none).unwrap();
    assert_eq!(ex.index.as_deref(), Some(&["email".to_string()][..]));
    assert_eq!(ex.kind.as_str(), "eq");
    assert!(!ex.residual);

    let f = json!({"role": {"$in": ["admin", "nobody"]}});
    assert_eq!(ids(&users.find(&f).unwrap()), ["u2", "u3"]);
    assert_eq!(users.explain_with(&f, &none).unwrap().kind.as_str(), "in");
    assert_eq!(users.count(&json!({"role": "admin"})).unwrap(), 2);

    // A unique index on an encrypted field still refuses duplicates.
    let dup = users
        .insert(&user(
            "u9",
            "x",
            "bob@x.io",
            "r",
            1,
            "2024-01-01T00:00:00.000Z",
        ))
        .unwrap_err();
    assert_eq!(dup.kind(), NookErrorKind::Conflict);

    // Numerically equal values still match.
    assert_eq!(ids(&users.find(&json!({"age": 41.0})).unwrap()), ["u2"]);
}

#[test]
fn range_prefix_and_sort_on_encrypted_fields_fall_back_to_reading_documents() {
    let s = schema();
    let db = Database::open_in_memory_with_key(Some(&key(1))).unwrap();
    sync_indexes(&db, &s).unwrap();
    seed(&db, &s);
    let users = Collection::new(&db, &s, "users").unwrap();
    let none = QueryOptions::default();

    let f = json!({"age": {"$gt": 30}});
    assert_eq!(ids(&users.find(&f).unwrap()), ["SECRETIDMARKER-1", "u2"]);
    let ex = users.explain_with(&f, &none).unwrap();
    assert_eq!(ex.kind.as_str(), "scan");
    assert!(ex.residual);

    let f = json!({"email": {"$startsWith": "bob"}});
    assert_eq!(ids(&users.find(&f).unwrap()), ["u2"]);
    assert_eq!(users.explain_with(&f, &none).unwrap().kind.as_str(), "scan");

    let o = opts(r#"{"sort":[["age","desc"]],"limit":2}"#);
    assert_eq!(
        ids(&users.find_with(&json!({}), &o).unwrap()),
        ["u2", "SECRETIDMARKER-1"]
    );
    assert!(!users.explain_with(&json!({}), &o).unwrap().sorted_by_index);

    // An equality prefix over a hashed field still narrows a composite
    // index; the range on the hashed `age` is checked per document.
    let f = json!({"role": "admin", "age": {"$lt": 40}});
    assert_eq!(ids(&users.find(&f).unwrap()), ["u3"]);
}

#[test]
fn plaintext_fields_keep_range_and_sorted_index_reads_with_ties_by_id() {
    let s = schema();
    let db = Database::open_in_memory_with_key(Some(&key(1))).unwrap();
    sync_indexes(&db, &s).unwrap();
    seed(&db, &s);
    let users = Collection::new(&db, &s, "users").unwrap();
    let none = QueryOptions::default();

    let f = json!({"joined": {"$gte": "2024-01-02"}});
    assert_eq!(ids(&users.find(&f).unwrap()), ["SECRETIDMARKER-1"]);
    assert_eq!(
        users.explain_with(&f, &none).unwrap().kind.as_str(),
        "range"
    );

    // `u2` and `u3` share `joined`: ties break by id in both directions,
    // even though the index orders them by token.
    for (dir, want) in [
        ("asc", ["u2", "u3", "SECRETIDMARKER-1"]),
        ("desc", ["SECRETIDMARKER-1", "u2", "u3"]),
    ] {
        let o = opts(&format!(r#"{{"sort":[["joined","{dir}"]],"limit":3}}"#));
        assert!(users.explain_with(&json!({}), &o).unwrap().sorted_by_index);
        assert_eq!(
            ids(&users.find_with(&json!({}), &o).unwrap()),
            want,
            "{dir}"
        );
    }

    // Composite [role (hashed), joined (plaintext)]: equality on role,
    // sorted by joined, through the index.
    let o = opts(r#"{"sort":[["joined","asc"]],"limit":5}"#);
    let f = json!({"role": "admin"});
    let ex = users.explain_with(&f, &o).unwrap();
    assert!(ex.sorted_by_index);
    assert_eq!(ex.index.as_deref().map(<[String]>::len), Some(2));
    assert_eq!(ids(&users.find_with(&f, &o).unwrap()), ["u2", "u3"]);
}

#[test]
fn aggregates_on_encrypted_fields_read_documents() {
    let s = schema();
    let db = Database::open_in_memory_with_key(Some(&key(1))).unwrap();
    sync_indexes(&db, &s).unwrap();
    seed(&db, &s);
    let users = Collection::new(&db, &s, "users").unwrap();
    let spec = AggregateSpec::parse(json!({}), Some(r#"{"groupBy":"role","count":true}"#)).unwrap();
    let rows = users.aggregate(&spec).unwrap();
    assert_eq!(
        rows,
        vec![
            json!({"role": "SECRETROLEMARKER", "count": 1}),
            json!({"role": "admin", "count": 2})
        ]
    );
    assert!(!users.explain_aggregate(&spec).unwrap().index_only);
    let spec =
        AggregateSpec::parse(json!({}), Some(r#"{"groupBy":"joined","count":true}"#)).unwrap();
    assert!(users.explain_aggregate(&spec).unwrap().index_only);
}

#[test]
fn relations_work_through_hashed_reference_indexes() {
    let s = schema();
    let db = Database::open_in_memory_with_key(Some(&key(1))).unwrap();
    sync_indexes(&db, &s).unwrap();
    seed(&db, &s);
    let posts = Collection::new(&db, &s, "posts").unwrap();
    let missing = posts
        .insert(&json!({"id": "p2", "authorId": "ghost", "note": "x"}))
        .unwrap_err();
    assert_eq!(missing.kind(), NookErrorKind::Reference);
    let users = Collection::new(&db, &s, "users").unwrap();
    users.delete(&json!({"id": "SECRETIDMARKER-1"})).unwrap();
    assert_eq!(
        posts.count(&json!({})).unwrap(),
        0,
        "cascade found the post"
    );
}

#[test]
fn toggling_plaintext_rebuilds_the_index() {
    let s = schema();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("toggle.nookdb");
    {
        let db = open(&path, Some(&key(1)), &s);
        seed(&db, &s);
    }
    let changed = SchemaIr::compile(&SCHEMA.replace(
        r#"{"name":"age","type":"number"}"#,
        r#"{"name":"age","type":"number","plaintext":true}"#,
    ))
    .unwrap();
    let db = Database::open_with_key(&path, Some(&key(1))).unwrap();
    let report = sync_indexes(&db, &changed).unwrap();
    assert!(report
        .built
        .contains(&("users".to_string(), "age".to_string())));
    let users = Collection::new(&db, &changed, "users").unwrap();
    let f = json!({"age": {"$gt": 30}});
    assert_eq!(
        users
            .explain_with(&f, &QueryOptions::default())
            .unwrap()
            .kind
            .as_str(),
        "range"
    );
    assert_eq!(ids(&users.find(&f).unwrap()), ["SECRETIDMARKER-1", "u2"]);
    assert!(sync_indexes(&db, &changed).unwrap().is_noop());
}

// ── full-text search ─────────────────────────────────────────────────────────

#[test]
fn searchable_encrypted_fields_are_refused_and_plaintext_ones_work() {
    let refused = SchemaIr::compile(
        r#"{"notes":{"idField":"id","fields":[{"name":"id","type":"id"},
          {"name":"body","type":"string","searchable":true}]}}"#,
    )
    .unwrap();
    let db = Database::open_in_memory_with_key(Some(&key(1))).unwrap();
    let e = sync_indexes(&db, &refused).unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Schema);
    assert!(e.to_string().contains("\"body\""));
    assert!(e.to_string().contains(".plaintext()"));
    // The same schema is fine without encryption.
    sync_indexes(&Database::open_in_memory().unwrap(), &refused).unwrap();

    let ok = SchemaIr::compile(
        r#"{"notes":{"idField":"id","fields":[{"name":"id","type":"id"},
          {"name":"title","type":"string","searchable":true,"plaintext":true},
          {"name":"body","type":"string"}]}}"#,
    )
    .unwrap();
    sync_indexes(&db, &ok).unwrap();
    let notes = Collection::new(&db, &ok, "notes").unwrap();
    for id in ["n3", "n1", "n2"] {
        notes
            .insert(&json!({"id": id, "title": "nook database", "body": "private"}))
            .unwrap();
    }
    notes
        .insert(&json!({"id": "n4", "title": "other", "body": "x"}))
        .unwrap();
    let hits = notes
        .search("nook", &SearchOptions::parse(None).unwrap())
        .unwrap();
    // Equal scores: ties break by id, not by token.
    assert_eq!(
        hits.iter()
            .map(|h| h.doc["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["n1", "n2", "n3"]
    );
    assert_eq!(
        notes
            .search("nook*", &SearchOptions::parse(None).unwrap())
            .unwrap()
            .len(),
        3
    );
    notes.delete(&json!({"id": "n1"})).unwrap();
    assert_eq!(
        notes
            .search("nook", &SearchOptions::parse(None).unwrap())
            .unwrap()
            .len(),
        2
    );
}

// ── change log, undo, transactions ───────────────────────────────────────────

#[test]
fn change_log_entries_are_encrypted_and_readable_with_the_key() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("log.nookdb");
    let s = schema();
    {
        let db = open(&path, Some(&key(1)), &s);
        db.enable_change_log(ChangeLogOptions::default()).unwrap();
        seed(&db, &s);
        Collection::new(&db, &s, "users")
            .unwrap()
            .update(
                &json!({"id": "u2"}),
                &json!({"$set": {"name": "SECRETNAMEMARKER Bob"}}),
            )
            .unwrap();
    }
    let bytes = std::fs::read(&path).unwrap();
    assert_no_markers(&bytes, "database file with a change log");
    let db = open(&path, Some(&key(1)), &s);
    let page = db.change_log_read(0, 100, None).unwrap();
    assert_eq!(page.entries.len(), 5);
    let last = page.entries.last().unwrap();
    assert_eq!(last.id, b"u2");
    let after: Value = serde_json::from_slice(last.after.as_deref().unwrap()).unwrap();
    assert_eq!(after["name"], "SECRETNAMEMARKER Bob");
    let first = &page.entries[0];
    assert_eq!(first.id, b"SECRETIDMARKER-1");
}

#[test]
fn a_forged_unencrypted_change_log_entry_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("forged-log.nookdb");
    let s = schema();
    {
        let db = open(&path, Some(&key(1)), &s);
        db.enable_change_log(ChangeLogOptions::default()).unwrap();
        seed(&db, &s);
    }
    // Someone with write access to the file but not the key appends an
    // entry in the unencrypted layout: version 1, at_ms, tx, insert, then
    // collection, id, no before, an after document.
    let mut forged = vec![1u8];
    forged.extend_from_slice(&1u64.to_be_bytes());
    forged.extend_from_slice(&1u64.to_be_bytes());
    forged.push(0);
    for part in [&b"users"[..], &b"forged"[..]] {
        forged.extend_from_slice(&u32::try_from(part.len()).unwrap().to_be_bytes());
        forged.extend_from_slice(part);
    }
    forged.push(0);
    forged.push(1);
    let after = br#"{"id":"forged","name":"forged"}"#;
    forged.extend_from_slice(&u32::try_from(after.len()).unwrap().to_be_bytes());
    forged.extend_from_slice(after);
    {
        const LOG: TableDefinition<u64, &[u8]> = TableDefinition::new("change_log");
        let raw = redb::Database::open(&path).unwrap();
        let txn = raw.begin_write().unwrap();
        {
            let mut t = txn.open_table(LOG).unwrap();
            t.insert(1_000_000u64, forged.as_slice()).unwrap();
        }
        txn.commit().unwrap();
    }
    let db = open(&path, Some(&key(1)), &s);
    let e = db.change_log_read(0, 100, None).unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Corruption);
}

#[test]
fn undo_and_redo_work_on_an_encrypted_database() {
    let s = schema();
    let db = Database::open_in_memory_with_key(Some(&key(1))).unwrap();
    sync_indexes(&db, &s).unwrap();
    db.enable_undo(UndoOptions::default());
    seed(&db, &s);
    let users = Collection::new(&db, &s, "users").unwrap();
    users
        .update(&json!({"id": "u2"}), &json!({"$set": {"role": "guest"}}))
        .unwrap();
    db.undo(&s).unwrap();
    assert_eq!(
        ids(&users.find(&json!({"role": "admin"})).unwrap()),
        ["u2", "u3"]
    );
    db.redo(&s).unwrap();
    assert_eq!(ids(&users.find(&json!({"role": "guest"})).unwrap()), ["u2"]);
}

#[test]
fn buffered_transactions_work_on_an_encrypted_database() {
    let s = schema();
    let db = Database::open_in_memory_with_key(Some(&key(1))).unwrap();
    sync_indexes(&db, &s).unwrap();
    seed(&db, &s);
    let users = Collection::new(&db, &s, "users").unwrap();
    let mut o = db.begin_overlay().unwrap();
    o.apply(|tx| {
        users.insert_in_tx(
            tx,
            &user(
                "u4",
                "Di",
                "di@x.io",
                "admin",
                50,
                "2024-02-01T00:00:00.000Z",
            ),
        )
    })
    .unwrap();
    let seen = o
        .apply(|tx| users.find_in_tx(tx, &json!({"role": "admin"}), &QueryOptions::default()))
        .unwrap();
    assert_eq!(ids(&seen), ["u2", "u3", "u4"]);
    db.commit_overlay(Some(o), |_| unreachable!("still current"))
        .unwrap();
    assert_eq!(users.count(&json!({"email": "di@x.io"})).unwrap(), 1);
}

// ── backup and restore ───────────────────────────────────────────────────────

#[test]
fn backups_stay_encrypted_and_restore_with_the_key() {
    let dir = tempfile::tempdir().unwrap();
    let s = schema();
    let src = open(&dir.path().join("src.nookdb"), Some(&key(1)), &s);
    seed(&src, &s);
    let bk = dir.path().join("b.nbkp");
    backup_to_path(&src, &bk, Some(s.schema_hash())).unwrap();
    let bytes = std::fs::read(&bk).unwrap();
    assert_no_markers(&bytes, "backup file");
    assert_eq!(&bytes[8..10], &[0, 2], "encrypted backups are format 2");

    // Same key, new file (new salt): entries are re-encrypted.
    let same = open(&dir.path().join("same.nookdb"), Some(&key(1)), &s);
    restore_from_path(&same, &bk, RestoreOptions::default()).unwrap();
    sync_indexes(&same, &s).unwrap();
    let users = Collection::new(&same, &s, "users").unwrap();
    assert_eq!(
        ids(&users.find(&json!({"role": "admin"})).unwrap()),
        ["u2", "u3"]
    );

    // Another key: refused without the backup's key, accepted with it.
    let other = open(&dir.path().join("other.nookdb"), Some(&key(2)), &s);
    let e = restore_from_path(&other, &bk, RestoreOptions::default()).unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Encryption);
    assert_eq!(other.read(|tx| tx.count_collection("users")).unwrap(), 0);
    restore_from_path(
        &other,
        &bk,
        RestoreOptions {
            backup_key: Some(key(1)),
            ..RestoreOptions::default()
        },
    )
    .unwrap();
    sync_indexes(&other, &s).unwrap();
    assert_eq!(
        Collection::new(&other, &s, "users")
            .unwrap()
            .count(&json!({"email": "cy@x.io"}))
            .unwrap(),
        1
    );

    // An unencrypted target needs the key, and then holds plaintext.
    let plain = open(&dir.path().join("plain.nookdb"), None, &s);
    let e = restore_from_path(&plain, &bk, RestoreOptions::default()).unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Encryption);
    let e = restore_from_path(
        &plain,
        &bk,
        RestoreOptions {
            backup_key: Some(key(3)),
            ..RestoreOptions::default()
        },
    )
    .unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Encryption);
    restore_from_path(
        &plain,
        &bk,
        RestoreOptions {
            backup_key: Some(key(1)),
            ..RestoreOptions::default()
        },
    )
    .unwrap();
    sync_indexes(&plain, &s).unwrap();
    assert_eq!(
        Collection::new(&plain, &s, "users")
            .unwrap()
            .count(&json!({}))
            .unwrap(),
        3
    );
}

#[test]
fn an_unencrypted_backup_restored_into_an_encrypted_database_is_encrypted() {
    let dir = tempfile::tempdir().unwrap();
    let s = schema();
    let plain = open(&dir.path().join("plain.nookdb"), None, &s);
    seed(&plain, &s);
    let bk = dir.path().join("p.nbkp");
    backup_to_path(&plain, &bk, None).unwrap();
    assert_eq!(
        &std::fs::read(&bk).unwrap()[8..10],
        &[0, 1],
        "plaintext backups stay format 1"
    );
    let path = dir.path().join("enc.nookdb");
    {
        let enc = open(&path, Some(&key(5)), &s);
        restore_from_path(&enc, &bk, RestoreOptions::default()).unwrap();
        sync_indexes(&enc, &s).unwrap();
        let users = Collection::new(&enc, &s, "users").unwrap();
        assert_eq!(
            ids(&users.find(&json!({"email": "bob@x.io"})).unwrap()),
            ["u2"]
        );
    }
    assert_no_markers(&std::fs::read(&path).unwrap(), "converted database");
}

// ── rekey ────────────────────────────────────────────────────────────────────

#[test]
fn rekey_rotates_the_key_and_keeps_everything_working() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("rk.nookdb");
    let s = schema();
    {
        let db = open(&path, Some(&key(1)), &s);
        db.enable_change_log(ChangeLogOptions::default()).unwrap();
        seed(&db, &s);
        let before = raw_entries_live(&db);
        db.rekey(Some(&key(2)), Some(&s)).unwrap();
        let after = raw_entries_live(&db);
        assert!(before.iter().all(|k| !after.contains(k)), "tokens changed");
        // The open handle keeps working with the new key.
        let users = Collection::new(&db, &s, "users").unwrap();
        assert_eq!(
            ids(&users.find(&json!({"role": "admin"})).unwrap()),
            ["u2", "u3"]
        );
        users
            .insert(&user(
                "u5",
                "Ed",
                "ed@x.io",
                "admin",
                20,
                "2024-03-01T00:00:00.000Z",
            ))
            .unwrap();
    }
    assert_eq!(
        open_err(Database::open_with_key(&path, Some(&key(1)))).kind(),
        NookErrorKind::Encryption
    );
    let db = open(&path, Some(&key(2)), &s);
    assert!(
        sync_indexes(&db, &s).unwrap().is_noop(),
        "indexes were rebuilt by the rekey"
    );
    let users = Collection::new(&db, &s, "users").unwrap();
    assert_eq!(
        ids(&users.find(&json!({"role": "admin"})).unwrap()),
        ["u2", "u3", "u5"]
    );
    assert_eq!(db.change_log_read(0, 100, None).unwrap().entries.len(), 5);
    drop(db);
    assert_no_markers(&std::fs::read(&path).unwrap(), "rekeyed database");
}

fn raw_entries_live(db: &Database) -> Vec<Vec<u8>> {
    db.read(nookdb_core::ReadTx::list_entries_raw)
        .unwrap()
        .into_iter()
        .map(|(k, _)| k)
        .collect()
}

#[test]
fn rekey_to_none_decrypts_and_encrypting_in_place_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("dec.nookdb");
    let s = schema();
    {
        let db = open(&path, Some(&key(1)), &s);
        db.enable_change_log(ChangeLogOptions::default()).unwrap();
        seed(&db, &s);
        db.rekey(None, Some(&s)).unwrap();
        assert!(!db.is_encrypted());
        let e = db.rekey(Some(&key(2)), Some(&s)).unwrap_err();
        assert_eq!(e.kind(), NookErrorKind::Encryption);
        assert!(e.to_string().contains("restore"));
        db.rekey(None, Some(&s)).unwrap();
    }
    let db = open(&path, None, &s);
    let users = Collection::new(&db, &s, "users").unwrap();
    assert_eq!(
        ids(&users.find(&json!({"age": {"$gt": 30}})).unwrap()),
        ["SECRETIDMARKER-1", "u2"]
    );
    assert_eq!(db.change_log_read(0, 100, None).unwrap().entries.len(), 4);
}

#[test]
fn rekey_without_a_schema_leaves_indexes_to_the_next_sync() {
    let s = schema();
    let db = Database::open_in_memory_with_key(Some(&key(1))).unwrap();
    sync_indexes(&db, &s).unwrap();
    seed(&db, &s);
    db.rekey(Some(&key(2)), None).unwrap();
    assert!(!sync_indexes(&db, &s).unwrap().is_noop());
    let users = Collection::new(&db, &s, "users").unwrap();
    assert_eq!(
        ids(&users.find(&json!({"email": "cy@x.io"})).unwrap()),
        ["u3"]
    );
}

// ── nothing in clear on disk ─────────────────────────────────────────────────

#[test]
fn no_plaintext_marker_reaches_the_disk() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("scan.nookdb");
    let s = schema();
    let sha;
    {
        let db = open(&path, Some(&key(7)), &s);
        db.enable_change_log(ChangeLogOptions::default()).unwrap();
        seed(&db, &s);
        let users = Collection::new(&db, &s, "users").unwrap();
        users
            .update(
                &json!({"id": "u3"}),
                &json!({"$set": {"name": "SECRETNAMEMARKER Cy"}}),
            )
            .unwrap();
        users.delete(&json!({"id": "u3"})).unwrap();
        let meta = attach_marker_file(&db, &s);
        sha = meta.sha256;
        backup_to_path(&db, &dir.path().join("scan.nbkp"), None).unwrap();
    }
    let bk = std::fs::read(dir.path().join("scan.nbkp")).unwrap();
    assert_eq!(
        bk[8..10],
        [0, 2],
        "an encrypted backup with attachments is format 2"
    );
    for entry in std::fs::read_dir(dir.path()).unwrap() {
        let p = entry.unwrap().path();
        let bytes = std::fs::read(&p).unwrap();
        assert_no_markers(&bytes, &p.display().to_string());
        // Nor the content's digest, which would tell that a known file is
        // stored: neither its raw bytes nor its hex spelling.
        assert!(!contains(&bytes, &digest_bytes(&sha)), "{}", p.display());
        assert!(!contains(&bytes, sha.as_bytes()), "{}", p.display());
    }
    // Control: the same data unencrypted does contain the markers and the
    // digest, so the scan above is meaningful.
    let plain = dir.path().join("control.nookdb");
    {
        let db = open(&plain, None, &s);
        seed(&db, &s);
        attach_marker_file(&db, &s);
    }
    let bytes = std::fs::read(&plain).unwrap();
    assert!(MARKERS.iter().all(|m| contains(&bytes, m.as_bytes())));
    assert!(contains(&bytes, &digest_bytes(&sha)));
}
