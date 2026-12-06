//! Validation and conflict errors say what was wrong and what is allowed.
use nookdb_core::collection::Collection;
use nookdb_core::index::sync_indexes;
use nookdb_core::schema::ir::SchemaIr;
use nookdb_core::Database;
use serde_json::{json, Value};

fn setup() -> (Database, SchemaIr) {
    let db = Database::open_in_memory().unwrap();
    let ir = SchemaIr::compile(
        r#"{"u":{"idField":"id","fields":[
          {"name":"id","type":"id"},
          {"name":"email","type":"string"},
          {"name":"name","type":"string","min":2,"max":5,"optional":true},
          {"name":"code","type":"string","min":3,"optional":true},
          {"name":"age","type":"number","min":0,"max":150,"optional":true},
          {"name":"score","type":"number","max":10,"optional":true},
          {"name":"role","type":"enum","variants":["admin","user"]}],
          "indexes":[{"field":"email","unique":true}]}}"#,
    )
    .unwrap();
    sync_indexes(&db, &ir).unwrap();
    (db, ir)
}

fn insert_err(db: &Database, ir: &SchemaIr, doc: &Value) -> String {
    Collection::new(db, ir, "u")
        .unwrap()
        .insert(doc)
        .unwrap_err()
        .to_string()
}

#[test]
fn an_enum_error_lists_the_variants_and_the_value() {
    let (db, ir) = setup();
    let msg = insert_err(&db, &ir, &json!({"id":"a","email":"a@x","role":"owner"}));
    assert!(msg.contains("not a valid variant"), "{msg}");
    assert!(msg.contains(r#"must be one of "admin", "user""#), "{msg}");
    assert!(msg.contains(r#"got "owner""#), "{msg}");
}

#[test]
fn a_range_error_names_the_bounds_and_the_value() {
    let (db, ir) = setup();
    let msg = insert_err(
        &db,
        &ir,
        &json!({"id":"a","email":"a@x","role":"user","age":-1}),
    );
    assert!(msg.contains("out of range"), "{msg}");
    assert!(msg.contains("must be between 0 and 150 (got -1)"), "{msg}");
    let msg = insert_err(
        &db,
        &ir,
        &json!({"id":"a","email":"a@x","role":"user","score":11.5}),
    );
    assert!(msg.contains("must be at most 10 (got 11.5)"), "{msg}");
}

#[test]
fn a_length_error_names_the_bounds_and_the_length() {
    let (db, ir) = setup();
    let msg = insert_err(
        &db,
        &ir,
        &json!({"id":"a","email":"a@x","role":"user","name":"x"}),
    );
    assert!(msg.contains("length out of range"), "{msg}");
    assert!(
        msg.contains("must be between 2 and 5 characters long (got 1)"),
        "{msg}"
    );
    let msg = insert_err(
        &db,
        &ir,
        &json!({"id":"a","email":"a@x","role":"user","code":"ab"}),
    );
    assert!(
        msg.contains("must be at least 3 characters long (got 2)"),
        "{msg}"
    );
}

#[test]
fn a_unique_conflict_names_the_value() {
    let (db, ir) = setup();
    Collection::new(&db, &ir, "u")
        .unwrap()
        .insert(&json!({"id":"a","email":"a@x.io","role":"user"}))
        .unwrap();
    let msg = insert_err(&db, &ir, &json!({"id":"b","email":"a@x.io","role":"user"}));
    assert!(msg.contains("u.email duplicate"), "{msg}");
    assert!(msg.contains(r#"email = "a@x.io""#), "{msg}");
}
