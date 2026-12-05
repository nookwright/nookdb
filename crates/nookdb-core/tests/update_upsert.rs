//! Atomic `Collection::update` / `upsert` through the public core API.

use std::sync::{Arc, Mutex};

use nookdb_core::collection::{Collection, UpsertOutcome};
use nookdb_core::query::QueryOptions;
use nookdb_core::schema::ir::SchemaIr;
use nookdb_core::{ChangeOp, CommitEvent, CommitObserver, Database, NookErrorKind};
use serde_json::{json, Value};

fn setup() -> (tempfile::TempDir, Database, SchemaIr) {
    let d = tempfile::tempdir().unwrap();
    let db = Database::open(d.path().join("t.db")).unwrap();
    let ir = SchemaIr::compile(
        r#"{"u":{"idField":"id","fields":[
          {"name":"id","type":"id"},
          {"name":"email","type":"string","email":true},
          {"name":"role","type":"enum","variants":["admin","user"]},
          {"name":"age","type":"number","optional":true,"min":0},
          {"name":"tags","type":"array","items":{"type":"string"},"optional":true}],
          "indexes":[{"field":"email","unique":true},{"field":"role","unique":false}]}}"#,
    )
    .unwrap();
    (d, db, ir)
}

fn seed(c: &Collection<'_>) {
    c.insert(&json!({"id":"1","email":"a@x","role":"user","age":1,"tags":["t"]}))
        .unwrap();
    c.insert(&json!({"id":"2","email":"b@x","role":"user","age":2}))
        .unwrap();
    c.insert(&json!({"id":"3","email":"c@x","role":"admin"}))
        .unwrap();
}

fn ids(docs: &[Value]) -> Vec<String> {
    let mut v: Vec<String> = docs
        .iter()
        .map(|d| d["id"].as_str().unwrap().to_string())
        .collect();
    v.sort();
    v
}

fn all(c: &Collection<'_>) -> Vec<Value> {
    let mut docs = c.find(&json!({})).unwrap();
    docs.sort_by_key(|d| d["id"].as_str().unwrap().to_string());
    docs
}

#[test]
fn update_applies_operators_to_every_match_and_returns_the_count() {
    let (_d, db, ir) = setup();
    let c = Collection::new(&db, &ir, "u").unwrap();
    seed(&c);
    let n = c
        .update(
            &json!({"role":"user"}),
            &json!({"$inc":{"age":10},"$push":{"tags":"new"}}),
        )
        .unwrap();
    assert_eq!(n, 2);
    let docs = all(&c);
    assert_eq!(docs[0]["age"], json!(11));
    assert_eq!(docs[0]["tags"], json!(["t", "new"]));
    assert_eq!(docs[1]["age"], json!(12));
    assert_eq!(docs[1]["tags"], json!(["new"]));
    assert_eq!(docs[2], json!({"id":"3","email":"c@x","role":"admin"}));
}

#[test]
fn plain_object_update_is_set_and_unset_pull_work() {
    let (_d, db, ir) = setup();
    let c = Collection::new(&db, &ir, "u").unwrap();
    seed(&c);
    assert_eq!(
        c.update(&json!({"id":"1"}), &json!({"role":"admin"}))
            .unwrap(),
        1
    );
    assert_eq!(
        c.update(
            &json!({"id":"1"}),
            &json!({"$unset":{"age":true},"$pull":{"tags":"t"}})
        )
        .unwrap(),
        1
    );
    let one = c.find_one(&json!({"id":"1"})).unwrap().unwrap();
    assert_eq!(
        one,
        json!({"id":"1","email":"a@x","role":"admin","tags":[]})
    );
}

#[test]
fn update_with_no_match_returns_zero() {
    let (_d, db, ir) = setup();
    let c = Collection::new(&db, &ir, "u").unwrap();
    seed(&c);
    assert_eq!(
        c.update(&json!({"role":"nobody"}), &json!({"age":5}))
            .unwrap(),
        0
    );
}

