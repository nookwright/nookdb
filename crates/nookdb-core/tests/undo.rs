//! Undo and redo of committed writes.

use nookdb_core::collection::Collection;
use nookdb_core::schema::ir::SchemaIr;
use nookdb_core::{
    backup_to_path, restore_from_path, ChangeLogOptions, Database, LogOp, NookErrorKind,
    RestoreOptions, UndoOptions, UndoOutcome, UndoState,
};
use serde_json::{json, Value};

fn schema() -> SchemaIr {
    SchemaIr::compile(
        r#"{
          "notes":{"idField":"id","fields":[
            {"name":"id","type":"id"},{"name":"title","type":"string"},
            {"name":"slug","type":"string"}],
            "indexes":[{"field":"slug","unique":true}]},
          "tags":{"idField":"id","fields":[
            {"name":"id","type":"id"},{"name":"name","type":"string"}],"indexes":[]},
          "posts":{"idField":"id","fields":[
            {"name":"id","type":"id"},{"name":"title","type":"string"},
            {"name":"createdAt","type":"date"},{"name":"updatedAt","type":"date"}],
            "indexes":[],
            "timestamps":{"createdAt":"createdAt","updatedAt":"updatedAt"}}
        }"#,
    )
    .unwrap()
}

fn db_with_undo(opts: UndoOptions) -> Database {
    let db = Database::open_in_memory().unwrap();
    db.enable_undo(opts);
    db
}

fn note(id: &str, title: &str) -> Value {
    json!({"id": id, "title": title, "slug": id})
}

fn titles(db: &Database, ir: &SchemaIr) -> Vec<(String, String)> {
    let mut v: Vec<(String, String)> = Collection::new(db, ir, "notes")
        .unwrap()
        .find(&json!({}))
        .unwrap()
        .into_iter()
        .map(|d| {
            (
                d["id"].as_str().unwrap().to_string(),
                d["title"].as_str().unwrap().to_string(),
            )
        })
        .collect();
    v.sort();
    v
}

fn pairs(list: &[(&str, &str)]) -> Vec<(String, String)> {
    list.iter()
        .map(|(a, b)| ((*a).to_string(), (*b).to_string()))
        .collect()
}

const fn applied(o: &UndoOutcome) -> bool {
    matches!(o, UndoOutcome::Applied { .. })
}

#[test]
fn undo_is_refused_when_not_enabled() {
    let db = Database::open_in_memory().unwrap();
    let err = db.undo(&schema()).unwrap_err();
    assert_eq!(err.kind(), NookErrorKind::InvalidArg);
    assert_eq!(db.undo_state(), UndoState::default());
}

#[test]
fn undo_and_redo_an_insert() {
    let db = db_with_undo(UndoOptions::default());
    let ir = schema();
    let notes = Collection::new(&db, &ir, "notes").unwrap();
    notes.insert(&note("a", "A")).unwrap();
    assert!(db.undo_state().can_undo);

    assert_eq!(
        db.undo(&ir).unwrap(),
        UndoOutcome::Applied {
            collections: vec!["notes".to_string()]
        }
    );
    assert_eq!(titles(&db, &ir).len(), 0);
    assert_eq!(
        db.undo_state(),
        UndoState {
            can_undo: false,
            can_redo: true,
            undo_depth: 0,
            redo_depth: 1
        }
    );
    // The unique index entry went with the document: the slug is free.
    notes
        .insert(&json!({"id": "b", "title": "B", "slug": "a"}))
        .unwrap();
    notes.delete(&json!({"id": "b"})).unwrap();
    // ... but those writes cleared the redo stack.
    assert!(!db.undo_state().can_redo);
}

#[test]
fn redo_reapplies_an_undone_insert() {
    let db = db_with_undo(UndoOptions::default());
    let ir = schema();
    let notes = Collection::new(&db, &ir, "notes").unwrap();
    notes.insert(&note("a", "A")).unwrap();
    assert!(applied(&db.undo(&ir).unwrap()));
    assert!(applied(&db.redo(&ir).unwrap()));
    assert_eq!(titles(&db, &ir), pairs(&[("a", "A")]));
    // Indexed again: the slug is taken.
    let err = notes
        .insert(&json!({"id": "x", "title": "X", "slug": "a"}))
        .unwrap_err();
    assert_eq!(err.kind(), NookErrorKind::Conflict);
    assert_eq!(db.undo_state().undo_depth, 1);
}

