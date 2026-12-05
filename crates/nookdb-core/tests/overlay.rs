//! `Overlay`: transaction writes buffered over a committed snapshot.
//!
//! An overlay must behave exactly like a real write transaction (same
//! reads, same results, same errors), persist nothing until it is
//! committed, undo a failed step, and commit in one write transaction.

use std::sync::{Arc, Mutex};

use nookdb_core::collection::Collection;
use nookdb_core::notify::{ChangeOp, CommitEvent, CommitObserver};
use nookdb_core::query::QueryOptions;
use nookdb_core::schema::ir::SchemaIr;
use nookdb_core::{Database, NookError, NookErrorKind, WriteTx};
use proptest::prelude::*;
use serde_json::json;

fn fresh_db() -> (tempfile::TempDir, Database) {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(dir.path().join("t.db")).unwrap();
    (dir, db)
}

fn schema() -> SchemaIr {
    SchemaIr::compile(
        r#"{"u":{"idField":"id","fields":[
          {"name":"id","type":"id"},{"name":"email","type":"string"},
          {"name":"n","type":"number"}],
          "indexes":[{"field":"email","unique":true},{"field":"n","unique":false}]}}"#,
    )
    .unwrap()
}

#[derive(Default)]
struct Spy(Mutex<Vec<Vec<(String, ChangeOp)>>>);
impl CommitObserver for Spy {
    fn on_commit(&self, ev: &CommitEvent) {
        self.0.lock().unwrap().push(
            ev.changes
                .iter()
                .map(|c| (c.collection.clone(), c.op))
                .collect(),
        );
    }
}

#[test]
fn an_overlay_reads_its_own_writes_and_persists_nothing() {
    let (_d, db) = fresh_db();
    db.write(|tx| tx.put("c", b"a", b"1")).unwrap();
    let mut o = db.begin_overlay().unwrap();
    o.apply(|tx| {
        tx.put("c", b"b", b"2")?;
        tx.delete("c", b"a")?;
        Ok(())
    })
    .unwrap();
    let seen = o
        .apply(|tx| {
            Ok((
                tx.get("c", b"a")?,
                tx.get("c", b"b")?,
                tx.list_collection("c")?,
            ))
        })
        .unwrap();
    assert_eq!(seen.0, None);
    assert_eq!(seen.1.as_deref(), Some(&b"2"[..]));
    assert_eq!(seen.2, vec![(b"b".to_vec(), b"2".to_vec())]);
    // The committed state is untouched.
    assert_eq!(
        db.read(|tx| tx.get("c", b"a")).unwrap().as_deref(),
        Some(&b"1"[..])
    );
    assert_eq!(db.read(|tx| tx.get("c", b"b")).unwrap(), None);
}

#[test]
fn a_failed_apply_is_undone_and_earlier_applies_stay() {
    let (_d, db) = fresh_db();
    let mut o = db.begin_overlay().unwrap();
    o.apply(|tx| tx.put("c", b"kept", b"1")).unwrap();
    let err = o
        .apply(|tx| -> Result<(), NookError> {
            tx.put("c", b"gone", b"2")?;
            tx.delete("c", b"kept")?;
            Err(NookError::Conflict { msg: "boom".into() })
        })
        .unwrap_err();
    assert_eq!(err.kind(), NookErrorKind::Conflict);
    let rows = o.apply(|tx| tx.list_collection("c")).unwrap();
    assert_eq!(rows, vec![(b"kept".to_vec(), b"1".to_vec())]);

    let spy = Arc::new(Spy::default());
    let _h = db.add_observer(spy.clone());
    db.commit_overlay(Some(o), |_| panic!("a current overlay is not replayed"))
        .unwrap();
    assert_eq!(db.read(|tx| tx.list_collection("c")).unwrap().len(), 1);
    // The undone step left no change record behind.
    assert_eq!(
        *spy.0.lock().unwrap(),
        vec![vec![("c".to_string(), ChangeOp::Insert)]]
    );
}

