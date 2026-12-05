//! The persistent change log: captured in the commit path, written in the
//! same write transaction as the change.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};

use nookdb_core::collection::Collection;
use nookdb_core::schema::ir::SchemaIr;
use nookdb_core::timestamps::Clock;
use nookdb_core::{
    backup_to_path, restore_from_path, ChangeLogOptions, Database, LogEntry, LogOp, NookError,
    RestoreOptions, WriteTx,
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
            {"name":"id","type":"id"},{"name":"name","type":"string"}],"indexes":[]}
        }"#,
    )
    .unwrap()
}

fn logged_db() -> Database {
    let db = Database::open_in_memory().unwrap();
    db.enable_change_log(ChangeLogOptions::default()).unwrap();
    db
}

fn all(db: &Database) -> Vec<LogEntry> {
    db.change_log_read(0, usize::MAX, None).unwrap().entries
}

fn parse(bytes: &[u8]) -> Value {
    serde_json::from_slice(bytes).unwrap()
}

/// The entry's before-image, parsed.
fn before(e: &LogEntry) -> Option<Value> {
    e.before.as_deref().map(parse)
}

/// The entry's after-image, parsed.
fn after(e: &LogEntry) -> Option<Value> {
    e.after.as_deref().map(parse)
}

fn note(id: &str, title: &str) -> Value {
    json!({"id": id, "title": title, "slug": id})
}

#[test]
fn the_log_is_off_by_default() {
    let db = Database::open_in_memory().unwrap();
    let ir = schema();
    Collection::new(&db, &ir, "notes")
        .unwrap()
        .insert(&note("a", "A"))
        .unwrap();
    assert!(!db.change_log_enabled());
    let page = db.change_log_read(0, 10, None).unwrap();
    assert_eq!(page.entries.len(), 0);
    assert_eq!(page.head, 0);
}

#[test]
fn insert_update_delete_are_logged_with_before_and_after() {
    let db = logged_db();
    let ir = schema();
    let notes = Collection::new(&db, &ir, "notes").unwrap();
    notes.insert(&note("a", "A")).unwrap();
    notes
        .update(&json!({"id": "a"}), &json!({"$set": {"title": "B"}}))
        .unwrap();
    notes.delete(&json!({"id": "a"})).unwrap();

    let log = all(&db);
    let ops: Vec<LogOp> = log.iter().map(|e| e.op).collect();
    assert_eq!(ops, [LogOp::Insert, LogOp::Update, LogOp::Delete]);
    assert_eq!(log.iter().map(|e| e.seq).collect::<Vec<_>>(), [1, 2, 3]);
    assert!(log.iter().all(|e| e.collection == "notes" && e.id == b"a"));
    assert_eq!(before(&log[0]), None);
    assert_eq!(after(&log[0]), Some(note("a", "A")));
    assert_eq!(before(&log[1]), Some(note("a", "A")));
    assert_eq!(after(&log[1]), Some(note("a", "B")));
    assert_eq!(before(&log[2]), Some(note("a", "B")));
    assert_eq!(after(&log[2]), None);
}

#[test]
fn one_commit_shares_a_tx_and_seqs_increase_across_commits() {
    let db = logged_db();
    let ir = schema();
    let notes = Collection::new(&db, &ir, "notes").unwrap();
    notes
        .insert_many(&[note("a", "A"), note("b", "B"), note("c", "C")])
        .unwrap();
    notes.insert(&note("d", "D")).unwrap();
    let log = all(&db);
    assert_eq!(log.iter().map(|e| e.seq).collect::<Vec<_>>(), [1, 2, 3, 4]);
    assert_eq!(log.iter().map(|e| e.tx).collect::<Vec<_>>(), [1, 1, 1, 4]);
    assert_eq!(db.change_log_head().unwrap(), 4);
}

#[test]
fn net_changes_only_a_document_written_twice_is_one_entry() {
    let db = logged_db();
    let ir = schema();
    let notes = Collection::new(&db, &ir, "notes").unwrap();
    db.write(|tx| {
        notes.insert_in_tx(tx, &note("a", "A"))?;
        notes.update_in_tx(tx, &json!({"id": "a"}), &json!({"$set": {"title": "B"}}))?;
        // Created and deleted in the same commit: no net change.
        notes.insert_in_tx(tx, &note("tmp", "T"))?;
        notes.delete_in_tx(tx, &json!({"id": "tmp"}))?;
        Ok(())
    })
    .unwrap();
    let log = all(&db);
    assert_eq!(log.len(), 1);
    assert_eq!(log[0].op, LogOp::Insert);
    assert_eq!(after(&log[0]), Some(note("a", "B")));
}