#[test]
fn invalid_result_on_any_doc_rolls_back_every_doc() {
    let (_d, db, ir) = setup();
    let c = Collection::new(&db, &ir, "u").unwrap();
    seed(&c);
    c.update(&json!({"id":"1"}), &json!({"age":5})).unwrap();
    let before = all(&c);
    // Doc "1" (5 -> 2) is valid and processed first; doc "2" (2 -> -1)
    // breaks `min: 0`. Neither may change.
    let e = c
        .update(&json!({"role":"user"}), &json!({"$inc":{"age":-3}}))
        .unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Schema);
    assert_eq!(all(&c), before);
    // Unsetting a required field fails validation too.
    let e = c
        .update(&json!({}), &json!({"$unset":{"email":true}}))
        .unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Schema);
    assert_eq!(all(&c), before);
}

#[test]
fn unique_conflict_during_update_rolls_back_everything() {
    let (_d, db, ir) = setup();
    let c = Collection::new(&db, &ir, "u").unwrap();
    seed(&c);
    let before = all(&c);
    // Two docs updated to the same unique email.
    let e = c
        .update(&json!({"role":"user"}), &json!({"email":"same@x"}))
        .unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Conflict);
    assert_eq!(all(&c), before);
    // Updating to another doc's existing email conflicts as well.
    let e = c
        .update(&json!({"id":"1"}), &json!({"email":"c@x"}))
        .unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Conflict);
    assert_eq!(all(&c), before);
    // The index is still intact: lookups by the original values work.
    assert_eq!(ids(&c.find(&json!({"email":"a@x"})).unwrap()), vec!["1"]);
    assert_eq!(
        ids(&c.find(&json!({"role":"user"})).unwrap()),
        vec!["1", "2"]
    );
}

#[test]
fn index_entries_follow_the_update() {
    let (_d, db, ir) = setup();
    let c = Collection::new(&db, &ir, "u").unwrap();
    seed(&c);
    c.update(&json!({"id":"1"}), &json!({"email":"new@x","role":"admin"}))
        .unwrap();
    // Old values no longer find the doc; new values do.
    assert_eq!(
        c.find(&json!({"email":"a@x"})).unwrap(),
        Vec::<Value>::new()
    );
    assert_eq!(ids(&c.find(&json!({"email":"new@x"})).unwrap()), vec!["1"]);
    assert_eq!(ids(&c.find(&json!({"role":"user"})).unwrap()), vec!["2"]);
    assert_eq!(
        ids(&c.find(&json!({"role":"admin"})).unwrap()),
        vec!["1", "3"]
    );
    // The old unique value was released, the new one is taken.
    c.insert(&json!({"id":"4","email":"a@x","role":"user"}))
        .unwrap();
    let e = c
        .insert(&json!({"id":"5","email":"new@x","role":"user"}))
        .unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Conflict);
}

#[test]
fn updating_a_doc_to_its_own_unique_value_is_not_a_conflict() {
    let (_d, db, ir) = setup();
    let c = Collection::new(&db, &ir, "u").unwrap();
    seed(&c);
    assert_eq!(
        c.update(&json!({"id":"1"}), &json!({"email":"a@x","age":7}))
            .unwrap(),
        1
    );
    assert_eq!(
        c.find_one(&json!({"email":"a@x"})).unwrap().unwrap()["age"],
        json!(7)
    );
}

#[test]
fn id_field_cannot_change() {
    let (_d, db, ir) = setup();
    let c = Collection::new(&db, &ir, "u").unwrap();
    seed(&c);
    let before = all(&c);
    let e = c
        .update(&json!({"id":"1"}), &json!({"id":"9"}))
        .unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Schema);
    assert!(e.to_string().contains("id field"), "{e}");
    let e = c
        .update(&json!({}), &json!({"$unset":{"id":true}}))
        .unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Schema);
    assert_eq!(all(&c), before);
    // Repeating the current id is fine.
    assert_eq!(
        c.update(&json!({"id":"1"}), &json!({"id":"1","age":4}))
            .unwrap(),
        1
    );
}

