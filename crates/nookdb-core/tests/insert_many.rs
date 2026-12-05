//! `Collection::insert_many`: one write transaction, all or nothing, and
//! errors that name the failing document.

use std::sync::{Arc, Mutex};

use nookdb_core::collection::Collection;
use nookdb_core::notify::{CommitEvent, CommitObserver};
use nookdb_core::schema::ir::SchemaIr;
use nookdb_core::{Database, NookErrorKind};
use serde_json::{json, Value};

fn setup() -> (tempfile::TempDir, Database, SchemaIr) {
    let d = tempfile::tempdir().unwrap();
    let db = Database::open(d.path().join("t.db")).unwrap();
    let ir = SchemaIr::compile(
        r#"{"u":{"idField":"id","fields":[
          {"name":"id","type":"id"},{"name":"email","type":"string"},
          {"name":"role","type":"enum","variants":["admin","user"]}],
          "indexes":[{"field":"email","unique":true},{"field":"role","unique":false}]}}"#,
    )
    .unwrap();
    (d, db, ir)
}

fn doc(id: &str, email: &str) -> Value {
    json!({"id": id, "email": email, "role": "user"})
}

#[derive(Default)]
struct Commits(Mutex<usize>);
impl CommitObserver for Commits {
    fn on_commit(&self, _ev: &CommitEvent) {
        *self.0.lock().unwrap() += 1;
    }
}

#[test]
fn inserts_every_document_in_one_commit() {
    let (_d, db, ir) = setup();
    let commits = Arc::new(Commits::default());
    let _h = db.add_observer(commits.clone());
    let c = Collection::new(&db, &ir, "u").unwrap();
    let docs: Vec<Value> = (0..50)
        .map(|i| doc(&format!("u{i}"), &format!("e{i}@x")))
        .collect();
    assert_eq!(c.insert_many(&docs).unwrap(), 50);
    assert_eq!(*commits.0.lock().unwrap(), 1, "one commit for the batch");
    assert_eq!(c.count(&json!({})).unwrap(), 50);
    // Indexed like single inserts.
    assert_eq!(c.find(&json!({"email":"e7@x"})).unwrap().len(), 1);
    assert_eq!(c.count(&json!({"role":"user"})).unwrap(), 50);
}

#[test]
fn an_empty_batch_writes_nothing() {
    let (_d, db, ir) = setup();
    let commits = Arc::new(Commits::default());
    let _h = db.add_observer(commits.clone());
    let c = Collection::new(&db, &ir, "u").unwrap();
    assert_eq!(c.insert_many(&[]).unwrap(), 0);
    assert_eq!(*commits.0.lock().unwrap(), 0);
}

#[test]
fn an_invalid_document_rejects_the_whole_batch_and_names_its_index() {
    let (_d, db, ir) = setup();
    let c = Collection::new(&db, &ir, "u").unwrap();
    let docs = vec![
        doc("a", "a@x"),
        doc("b", "b@x"),
        json!({"id": "c", "email": "c@x", "role": "ghost"}),
    ];
    let err = c.insert_many(&docs).unwrap_err();
    assert_eq!(err.kind(), NookErrorKind::Schema);
    assert!(
        err.to_string().contains("document 2: "),
        "names the failing document: {err}"
    );
    assert_eq!(c.count(&json!({})).unwrap(), 0, "nothing written");
}

#[test]
fn a_duplicate_id_inside_the_batch_is_a_conflict_at_the_second_copy() {
    let (_d, db, ir) = setup();
    let c = Collection::new(&db, &ir, "u").unwrap();
    let docs = vec![doc("a", "a@x"), doc("b", "b@x"), doc("a", "z@x")];
    let err = c.insert_many(&docs).unwrap_err();
    assert_eq!(err.kind(), NookErrorKind::Conflict);
    assert!(err.to_string().contains("document 2: "), "{err}");
    assert_eq!(c.count(&json!({})).unwrap(), 0);
}

#[test]
fn a_stored_id_or_unique_value_is_a_conflict() {
    let (_d, db, ir) = setup();
    let c = Collection::new(&db, &ir, "u").unwrap();
    c.insert(&doc("a", "a@x")).unwrap();

    let err = c
        .insert_many(&[doc("b", "b@x"), doc("a", "q@x")])
        .unwrap_err();
    assert_eq!(err.kind(), NookErrorKind::Conflict);
    assert!(err.to_string().contains("document 1: "), "{err}");

    let err = c.insert_many(&[doc("c", "a@x")]).unwrap_err();
    assert_eq!(err.kind(), NookErrorKind::Conflict);
    assert!(err.to_string().contains("document 0: "), "{err}");
    assert_eq!(c.count(&json!({})).unwrap(), 1);
}

#[test]
fn the_first_failing_document_in_order_is_reported() {
    let (_d, db, ir) = setup();
    let c = Collection::new(&db, &ir, "u").unwrap();
    // Document 1 collides with document 0; document 2 is invalid. The
    // earlier failure wins.
    let docs = vec![
        doc("a", "a@x"),
        doc("b", "a@x"),
        json!({"id": "c", "email": 5, "role": "user"}),
    ];
    let err = c.insert_many(&docs).unwrap_err();
    assert_eq!(err.kind(), NookErrorKind::Conflict);
    assert!(err.to_string().contains("document 1: "), "{err}");
}

#[test]
fn insert_many_in_tx_shares_the_callers_transaction() {
    let (_d, db, ir) = setup();
    let c = Collection::new(&db, &ir, "u").unwrap();
    let n = db
        .write(|tx| {
            c.insert_in_tx(tx, &doc("a", "a@x"))?;
            c.insert_many_in_tx(tx, &[doc("b", "b@x"), doc("c", "c@x")])
        })
        .unwrap();
    assert_eq!(n, 2);
    assert_eq!(c.count(&json!({})).unwrap(), 3);
}