#[test]
fn an_update_that_changes_nothing_is_not_logged() {
    let db = logged_db();
    let ir = schema();
    let notes = Collection::new(&db, &ir, "notes").unwrap();
    notes.insert(&note("a", "A")).unwrap();
    notes
        .update(&json!({"id": "a"}), &json!({"$set": {"title": "A"}}))
        .unwrap();
    assert_eq!(all(&db).len(), 1);
}

#[test]
fn a_rolled_back_write_logs_nothing_and_burns_no_seq() {
    let db = logged_db();
    let ir = schema();
    let notes = Collection::new(&db, &ir, "notes").unwrap();
    notes.insert(&note("a", "A")).unwrap();
    // Unique slug collision: the whole batch rolls back.
    let err = notes
        .insert_many(&[
            note("b", "B"),
            json!({"id": "c", "title": "C", "slug": "a"}),
        ])
        .unwrap_err();
    assert!(matches!(err, NookError::Conflict { .. }));
    let _ = db.write(|tx| -> Result<(), NookError> {
        notes.insert_in_tx(tx, &note("z", "Z"))?;
        Err(NookError::Transaction {
            msg: "abort".into(),
        })
    });
    notes.insert(&note("d", "D")).unwrap();
    let seqs: Vec<u64> = all(&db).iter().map(|e| e.seq).collect();
    assert_eq!(seqs, [1, 2]);
}

/// Records, on each commit, whether document "a" and a log entry exist.
struct Check(
    std::sync::Weak<Database>,
    std::sync::Mutex<Vec<(bool, u64)>>,
);
impl nookdb_core::CommitObserver for Check {
    fn on_commit(&self, _ev: &nookdb_core::CommitEvent) {
        let db = self.0.upgrade().unwrap();
        let has_doc = db.read(|tx| tx.get("notes", b"a")).unwrap().is_some();
        self.1
            .lock()
            .unwrap()
            .push((has_doc, db.change_log_head().unwrap()));
    }
}

#[test]
fn the_entry_is_written_in_the_same_transaction_as_the_change() {
    // A commit observer runs after the commit: by then both the document
    // and its entry are visible, never one without the other.
    let db = Arc::new(logged_db());
    let ir = schema();
    let check = Arc::new(Check(
        Arc::downgrade(&db),
        std::sync::Mutex::new(Vec::new()),
    ));
    let _h = db.add_observer(check.clone());
    Collection::new(&db, &ir, "notes")
        .unwrap()
        .insert(&note("a", "A"))
        .unwrap();
    assert_eq!(*check.1.lock().unwrap(), [(true, 1)]);
}

#[test]
fn an_overlay_commit_is_logged_once() {
    let db = logged_db();
    let ir = schema();
    let notes = Collection::new(&db, &ir, "notes").unwrap();
    let mut o = db.begin_overlay().unwrap();
    o.apply(|tx| notes.insert_in_tx(tx, &note("a", "A")))
        .unwrap();
    o.apply(|tx| notes.insert_in_tx(tx, &note("b", "B")))
        .unwrap();
    o.apply(|tx| {
        notes
            .update_in_tx(tx, &json!({"id": "a"}), &json!({"$set": {"title": "A2"}}))
            .map(|_| ())
    })
    .unwrap();
    db.commit_overlay(Some(o), |_| panic!("current overlay is not replayed"))
        .unwrap();
    let log = all(&db);
    assert_eq!(log.len(), 2);
    assert_eq!(log[0].tx, log[1].tx);
    assert_eq!(after(&log[0]), Some(note("a", "A2")));
}

#[test]
fn a_replayed_overlay_commit_is_logged_once() {
    let db = logged_db();
    let ir = schema();
    let notes = Collection::new(&db, &ir, "notes").unwrap();
    let mut o = db.begin_overlay().unwrap();
    o.apply(|tx| notes.insert_in_tx(tx, &note("a", "A")))
        .unwrap();
    // Another writer commits: the overlay goes stale and is replayed.
    Collection::new(&db, &ir, "tags")
        .unwrap()
        .insert(&json!({"id": "t", "name": "x"}))
        .unwrap();
    db.commit_overlay(Some(o), |tx: &mut WriteTx<'_>| {
        notes.insert_in_tx(tx, &note("a", "A"))
    })
    .unwrap();
    let log = all(&db);
    assert_eq!(
        log.iter()
            .map(|e| e.collection.as_str())
            .collect::<Vec<_>>(),
        ["tags", "notes"]
    );
}