#[test]
fn malformed_ops_are_rejected_before_anything_is_written() {
    let (_d, db, ir) = setup();
    let c = Collection::new(&db, &ir, "u").unwrap();
    seed(&c);
    for ops in [
        json!({"$set":{"age":1},"role":"admin"}),
        json!({"$rename":{"age":"years"}}),
        json!({"$set":{"meta.x":1}}),
        json!({"$inc":{"role":1}}),
    ] {
        let e = c.update(&json!({}), &ops).unwrap_err();
        assert_eq!(e.kind(), NookErrorKind::InvalidArg, "{ops}");
    }
}

#[test]
fn update_in_tx_sees_earlier_writes_of_the_same_tx() {
    let (_d, db, ir) = setup();
    let c = Collection::new(&db, &ir, "u").unwrap();
    let n = db
        .write(|tx| {
            c.insert_in_tx(tx, &json!({"id":"7","email":"z@x","role":"user","age":1}))?;
            let n = c.update_in_tx(tx, &json!({"role":"user"}), &json!({"$inc":{"age":1}}))?;
            let again = c.update_in_tx(tx, &json!({"id":"7"}), &json!({"$inc":{"age":1}}))?;
            assert_eq!(again, 1);
            let seen = c.find_one_in_tx(tx, &json!({"id":"7"}), &QueryOptions::default())?;
            assert_eq!(seen.unwrap()["age"], json!(3));
            Ok(n)
        })
        .unwrap();
    assert_eq!(n, 1);
    assert_eq!(
        c.find_one(&json!({"id":"7"})).unwrap().unwrap()["age"],
        json!(3)
    );
}

#[test]
fn upsert_inserts_then_replaces() {
    let (_d, db, ir) = setup();
    let c = Collection::new(&db, &ir, "u").unwrap();
    let first = c
        .upsert(&json!({"id":"1","email":"a@x","role":"user","age":1}))
        .unwrap();
    assert_eq!(first, UpsertOutcome::Inserted);
    assert_eq!(first.as_str(), "inserted");
    let second = c
        .upsert(&json!({"id":"1","email":"b@x","role":"admin"}))
        .unwrap();
    assert_eq!(second, UpsertOutcome::Replaced);
    assert_eq!(second.as_str(), "replaced");
    // Full replace: `age` is gone.
    assert_eq!(
        all(&c),
        vec![json!({"id":"1","email":"b@x","role":"admin"})]
    );
    assert_eq!(
        c.find(&json!({"email":"a@x"})).unwrap(),
        Vec::<Value>::new()
    );
    assert_eq!(
        c.find(&json!({"role":"user"})).unwrap(),
        Vec::<Value>::new()
    );
    assert_eq!(ids(&c.find(&json!({"email":"b@x"})).unwrap()), vec!["1"]);
    c.insert(&json!({"id":"2","email":"a@x","role":"user"}))
        .unwrap();
}

#[test]
fn upsert_rejects_invalid_docs_and_unique_conflicts_without_writing() {
    let (_d, db, ir) = setup();
    let c = Collection::new(&db, &ir, "u").unwrap();
    seed(&c);
    let before = all(&c);
    let e = c
        .upsert(&json!({"id":"1","email":"nope","role":"user"}))
        .unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Schema);
    let e = c
        .upsert(&json!({"id":"1","email":"b@x","role":"user"}))
        .unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Conflict);
    let e = c
        .upsert(&json!({"id":"9","email":"b@x","role":"user"}))
        .unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Conflict);
    let e = c
        .upsert(&json!({"id":"a\u{0}b","email":"q@x","role":"user"}))
        .unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::InvalidArg);
    assert_eq!(all(&c), before);
}