#[test]
fn undo_an_update_and_a_delete() {
    let db = db_with_undo(UndoOptions::default());
    let ir = schema();
    let notes = Collection::new(&db, &ir, "notes").unwrap();
    notes.insert(&note("a", "A")).unwrap();
    notes
        .update(&json!({"id": "a"}), &json!({"$set": {"title": "B"}}))
        .unwrap();
    notes.delete(&json!({"id": "a"})).unwrap();

    db.undo(&ir).unwrap();
    assert_eq!(titles(&db, &ir), pairs(&[("a", "B")]));
    db.undo(&ir).unwrap();
    assert_eq!(titles(&db, &ir), pairs(&[("a", "A")]));
    db.redo(&ir).unwrap();
    assert_eq!(titles(&db, &ir), pairs(&[("a", "B")]));
    db.redo(&ir).unwrap();
    assert_eq!(titles(&db, &ir).len(), 0);
    assert_eq!(db.redo(&ir).unwrap(), UndoOutcome::Empty);
}

#[test]
fn insert_many_is_one_step() {
    let db = db_with_undo(UndoOptions::default());
    let ir = schema();
    Collection::new(&db, &ir, "notes")
        .unwrap()
        .insert_many(&[note("a", "A"), note("b", "B"), note("c", "C")])
        .unwrap();
    assert_eq!(db.undo_state().undo_depth, 1);
    db.undo(&ir).unwrap();
    assert_eq!(titles(&db, &ir).len(), 0);
}

#[test]
fn a_transaction_is_one_step_across_collections() {
    let db = db_with_undo(UndoOptions::default());
    let ir = schema();
    let notes = Collection::new(&db, &ir, "notes").unwrap();
    let tags = Collection::new(&db, &ir, "tags").unwrap();
    notes.insert(&note("a", "A")).unwrap();
    let mut o = db.begin_overlay().unwrap();
    o.apply(|tx| notes.update_in_tx(tx, &json!({"id": "a"}), &json!({"title": "A2"})))
        .unwrap();
    o.apply(|tx| tags.insert_in_tx(tx, &json!({"id": "t", "name": "x"})))
        .unwrap();
    o.apply(|tx| notes.insert_in_tx(tx, &note("b", "B")))
        .unwrap();
    db.commit_overlay(Some(o), |_| panic!("not replayed"))
        .unwrap();
    assert_eq!(db.undo_state().undo_depth, 2);

    assert_eq!(
        db.undo(&ir).unwrap(),
        UndoOutcome::Applied {
            collections: vec!["notes".to_string(), "tags".to_string()]
        }
    );
    assert_eq!(titles(&db, &ir), pairs(&[("a", "A")]));
    assert_eq!(tags.count(&json!({})).unwrap(), 0);
}

#[test]
fn only_undoable_collections_are_recorded() {
    let db = db_with_undo(UndoOptions {
        collections: Some(vec!["notes".to_string()]),
        ..UndoOptions::default()
    });
    let ir = schema();
    let tags = Collection::new(&db, &ir, "tags").unwrap();
    tags.insert(&json!({"id": "t", "name": "x"})).unwrap();
    assert!(!db.undo_state().can_undo);
    let notes = Collection::new(&db, &ir, "notes").unwrap();
    db.write(|tx| {
        notes.insert_in_tx(tx, &note("a", "A"))?;
        tags.insert_in_tx(tx, &json!({"id": "t2", "name": "y"}))
    })
    .unwrap();
    db.undo(&ir).unwrap();
    assert_eq!(titles(&db, &ir).len(), 0);
    // The tag written in the same transaction is not undone.
    assert_eq!(tags.count(&json!({})).unwrap(), 2);
}

#[test]
fn a_write_to_a_non_undoable_collection_keeps_the_redo_stack() {
    let db = db_with_undo(UndoOptions {
        collections: Some(vec!["notes".to_string()]),
        ..UndoOptions::default()
    });
    let ir = schema();
    Collection::new(&db, &ir, "notes")
        .unwrap()
        .insert(&note("a", "A"))
        .unwrap();
    db.undo(&ir).unwrap();
    Collection::new(&db, &ir, "tags")
        .unwrap()
        .insert(&json!({"id": "t", "name": "x"}))
        .unwrap();
    assert!(db.undo_state().can_redo);
}

#[test]
fn undo_refuses_when_the_document_changed_since_and_changes_nothing() {
    let db = db_with_undo(UndoOptions::default());
    let ir = schema();
    let notes = Collection::new(&db, &ir, "notes").unwrap();
    notes.insert(&note("a", "A")).unwrap();
    notes
        .update(&json!({"id": "a"}), &json!({"title": "B"}))
        .unwrap();
    // A write kept out of the history (e.g. a sync engine applying remote
    // changes) edits the same document.
    db.write_without_undo(|tx| {
        notes.update_in_tx(tx, &json!({"id": "a"}), &json!({"title": "Remote"}))
    })
    .unwrap();
    let state = db.undo_state();
    assert_eq!(state.undo_depth, 2);

    match db.undo(&ir).unwrap() {
        UndoOutcome::Conflict {
            collection,
            id,
            reason,
        } => {
            assert_eq!((collection.as_str(), id.as_str()), ("notes", "a"));
            assert!(reason.contains("changed since"), "{reason}");
        }
        other => panic!("expected a conflict, got {other:?}"),
    }
    assert_eq!(titles(&db, &ir), pairs(&[("a", "Remote")]));
    assert_eq!(db.undo_state(), state);
}