#[test]
fn reading_pages_and_filtering_by_collection() {
    let db = logged_db();
    let ir = schema();
    let notes = Collection::new(&db, &ir, "notes").unwrap();
    let tags = Collection::new(&db, &ir, "tags").unwrap();
    notes.insert(&note("a", "A")).unwrap();
    tags.insert(&json!({"id": "t1", "name": "x"})).unwrap();
    notes.insert(&note("b", "B")).unwrap();
    tags.insert(&json!({"id": "t2", "name": "y"})).unwrap();

    let p1 = db.change_log_read(0, 2, None).unwrap();
    assert_eq!(p1.entries.iter().map(|e| e.seq).collect::<Vec<_>>(), [1, 2]);
    assert_eq!((p1.head, p1.oldest, p1.next), (4, 1, 2));
    let p2 = db.change_log_read(p1.next, 2, None).unwrap();
    assert_eq!(p2.entries.iter().map(|e| e.seq).collect::<Vec<_>>(), [3, 4]);
    let p3 = db.change_log_read(4, 2, None).unwrap();
    assert_eq!(p3.entries.len(), 0);
    assert_eq!(p3.next, 4);

    let only_tags = ["tags".to_string()];
    let t = db.change_log_read(0, 1, Some(&only_tags)).unwrap();
    assert_eq!(t.entries.iter().map(|e| e.seq).collect::<Vec<_>>(), [2]);
    assert_eq!(t.next, 2);
    let t = db.change_log_read(2, 10, Some(&only_tags)).unwrap();
    assert_eq!(t.entries.iter().map(|e| e.seq).collect::<Vec<_>>(), [4]);
    // Filtered reads move the cursor past entries they skip.
    let none = db.change_log_read(4, 10, Some(&only_tags)).unwrap();
    assert_eq!(none.next, 4);
}

#[test]
fn max_entries_keeps_the_newest_and_seqs_are_never_reused() {
    let db = Database::open_in_memory().unwrap();
    db.enable_change_log(ChangeLogOptions {
        max_entries: Some(3),
        ..ChangeLogOptions::default()
    })
    .unwrap();
    let ir = schema();
    let notes = Collection::new(&db, &ir, "notes").unwrap();
    for i in 0..10 {
        notes.insert(&note(&format!("n{i}"), "x")).unwrap();
    }
    let page = db.change_log_read(0, 100, None).unwrap();
    assert_eq!(
        page.entries.iter().map(|e| e.seq).collect::<Vec<_>>(),
        [8, 9, 10]
    );
    assert_eq!((page.head, page.oldest), (10, 8));
}

#[test]
fn max_age_drops_old_entries_at_commit_time() {
    let now = Arc::new(AtomicU64::new(1_000_000));
    let n = Arc::clone(&now);
    let clock =
        Clock::from_fn(move || UNIX_EPOCH + Duration::from_millis(n.load(Ordering::SeqCst)));
    let db = Database::open_in_memory().unwrap();
    db.enable_change_log(ChangeLogOptions {
        max_age: Some(Duration::from_secs(60)),
        clock,
        ..ChangeLogOptions::default()
    })
    .unwrap();
    let ir = schema();
    let notes = Collection::new(&db, &ir, "notes").unwrap();
    notes.insert(&note("a", "A")).unwrap();
    notes.insert(&note("b", "B")).unwrap();
    assert_eq!(all(&db)[0].at_ms, 1_000_000);
    now.fetch_add(61_000, Ordering::SeqCst);
    notes.insert(&note("c", "C")).unwrap();
    let log = all(&db);
    assert_eq!(log.iter().map(|e| e.seq).collect::<Vec<_>>(), [3]);
}

#[test]
fn trimming_per_commit_is_bounded_and_enabling_trims_fully() {
    let now = Arc::new(AtomicU64::new(1_000_000));
    let n = Arc::clone(&now);
    let clock =
        Clock::from_fn(move || UNIX_EPOCH + Duration::from_millis(n.load(Ordering::SeqCst)));
    let opts = ChangeLogOptions {
        max_age: Some(Duration::from_secs(60)),
        clock,
        ..ChangeLogOptions::default()
    };
    let db = Database::open_in_memory().unwrap();
    db.enable_change_log(opts.clone()).unwrap();
    let ir = schema();
    let notes = Collection::new(&db, &ir, "notes").unwrap();
    let docs: Vec<Value> = (0..500).map(|i| note(&format!("n{i}"), "x")).collect();
    notes.insert_many(&docs).unwrap();
    now.fetch_add(61_000, Ordering::SeqCst);
    // 500 entries expired; one commit appending 1 entry deletes at most
    // 1 + TRIM_SLACK of them.
    notes.insert(&note("late", "x")).unwrap();
    let left = all(&db).len();
    assert_eq!(left, 501 - 1 - nookdb_core::changelog::TRIM_SLACK);
    // Enabling (as at open) trims everything that is due at once.
    db.enable_change_log(opts).unwrap();
    assert_eq!(all(&db).iter().map(|e| e.seq).collect::<Vec<_>>(), [501]);
}