#[test]
fn committing_a_current_overlay_writes_it_in_one_transaction() {
    let (_d, db) = fresh_db();
    let ir = schema();
    let c = Collection::new(&db, &ir, "u").unwrap();
    c.insert(&json!({"id":"1","email":"a@x","n":1})).unwrap();
    let spy = Arc::new(Spy::default());
    let _h = db.add_observer(spy.clone());

    let mut o = db.begin_overlay().unwrap();
    o.apply(|tx| {
        c.insert_in_tx(tx, &json!({"id":"2","email":"b@x","n":2}))?;
        c.update_in_tx(tx, &json!({"id":"1"}), &json!({"$inc":{"n":10}}))?;
        Ok(())
    })
    .unwrap();
    assert!(db.overlay_is_current(&o));
    db.commit_overlay(Some(o), |_| panic!("a current overlay is not replayed"))
        .unwrap();

    assert_eq!(c.count(&json!({})).unwrap(), 2);
    assert_eq!(
        c.find_one(&json!({"id":"1"})).unwrap().unwrap()["n"],
        json!(11)
    );
    // Index entries were committed too.
    assert_eq!(c.count(&json!({"n":{"$gte":11}})).unwrap(), 1);
    assert_eq!(c.find(&json!({"email":"b@x"})).unwrap().len(), 1);
    assert_eq!(
        *spy.0.lock().unwrap(),
        vec![vec![
            ("u".to_string(), ChangeOp::Insert),
            ("u".to_string(), ChangeOp::Update),
        ]],
        "one commit event carrying the overlay's change records"
    );
}

#[test]
fn a_commit_after_the_snapshot_makes_the_overlay_stale_and_commit_replays() {
    let (_d, db) = fresh_db();
    let mut o = db.begin_overlay().unwrap();
    o.apply(|tx| tx.put("c", b"mine", b"1")).unwrap();
    db.write(|tx| tx.put("c", b"theirs", b"2")).unwrap();
    assert!(!db.overlay_is_current(&o));

    let replayed = std::cell::Cell::new(false);
    db.commit_overlay(Some(o), |tx: &mut WriteTx<'_>| {
        replayed.set(true);
        tx.put("c", b"mine", b"1")
    })
    .unwrap();
    assert!(replayed.get());
    let keys: Vec<Vec<u8>> = db
        .read(|tx| tx.list_collection("c"))
        .unwrap()
        .into_iter()
        .map(|(k, _)| k)
        .collect();
    assert_eq!(keys, vec![b"mine".to_vec(), b"theirs".to_vec()]);
}

#[test]
fn a_failed_replay_commits_nothing() {
    let (_d, db) = fresh_db();
    let o = db.begin_overlay().unwrap();
    db.write(|tx| tx.put("c", b"other", b"1")).unwrap();
    let err = db
        .commit_overlay(Some(o), |tx: &mut WriteTx<'_>| {
            tx.put("c", b"half", b"1")?;
            Err(NookError::Conflict { msg: "late".into() })
        })
        .unwrap_err();
    assert_eq!(err.kind(), NookErrorKind::Conflict);
    assert_eq!(db.read(|tx| tx.get("c", b"half")).unwrap(), None);
}

#[test]
fn an_open_overlay_does_not_block_other_writers() {
    let (_d, db) = fresh_db();
    let _o = db.begin_overlay().unwrap();
    // Would deadlock if the overlay held the writer slot.
    db.write(|tx| tx.put("c", b"k", b"v")).unwrap();
}

/// One raw operation for the equivalence property below.
#[derive(Debug, Clone)]
enum Op {
    Put(u8, u8, u8),
    Delete(u8, u8),
}

const fn coll(c: u8) -> &'static str {
    if c % 2 == 0 {
        "a"
    } else {
        "b"
    }
}

fn op_strategy() -> impl Strategy<Value = Op> {
    prop_oneof![
        (0u8..2, 0u8..12, any::<u8>()).prop_map(|(c, k, v)| Op::Put(c, k, v)),
        (0u8..2, 0u8..12).prop_map(|(c, k)| Op::Delete(c, k)),
    ]
}