#[test]
fn undo_refuses_a_deleted_or_recreated_document() {
    let db = db_with_undo(UndoOptions::default());
    let ir = schema();
    let notes = Collection::new(&db, &ir, "notes").unwrap();
    notes.insert(&note("a", "A")).unwrap();
    db.write_without_undo(|tx| notes.delete_in_tx(tx, &json!({"id": "a"})))
        .unwrap();
    match db.undo(&ir).unwrap() {
        UndoOutcome::Conflict { reason, .. } => assert!(reason.contains("deleted"), "{reason}"),
        other => panic!("expected a conflict, got {other:?}"),
    }

    notes.insert(&note("b", "B")).unwrap();
    db.undo(&ir).unwrap(); // "b" removed, step on redo
    db.write_without_undo(|tx| notes.insert_in_tx(tx, &note("b", "B2")))
        .unwrap();
    match db.redo(&ir).unwrap() {
        UndoOutcome::Conflict { reason, .. } => assert!(reason.contains("created"), "{reason}"),
        other => panic!("expected a conflict, got {other:?}"),
    }
    assert_eq!(titles(&db, &ir), pairs(&[("b", "B2")]));
}

#[test]
fn undo_refuses_a_unique_collision_and_writes_nothing() {
    let db = db_with_undo(UndoOptions::default());
    let ir = schema();
    let notes = Collection::new(&db, &ir, "notes").unwrap();
    notes.insert(&note("a", "A")).unwrap();
    notes.insert(&note("b", "B")).unwrap();
    notes.delete(&json!({"id": "a"})).unwrap();
    // Slug "a" is taken by another document outside the history.
    db.write_without_undo(|tx| {
        notes.insert_in_tx(tx, &json!({"id": "c", "title": "C", "slug": "a"}))
    })
    .unwrap();
    match db.undo(&ir).unwrap() {
        UndoOutcome::Conflict { id, reason, .. } => {
            assert_eq!(id, "a");
            assert!(reason.contains("unique"), "{reason}");
        }
        other => panic!("expected a conflict, got {other:?}"),
    }
    assert_eq!(titles(&db, &ir), pairs(&[("b", "B"), ("c", "C")]));
    assert_eq!(db.undo_state().undo_depth, 3);
}

#[test]
fn a_step_that_swapped_unique_values_undoes_cleanly() {
    let db = db_with_undo(UndoOptions::default());
    let ir = schema();
    let notes = Collection::new(&db, &ir, "notes").unwrap();
    notes
        .insert_many(&[
            json!({"id": "a", "title": "A", "slug": "x"}),
            json!({"id": "b", "title": "B", "slug": "y"}),
        ])
        .unwrap();
    db.write(|tx| {
        notes.update_in_tx(tx, &json!({"id": "a"}), &json!({"slug": "tmp"}))?;
        notes.update_in_tx(tx, &json!({"id": "b"}), &json!({"slug": "x"}))?;
        notes.update_in_tx(tx, &json!({"id": "a"}), &json!({"slug": "y"}))
    })
    .unwrap();
    assert!(applied(&db.undo(&ir).unwrap()));
    let a = notes.find_one(&json!({"slug": "x"})).unwrap().unwrap();
    assert_eq!(a["id"], "a");
    assert!(applied(&db.redo(&ir).unwrap()));
    let b = notes.find_one(&json!({"slug": "x"})).unwrap().unwrap();
    assert_eq!(b["id"], "b");
}

#[test]
fn the_stack_is_bounded_by_its_limit() {
    let db = db_with_undo(UndoOptions {
        limit: 3,
        ..UndoOptions::default()
    });
    let ir = schema();
    let notes = Collection::new(&db, &ir, "notes").unwrap();
    for i in 0..5 {
        notes.insert(&note(&format!("n{i}"), "x")).unwrap();
    }
    assert_eq!(db.undo_state().undo_depth, 3);
    for _ in 0..3 {
        assert!(applied(&db.undo(&ir).unwrap()));
    }
    assert_eq!(db.undo(&ir).unwrap(), UndoOutcome::Empty);
    assert_eq!(titles(&db, &ir).len(), 2);
}