#[test]
fn upsert_in_tx_sees_a_doc_inserted_earlier_in_the_tx() {
    let (_d, db, ir) = setup();
    let c = Collection::new(&db, &ir, "u").unwrap();
    let outcome = db
        .write(|tx| {
            c.insert_in_tx(tx, &json!({"id":"1","email":"a@x","role":"user"}))?;
            c.upsert_in_tx(tx, &json!({"id":"1","email":"b@x","role":"user"}))
        })
        .unwrap();
    assert_eq!(outcome, UpsertOutcome::Replaced);
    assert_eq!(all(&c), vec![json!({"id":"1","email":"b@x","role":"user"})]);
}

/// One recorded change: collection, op, doc id.
type Change = (String, ChangeOp, Vec<u8>);

#[derive(Default)]
struct Spy(Mutex<Vec<Vec<Change>>>);

impl CommitObserver for Spy {
    fn on_commit(&self, ev: &CommitEvent) {
        self.0.lock().unwrap().push(
            ev.changes
                .iter()
                .map(|c| (c.collection.clone(), c.op, c.doc_id.clone()))
                .collect(),
        );
    }
}

#[test]
fn update_and_replace_notify_with_change_op_update() {
    let (_d, db, ir) = setup();
    let c = Collection::new(&db, &ir, "u").unwrap();
    seed(&c);
    let spy = Arc::new(Spy::default());
    let _h = db.add_observer(spy.clone());
    c.update(&json!({"role":"user"}), &json!({"$inc":{"age":1}}))
        .unwrap();
    c.upsert(&json!({"id":"3","email":"c@x","role":"user"}))
        .unwrap();
    c.upsert(&json!({"id":"8","email":"h@x","role":"user"}))
        .unwrap();
    let events = spy.0.lock().unwrap().clone();
    let u = |id: &str| ("u".to_string(), ChangeOp::Update, id.as_bytes().to_vec());
    assert_eq!(events.len(), 3);
    assert_eq!(events[0], vec![u("1"), u("2")]);
    assert_eq!(events[1], vec![u("3")]);
    assert_eq!(
        events[2],
        vec![("u".to_string(), ChangeOp::Insert, b"8".to_vec())]
    );
}

#[test]
fn unchanged_docs_are_counted_but_not_rewritten() {
    let (_d, db, ir) = setup();
    let c = Collection::new(&db, &ir, "u").unwrap();
    seed(&c);
    let spy = Arc::new(Spy::default());
    let _h = db.add_observer(spy.clone());
    assert_eq!(
        c.update(&json!({"role":"user"}), &json!({"role":"user"}))
            .unwrap(),
        2
    );
    assert_eq!(c.update(&json!({}), &json!({})).unwrap(), 3);
    assert!(
        spy.0.lock().unwrap().is_empty(),
        "nothing changed, nothing committed"
    );
}

#[test]
fn concurrent_inc_updates_never_lose_an_increment() {
    let (_d, db, ir) = setup();
    let db = Arc::new(db);
    let ir = Arc::new(ir);
    Collection::new(&db, &ir, "u")
        .unwrap()
        .insert(&json!({"id":"1","email":"a@x","role":"user","age":0}))
        .unwrap();
    let workers: Vec<_> = (0..4)
        .map(|_| {
            let (db, ir) = (db.clone(), ir.clone());
            std::thread::spawn(move || {
                let c = Collection::new(&db, &ir, "u").unwrap();
                for _ in 0..25 {
                    c.update(&json!({"id":"1"}), &json!({"$inc":{"age":1}}))
                        .unwrap();
                }
            })
        })
        .collect();
    for w in workers {
        w.join().unwrap();
    }
    let c = Collection::new(&db, &ir, "u").unwrap();
    assert_eq!(
        c.find_one(&json!({"id":"1"})).unwrap().unwrap()["age"],
        json!(100)
    );
}
