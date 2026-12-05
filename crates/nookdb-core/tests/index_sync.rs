//! An index declared on a collection that already holds documents must
//! cover those documents, and an index that is no longer declared must not
//! leave entries behind. `sync_indexes` is what brings the index table in
//! line with the schema a database is opened with.

use nookdb_core::collection::Collection;
use nookdb_core::index::engine::lookup_eq;
use nookdb_core::index::sync_indexes;
use nookdb_core::schema::ir::SchemaIr;
use nookdb_core::{backup_to_path, restore_from_path, Database, NookErrorKind, RestoreOptions};
use serde_json::{json, Value};

/// Schema for collection `t` with fields `id`, `name`, `n`, and the given
/// `indexes` JSON array.
fn schema(indexes: &str) -> SchemaIr {
    SchemaIr::compile(&format!(
        r#"{{"t":{{"idField":"id","fields":[
            {{"name":"id","type":"id"}},
            {{"name":"name","type":"string"}},
            {{"name":"n","type":"number","optional":true}}],
            "indexes":{indexes}}}}}"#
    ))
    .unwrap()
}

fn plain() -> SchemaIr {
    schema("[]")
}
fn indexed() -> SchemaIr {
    schema(r#"[{"field":"name","unique":false}]"#)
}
fn unique() -> SchemaIr {
    schema(r#"[{"field":"name","unique":true}]"#)
}

fn fresh() -> (tempfile::TempDir, Database) {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(dir.path().join("t.db")).unwrap();
    (dir, db)
}

/// Inserts `one`, `two`, `two` through the typed API under `s`.
fn seed(db: &Database, s: &SchemaIr) {
    let c = Collection::new(db, s, "t").unwrap();
    c.insert(&json!({"id":"a","name":"one","n":1})).unwrap();
    c.insert(&json!({"id":"b","name":"two"})).unwrap();
    c.insert(&json!({"id":"c","name":"two"})).unwrap();
}

fn ids(docs: &[Value]) -> Vec<String> {
    let mut v: Vec<String> = docs
        .iter()
        .map(|d| d["id"].as_str().unwrap().to_string())
        .collect();
    v.sort();
    v
}

fn pair(c: &str, f: &str) -> (String, String) {
    (c.to_string(), f.to_string())
}

#[test]
fn index_added_later_covers_existing_documents() {
    let (_d, db) = fresh();
    let before = plain();
    sync_indexes(&db, &before).unwrap();
    seed(&db, &before);

    let after = indexed();
    let report = sync_indexes(&db, &after).unwrap();
    assert_eq!(report.built, vec![pair("t", "name")]);

    let c = Collection::new(&db, &after, "t").unwrap();
    assert_eq!(ids(&c.find(&json!({"name":"one"})).unwrap()), vec!["a"]);
    assert_eq!(
        ids(&c.find(&json!({"name":"two"})).unwrap()),
        vec!["b", "c"]
    );
    assert_eq!(c.count(&json!({"name":"two"})).unwrap(), 2);
    assert_eq!(
        c.find_one(&json!({"name":"one"})).unwrap().unwrap()["id"],
        "a"
    );
}

#[test]
fn second_sync_with_the_same_schema_changes_nothing() {
    let (_d, db) = fresh();
    seed(&db, &plain());
    let s = indexed();
    assert!(!sync_indexes(&db, &s).unwrap().is_noop());
    assert!(sync_indexes(&db, &s).unwrap().is_noop());
}

#[test]
fn unique_index_added_later_sees_existing_values() {
    let (_d, db) = fresh();
    let before = plain();
    sync_indexes(&db, &before).unwrap();
    let c = Collection::new(&db, &before, "t").unwrap();
    c.insert(&json!({"id":"a","name":"one"})).unwrap();
    c.insert(&json!({"id":"b","name":"two"})).unwrap();

    let after = unique();
    sync_indexes(&db, &after).unwrap();
    let c = Collection::new(&db, &after, "t").unwrap();
    let err = c.insert(&json!({"id":"z","name":"two"})).unwrap_err();
    assert_eq!(err.kind(), NookErrorKind::Conflict, "got: {err}");
    c.insert(&json!({"id":"y","name":"three"})).unwrap();
}

#[test]
fn unique_index_over_existing_duplicates_fails_and_changes_nothing() {
    let (_d, db) = fresh();
    let before = plain();
    sync_indexes(&db, &before).unwrap();
    seed(&db, &before); // "two" appears twice

    let err = sync_indexes(&db, &unique()).unwrap_err();
    assert_eq!(err.kind(), NookErrorKind::Conflict, "got: {err}");
    let msg = err.to_string();
    assert!(
        msg.contains("t.name") && msg.contains("\"two\""),
        "the error should name the index and the duplicated value, got: {msg}"
    );

    // Nothing was recorded, so the file still opens with the old schema
    // and the failed index is not half-built.
    assert!(sync_indexes(&db, &before).unwrap().is_noop());
    let none = db
        .read(|tx| lookup_eq(tx, "t", "name", &json!("one")))
        .unwrap();
    assert!(none.is_empty(), "no entries may survive a failed build");
}

#[test]
fn turning_an_index_unique_checks_existing_values() {
    let (_d, db) = fresh();
    let s = indexed();
    sync_indexes(&db, &s).unwrap();
    seed(&db, &s);
    let err = sync_indexes(&db, &unique()).unwrap_err();
    assert_eq!(err.kind(), NookErrorKind::Conflict, "got: {err}");
    // The plain index is still intact.
    assert!(sync_indexes(&db, &s).unwrap().is_noop());
    let c = Collection::new(&db, &s, "t").unwrap();
    assert_eq!(c.count(&json!({"name":"two"})).unwrap(), 2);
}

#[test]
fn removed_index_leaves_no_entries_behind() {
    let (_d, db) = fresh();
    let s = indexed();
    sync_indexes(&db, &s).unwrap();
    seed(&db, &s);

    let report = sync_indexes(&db, &plain()).unwrap();
    assert_eq!(report.dropped, vec![pair("t", "name")]);
    let left = db
        .read(|tx| lookup_eq(tx, "t", "name", &json!("two")))
        .unwrap();
    assert!(
        left.is_empty(),
        "entries of a dropped index must be removed"
    );
}

#[test]
fn index_removed_then_added_again_is_rebuilt() {
    let (_d, db) = fresh();
    let s = indexed();
    sync_indexes(&db, &s).unwrap();
    seed(&db, &s);

    // Without the index, rename "a" and add a document. Neither write
    // maintains the (now undeclared) index.
    let p = plain();
    sync_indexes(&db, &p).unwrap();
    let c = Collection::new(&db, &p, "t").unwrap();
    c.delete(&json!({"id":"a"})).unwrap();
    c.insert(&json!({"id":"a","name":"renamed"})).unwrap();
    c.insert(&json!({"id":"d","name":"two"})).unwrap();

    sync_indexes(&db, &s).unwrap();
    let c = Collection::new(&db, &s, "t").unwrap();
    assert_eq!(ids(&c.find(&json!({"name":"renamed"})).unwrap()), vec!["a"]);
    assert_eq!(c.count(&json!({"name":"one"})).unwrap(), 0);
    assert_eq!(
        ids(&c.find(&json!({"name":"two"})).unwrap()),
        vec!["b", "c", "d"]
    );
}

/// A file written before index bookkeeping existed: some documents were
/// written while the index was declared, some before. Opening it must
/// rebuild the index so it covers all of them.
#[test]
fn file_without_bookkeeping_is_rebuilt() {
    let (_d, db) = fresh();
    let p = plain();
    let c = Collection::new(&db, &p, "t").unwrap();
    c.insert(&json!({"id":"a","name":"one"})).unwrap();
    let s = indexed();
    let c = Collection::new(&db, &s, "t").unwrap();
    c.insert(&json!({"id":"b","name":"one"})).unwrap();

    let report = sync_indexes(&db, &s).unwrap();
    assert_eq!(report.built, vec![pair("t", "name")]);
    assert_eq!(
        ids(&c.find(&json!({"name":"one"})).unwrap()),
        vec!["a", "b"]
    );
}

/// Documents written before a required field existed have no value for it.
/// They are indexed under `null`, the same way an insert would index them.
#[test]
fn documents_missing_the_field_are_indexed_as_null() {
    let (_d, db) = fresh();
    let old = SchemaIr::compile(
        r#"{"t":{"idField":"id","fields":[{"name":"id","type":"id"}],"indexes":[]}}"#,
    )
    .unwrap();
    sync_indexes(&db, &old).unwrap();
    let c = Collection::new(&db, &old, "t").unwrap();
    c.insert(&json!({"id":"a"})).unwrap();

    let s = indexed();
    sync_indexes(&db, &s).unwrap();
    let hits = db
        .read(|tx| lookup_eq(tx, "t", "name", &Value::Null))
        .unwrap();
    assert_eq!(hits, vec![b"a".to_vec()]);
}

#[test]
fn restore_drops_bookkeeping_so_the_next_sync_rebuilds() {
    let dir = tempfile::tempdir().unwrap();
    let s = indexed();

    let src = Database::open(dir.path().join("src.db")).unwrap();
    sync_indexes(&src, &s).unwrap();
    seed(&src, &s);
    let snap = dir.path().join("snap.nbkp");
    backup_to_path(&src, &snap, None).unwrap();

    // The target already went through a sync, so it records the index as
    // built while holding no documents.
    let dst = Database::open(dir.path().join("dst.db")).unwrap();
    sync_indexes(&dst, &s).unwrap();
    restore_from_path(&dst, &snap, RestoreOptions::default()).unwrap();

    let report = sync_indexes(&dst, &s).unwrap();
    assert_eq!(report.built, vec![pair("t", "name")]);
    let c = Collection::new(&dst, &s, "t").unwrap();
    assert_eq!(
        ids(&c.find(&json!({"name":"two"})).unwrap()),
        vec!["b", "c"]
    );
}

#[test]
fn collections_absent_from_the_schema_lose_their_indexes() {
    let (_d, db) = fresh();
    let s = indexed();
    sync_indexes(&db, &s).unwrap();
    seed(&db, &s);

    let other = SchemaIr::compile(
        r#"{"u":{"idField":"id","fields":[{"name":"id","type":"id"}],"indexes":[]}}"#,
    )
    .unwrap();
    let report = sync_indexes(&db, &other).unwrap();
    assert_eq!(report.dropped, vec![pair("t", "name")]);

    // Opening with the full schema again rebuilds it.
    sync_indexes(&db, &s).unwrap();
    let c = Collection::new(&db, &s, "t").unwrap();
    assert_eq!(c.count(&json!({"name":"two"})).unwrap(), 2);
}