#[test]
fn a_write_that_changes_nothing_pushes_no_step() {
    let db = db_with_undo(UndoOptions::default());
    let ir = schema();
    let notes = Collection::new(&db, &ir, "notes").unwrap();
    notes.insert(&note("a", "A")).unwrap();
    notes
        .update(&json!({"id": "a"}), &json!({"title": "A"}))
        .unwrap();
    notes.delete(&json!({"id": "missing"})).unwrap();
    assert_eq!(db.undo_state().undo_depth, 1);
}

#[test]
fn undo_restores_the_previous_updated_at() {
    use nookdb_core::timestamps::Clock;
    use std::time::{Duration, UNIX_EPOCH};
    let db = db_with_undo(UndoOptions::default());
    let ir = schema();
    let at = |ms: u64| Clock::fixed(UNIX_EPOCH + Duration::from_millis(ms));
    let c0 = Collection::new(&db, &ir, "posts")
        .unwrap()
        .with_clock(at(1_767_225_600_000));
    c0.insert(&json!({"id": "p", "title": "one"})).unwrap();
    let original = c0.find_one(&json!({"id": "p"})).unwrap().unwrap();
    let c1 = Collection::new(&db, &ir, "posts")
        .unwrap()
        .with_clock(at(1_767_225_660_000));
    c1.update(&json!({"id": "p"}), &json!({"title": "two"}))
        .unwrap();
    assert_ne!(
        c1.find_one(&json!({"id": "p"})).unwrap().unwrap()["updatedAt"],
        original["updatedAt"]
    );
    db.undo(&ir).unwrap();
    assert_eq!(c0.find_one(&json!({"id": "p"})).unwrap().unwrap(), original);
}

#[test]
fn a_restore_clears_both_stacks() {
    let dir = tempfile::tempdir().unwrap();
    let ir = schema();
    let src = Database::open_in_memory().unwrap();
    let bk = dir.path().join("b.nbkp");
    backup_to_path(&src, &bk, None).unwrap();

    let db = db_with_undo(UndoOptions::default());
    let notes = Collection::new(&db, &ir, "notes").unwrap();
    notes.insert(&note("a", "A")).unwrap();
    notes.insert(&note("b", "B")).unwrap();
    db.undo(&ir).unwrap();
    assert_eq!(db.undo_state().undo_depth, 1);
    restore_from_path(
        &db,
        &bk,
        RestoreOptions {
            allow_overwrite: true,
            ..RestoreOptions::default()
        },
    )
    .unwrap();
    assert_eq!(db.undo_state(), UndoState::default());
}

#[test]
fn undo_and_redo_are_logged_but_not_pushed() {
    let db = Database::open_in_memory().unwrap();
    db.enable_change_log(ChangeLogOptions::default()).unwrap();
    db.enable_undo(UndoOptions::default());
    let ir = schema();
    let notes = Collection::new(&db, &ir, "notes").unwrap();
    notes.insert(&note("a", "A")).unwrap();
    db.undo(&ir).unwrap();
    db.redo(&ir).unwrap();
    let log = db.change_log_read(0, 10, None).unwrap().entries;
    assert_eq!(
        log.iter().map(|e| e.op).collect::<Vec<_>>(),
        [LogOp::Insert, LogOp::Delete, LogOp::Insert]
    );
    assert_eq!(db.undo_state().undo_depth, 1);
    assert_eq!(db.undo_state().redo_depth, 0);
}

#[test]
fn writes_without_undo_keep_both_stacks() {
    let db = db_with_undo(UndoOptions::default());
    let ir = schema();
    let notes = Collection::new(&db, &ir, "notes").unwrap();
    notes.insert(&note("a", "A")).unwrap();
    db.undo(&ir).unwrap();
    db.write_without_undo(|tx| notes.insert_in_tx(tx, &note("z", "Z")))
        .unwrap();
    assert_eq!(
        db.undo_state(),
        UndoState {
            can_undo: false,
            can_redo: true,
            undo_depth: 0,
            redo_depth: 1
        }
    );
    assert!(applied(&db.redo(&ir).unwrap()));
}

#[test]
fn clear_undo_discards_history() {
    let db = db_with_undo(UndoOptions::default());
    let ir = schema();
    let notes = Collection::new(&db, &ir, "notes").unwrap();
    notes.insert(&note("a", "A")).unwrap();
    notes.insert(&note("b", "B")).unwrap();
    db.undo(&ir).unwrap();
    db.clear_undo();
    assert_eq!(db.undo_state(), UndoState::default());
    assert_eq!(db.undo(&ir).unwrap(), UndoOutcome::Empty);
}