fn run(tx: &mut WriteTx<'_>, op: &Op) -> Result<bool, NookError> {
    match op {
        Op::Put(c, k, v) => tx.put(coll(*c), &[*k], &[*v]).map(|()| true),
        Op::Delete(c, k) => tx.delete(coll(*c), &[*k]),
    }
}

type View = (
    Vec<(Vec<u8>, Vec<u8>)>,
    Vec<(Vec<u8>, Vec<u8>)>,
    usize,
    usize,
    Vec<Option<Vec<u8>>>,
);

fn view(tx: &WriteTx<'_>) -> Result<View, NookError> {
    let gets = (0u8..12)
        .map(|k| tx.get("a", &[k]))
        .collect::<Result<_, _>>()?;
    Ok((
        tx.list_collection("a")?,
        tx.list_collection("b")?,
        tx.count_collection("a")?,
        tx.count_collection("b")?,
        gets,
    ))
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(64))]

    /// Applying ops one call at a time to an overlay gives the same reads,
    /// per-op results and committed state as a real write transaction.
    #[test]
    fn an_overlay_behaves_like_a_write_transaction(
        seed in proptest::collection::vec(op_strategy(), 0..16),
        ops in proptest::collection::vec(op_strategy(), 1..24),
    ) {
        let (_d, db) = fresh_db();
        db.write(|tx| { for op in &seed { run(tx, op)?; } Ok(()) }).unwrap();

        let (want_results, want_view) = db
            .write_discard(|tx| {
                let mut results = Vec::new();
                for op in &ops {
                    results.push(run(tx, op)?);
                }
                Ok((results, view(tx)?))
            })
            .unwrap();

        let mut o = db.begin_overlay().unwrap();
        let mut got_results = Vec::new();
        for op in &ops {
            got_results.push(o.apply(|tx| run(tx, op)).unwrap());
        }
        let got_view = o.apply(|tx| view(tx)).unwrap();
        prop_assert_eq!(&got_results, &want_results);
        prop_assert_eq!(&got_view, &want_view);

        db.commit_overlay(Some(o), |_| panic!("current overlay")).unwrap();
        let committed = db
            .write_discard(|tx| view(tx))
            .unwrap();
        prop_assert_eq!(committed, want_view);
    }

    /// Schema-aware operations (indexes included) through an overlay match
    /// the same operations in a real write transaction.
    #[test]
    fn collection_ops_through_an_overlay_match_a_write_transaction(
        ns in proptest::collection::vec(0u32..6, 1..12),
        bump in 0u32..6,
    ) {
        let (_d, db) = fresh_db();
        let ir = schema();
        let c = Collection::new(&db, &ir, "u").unwrap();
        c.insert(&json!({"id":"seed","email":"seed@x","n":3})).unwrap();
        let script = |tx: &mut WriteTx<'_>| -> Result<Vec<String>, NookError> {
            let mut out = Vec::new();
            // A repeated `n` repeats an email: a unique conflict both ways.
            for (i, n) in ns.iter().enumerate() {
                c.insert_in_tx(tx, &json!({"id":format!("d{i}"),"email":format!("e{n}@x"),"n":n}))?;
            }
            out.push(c.update_in_tx(tx, &json!({"n":{"$lt":bump}}), &json!({"$inc":{"n":100}}))?.to_string());
            out.push(c.find_json_in_tx(tx, &json!({}), &QueryOptions::default())?);
            out.push(c.count_in_tx(tx, &json!({"n":{"$gte":100}}), &QueryOptions::default())?.to_string());
            out.push(c.find_json_in_tx(tx, &json!({"n":{"$gte":2}}), &QueryOptions::parse(Some(r#"{"sort":[["n","desc"]],"limit":3}"#))?)?);
            Ok(out)
        };
        let want = db.write_discard(script);
        let mut o = db.begin_overlay().unwrap();
        let got = o.apply(script);
        match (want, got) {
            (Ok(w), Ok(g)) => prop_assert_eq!(w, g),
            (Err(w), Err(g)) => prop_assert_eq!(w.to_string(), g.to_string()),
            (w, g) => prop_assert!(false, "diverged: {:?} vs {:?}", w.map(|_| ()), g.map(|_| ())),
        }
    }
}