#[test]
fn the_log_persists_and_seq_continues_after_reopening() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("t.db");
    let ir = schema();
    {
        let db = Database::open(&path).unwrap();
        db.enable_change_log(ChangeLogOptions::default()).unwrap();
        Collection::new(&db, &ir, "notes")
            .unwrap()
            .insert(&note("a", "A"))
            .unwrap();
    }
    let db = Database::open(&path).unwrap();
    db.enable_change_log(ChangeLogOptions::default()).unwrap();
    Collection::new(&db, &ir, "notes")
        .unwrap()
        .insert(&note("b", "B"))
        .unwrap();
    assert_eq!(all(&db).iter().map(|e| e.seq).collect::<Vec<_>>(), [1, 2]);
}

#[test]
fn writes_made_while_the_log_was_off_invalidate_retained_entries() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("t.db");
    let ir = schema();
    {
        let db = Database::open(&path).unwrap();
        db.enable_change_log(ChangeLogOptions::default()).unwrap();
        Collection::new(&db, &ir, "notes")
            .unwrap()
            .insert(&note("a", "A"))
            .unwrap();
    }
    {
        // Opened without the log: this write is not recorded.
        let db = Database::open(&path).unwrap();
        Collection::new(&db, &ir, "notes")
            .unwrap()
            .insert(&note("b", "B"))
            .unwrap();
    }
    let db = Database::open(&path).unwrap();
    db.enable_change_log(ChangeLogOptions::default()).unwrap();
    let page = db.change_log_read(0, 10, None).unwrap();
    assert_eq!(page.entries.len(), 0);
    // A reader at seq 0 sees that entries before `oldest` are gone.
    assert_eq!((page.head, page.oldest), (1, 2));
    Collection::new(&db, &ir, "notes")
        .unwrap()
        .insert(&note("c", "C"))
        .unwrap();
    assert_eq!(all(&db).iter().map(|e| e.seq).collect::<Vec<_>>(), [2]);
}

#[test]
fn reopening_without_writes_keeps_the_log() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("t.db");
    let ir = schema();
    {
        let db = Database::open(&path).unwrap();
        db.enable_change_log(ChangeLogOptions::default()).unwrap();
        Collection::new(&db, &ir, "notes")
            .unwrap()
            .insert(&note("a", "A"))
            .unwrap();
    }
    drop(Database::open(&path).unwrap());
    let db = Database::open(&path).unwrap();
    db.enable_change_log(ChangeLogOptions::default()).unwrap();
    assert_eq!(all(&db).len(), 1);
}

#[test]
fn restore_keeps_the_log_and_appends_a_reset_per_collection() {
    let dir = tempfile::tempdir().unwrap();
    let ir = schema();
    let source = Database::open_in_memory().unwrap();
    Collection::new(&source, &ir, "notes")
        .unwrap()
        .insert(&note("x", "X"))
        .unwrap();
    let bk = dir.path().join("b.nbkp");
    backup_to_path(&source, &bk, None).unwrap();

    let db = logged_db();
    Collection::new(&db, &ir, "tags")
        .unwrap()
        .insert(&json!({"id": "t", "name": "x"}))
        .unwrap();
    restore_from_path(
        &db,
        &bk,
        RestoreOptions {
            allow_overwrite: true,
            ..RestoreOptions::default()
        },
    )
    .unwrap();
    let log = all(&db);
    let summary: Vec<(u64, &str, LogOp)> = log
        .iter()
        .map(|e| (e.seq, e.collection.as_str(), e.op))
        .collect();
    assert_eq!(
        summary,
        [
            (1, "tags", LogOp::Insert),
            // Cleared first (tags), then restored (notes).
            (2, "tags", LogOp::Reset),
            (3, "notes", LogOp::Reset),
        ]
    );
    assert!(log[1].id.is_empty() && log[1].before.is_none() && log[1].after.is_none());
}

#[test]
fn the_migration_ledger_is_never_logged() {
    let db = logged_db();
    nookdb_core::migrate::Runner::new(&db).run(&[1]).unwrap();
    assert_eq!(all(&db).len(), 0);
}

#[test]
fn building_an_index_is_not_logged_as_a_reset() {
    let db = logged_db();
    let plain = SchemaIr::compile(
        r#"{"notes":{"idField":"id","fields":[
            {"name":"id","type":"id"},{"name":"title","type":"string"},
            {"name":"slug","type":"string"}],"indexes":[]}}"#,
    )
    .unwrap();
    Collection::new(&db, &plain, "notes")
        .unwrap()
        .insert(&note("a", "A"))
        .unwrap();
    // The full schema declares a unique index on slug: opening with it
    // builds the index over the stored documents.
    nookdb_core::index::sync_indexes(&db, &schema()).unwrap();
    assert_eq!(
        all(&db).iter().map(|e| e.op).collect::<Vec<_>>(),
        [LogOp::Insert]
    );
}
