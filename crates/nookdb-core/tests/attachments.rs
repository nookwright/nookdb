//! File attachments: chunked, deduplicated content storage with reference
//! counts kept by every write, size and type limits, transactions, undo,
//! backup and restore.

use std::collections::BTreeMap;

use nookdb_core::attachments::{DEFAULT_CHUNK_SIZE, DEFAULT_MAX_ATTACHMENT_SIZE};
use nookdb_core::collection::Collection;
use nookdb_core::schema::ir::SchemaIr;
use nookdb_core::{
    backup_to_path, read_backup, restore_from_path, write_backup, AttachmentInput, AttachmentMeta,
    Database, NookErrorKind, RestoreOptions, UndoOptions, UndoOutcome,
};
use serde_json::{json, Value};

const SCHEMA: &str = r#"{
  "users":{"idField":"id","fields":[{"name":"id","type":"id"},{"name":"name","type":"string"}]},
  "notes":{"idField":"id","fields":[
    {"name":"id","type":"id"},
    {"name":"title","type":"string"},
    {"name":"photo","type":"attachment","optional":true,"nullable":true},
    {"name":"doc","type":"attachment","optional":true,
     "maxSize":16,"accept":["text/*","application/pdf"]},
    {"name":"ownerId","type":"ref","optional":true,
     "ref":{"collection":"users","onDelete":"cascade"}}]}
}"#;

fn setup() -> (Database, SchemaIr) {
    (
        Database::open_in_memory().unwrap(),
        SchemaIr::compile(SCHEMA).unwrap(),
    )
}

fn notes<'a>(db: &'a Database, ir: &'a SchemaIr) -> Collection<'a> {
    Collection::new(db, ir, "notes").unwrap()
}

fn input(name: &str, mime: &str) -> AttachmentInput {
    AttachmentInput {
        name: name.to_string(),
        mime: Some(mime.to_string()),
        id: None,
    }
}

fn png() -> AttachmentInput {
    input("a.png", "image/png")
}

/// Deterministic bytes of length `n`, distinct per `seed`.
fn bytes(n: usize, seed: u8) -> Vec<u8> {
    (0..n)
        .map(|i| u8::try_from(i % 251).unwrap() ^ seed)
        .collect()
}

fn insert_note(c: &Collection<'_>, id: &str) {
    c.insert(&json!({"id": id, "title": id})).unwrap();
}

/// `sha256 -> refs` of every stored content.
fn refs(db: &Database) -> BTreeMap<String, u64> {
    db.attachment_contents()
        .unwrap()
        .into_iter()
        .map(|c| (c.sha256, c.refs))
        .collect()
}

/// Number of contents stored.
fn stored(db: &Database) -> usize {
    db.attachment_contents().unwrap().len()
}

fn kind<T: std::fmt::Debug>(r: Result<T, nookdb_core::NookError>) -> NookErrorKind {
    r.unwrap_err().kind()
}

// ── chunking ────────────────────────────────────────────────────────────────

#[test]
fn content_round_trips_across_chunk_boundaries() {
    let (db, ir) = setup();
    let c = notes(&db, &ir);
    insert_note(&c, "n");
    let sizes = [
        0,
        1,
        DEFAULT_CHUNK_SIZE - 1,
        DEFAULT_CHUNK_SIZE,
        DEFAULT_CHUNK_SIZE + 1,
        3 * DEFAULT_CHUNK_SIZE + DEFAULT_CHUNK_SIZE / 2,
    ];
    for (i, n) in sizes.into_iter().enumerate() {
        let data = bytes(n, u8::try_from(i).unwrap());
        let meta = c.put_attachment("n", "photo", &data, &png()).unwrap();
        assert_eq!(meta.size, n as u64);
        assert_eq!(meta.mime, "image/png");
        assert_eq!(meta.name, "a.png");
        let (got_meta, got) = c.get_attachment("n", "photo").unwrap().unwrap();
        assert_eq!(got_meta, meta);
        assert_eq!(got, data, "size {n}");

        let info = c.attachment_info("n", "photo").unwrap().unwrap();
        assert_eq!(
            info.chunks as usize,
            n.div_ceil(DEFAULT_CHUNK_SIZE),
            "size {n}"
        );
        let mut streamed = Vec::new();
        for idx in 0..info.chunks {
            let chunk = db
                .read_attachment_chunk(&meta.sha256, idx)
                .unwrap()
                .unwrap();
            assert!(chunk.len() <= DEFAULT_CHUNK_SIZE);
            streamed.extend(chunk);
        }
        assert!(db
            .read_attachment_chunk(&meta.sha256, info.chunks)
            .unwrap()
            .is_none());
        assert_eq!(streamed, data, "size {n}");
        // The previous content was released and reclaimed.
        assert_eq!(db.attachment_contents().unwrap().len(), 1);
    }
}

#[test]
fn metadata_is_stored_in_the_document() {
    let (db, ir) = setup();
    let c = notes(&db, &ir);
    insert_note(&c, "n");
    let meta = c.put_attachment("n", "photo", b"abc", &png()).unwrap();
    assert_eq!(
        meta.sha256,
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    assert_eq!(meta.id.len(), 32);
    let doc = c.find_one(&json!({"id":"n"})).unwrap().unwrap();
    assert_eq!(doc["photo"], meta.to_json());
    assert_eq!(AttachmentMeta::from_value(&doc["photo"]), Some(meta));
}

#[test]
fn reads_of_missing_documents_and_empty_fields_are_none() {
    let (db, ir) = setup();
    let c = notes(&db, &ir);
    insert_note(&c, "n");
    assert!(c.get_attachment("n", "photo").unwrap().is_none());
    assert!(c.get_attachment("ghost", "photo").unwrap().is_none());
    assert!(c.attachment_info("n", "photo").unwrap().is_none());
    assert!(!c.remove_attachment("n", "photo").unwrap());
}

// ── dedup and reference counts ──────────────────────────────────────────────

#[test]
fn identical_content_is_stored_once_and_counted() {
    let (db, ir) = setup();
    let c = notes(&db, &ir);
    for id in ["a", "b"] {
        insert_note(&c, id);
    }
    let data = bytes(DEFAULT_CHUNK_SIZE + 10, 1);
    let ma = c.put_attachment("a", "photo", &data, &png()).unwrap();
    let mb = c.put_attachment("b", "photo", &data, &png()).unwrap();
    assert_eq!(ma.sha256, mb.sha256);
    assert_ne!(ma.id, mb.id, "every put gets its own id");
    let contents = db.attachment_contents().unwrap();
    assert_eq!(contents.len(), 1);
    assert_eq!((contents[0].refs, contents[0].chunks), (2, 2));

    // Removing one keeps the content for the other.
    assert!(c.remove_attachment("a", "photo").unwrap());
    assert_eq!(refs(&db).into_values().collect::<Vec<_>>(), vec![1]);
    assert_eq!(c.get_attachment("b", "photo").unwrap().unwrap().1, data);
    assert!(c.get_attachment("a", "photo").unwrap().is_none());
    // A nullable field is set to null.
    let a = c.find_one(&json!({"id":"a"})).unwrap().unwrap();
    assert_eq!(a["photo"], Value::Null);

    assert!(c.remove_attachment("b", "photo").unwrap());
    assert_eq!(stored(&db), 0);
}

#[test]
fn replacing_an_attachment_releases_the_old_content() {
    let (db, ir) = setup();
    let c = notes(&db, &ir);
    insert_note(&c, "n");
    let first = c.put_attachment("n", "photo", b"one", &png()).unwrap();
    let second = c.put_attachment("n", "photo", b"two", &png()).unwrap();
    assert_eq!(
        refs(&db),
        BTreeMap::from([(second.sha256.clone(), 1)]),
        "{} was reclaimed",
        first.sha256
    );
    // Putting the same content again keeps exactly one reference.
    c.put_attachment("n", "photo", b"two", &png()).unwrap();
    assert_eq!(refs(&db), BTreeMap::from([(second.sha256, 1)]));
}

#[test]
fn deleting_documents_releases_their_attachments() {
    let (db, ir) = setup();
    let c = notes(&db, &ir);
    for id in ["a", "b", "c"] {
        insert_note(&c, id);
        c.put_attachment(id, "photo", id.as_bytes(), &png())
            .unwrap();
    }
    c.put_attachment("a", "doc", b"text", &input("t.txt", "text/plain"))
        .unwrap();
    assert_eq!(db.attachment_contents().unwrap().len(), 4);
    assert_eq!(c.delete(&json!({"id": "a"})).unwrap(), 1);
    assert_eq!(db.attachment_contents().unwrap().len(), 2);
    assert_eq!(c.delete(&json!({})).unwrap(), 2);
    assert_eq!(stored(&db), 0);
}

#[test]
fn a_relation_cascade_releases_attachments_in_the_same_transaction() {
    let (db, ir) = setup();
    let users = Collection::new(&db, &ir, "users").unwrap();
    users.insert(&json!({"id":"u","name":"Ada"})).unwrap();
    let c = notes(&db, &ir);
    c.insert(&json!({"id":"n1","title":"x","ownerId":"u"}))
        .unwrap();
    c.insert(&json!({"id":"n2","title":"y","ownerId":"u"}))
        .unwrap();
    c.put_attachment("n1", "photo", b"shared", &png()).unwrap();
    c.put_attachment("n2", "photo", b"shared", &png()).unwrap();
    assert_eq!(refs(&db).into_values().collect::<Vec<_>>(), vec![2]);
    assert_eq!(users.delete(&json!({"id":"u"})).unwrap(), 1);
    assert_eq!(c.count(&json!({})).unwrap(), 0);
    assert_eq!(stored(&db), 0);
}

#[test]
fn metadata_can_be_copied_but_never_invented() {
    let (db, ir) = setup();
    let c = notes(&db, &ir);
    insert_note(&c, "a");
    let meta = c.put_attachment("a", "photo", b"pic", &png()).unwrap();
    // Copying stored metadata to another document shares the content.
    c.insert(&json!({"id":"b","title":"b","photo": meta.to_json()}))
        .unwrap();
    assert_eq!(refs(&db).into_values().collect::<Vec<_>>(), vec![2]);
    insert_note(&c, "c");
    c.update(
        &json!({"id":"c"}),
        &json!({"$set": {"photo": meta.to_json()}}),
    )
    .unwrap();
    assert_eq!(refs(&db).into_values().collect::<Vec<_>>(), vec![3]);

    // Metadata naming content that is not stored is refused.
    let mut forged = meta.to_json();
    forged["sha256"] = json!("0".repeat(64));
    let e = c
        .insert(&json!({"id":"d","title":"d","photo": forged}))
        .unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::InvalidArg, "{e}");
    assert!(e.to_string().contains("not stored"), "{e}");
    // ...and so is a wrong size.
    let mut wrong = meta.to_json();
    wrong["size"] = json!(99);
    assert_eq!(
        kind(c.update(&json!({"id":"c"}), &json!({"$set": {"photo": wrong}}))),
        NookErrorKind::InvalidArg
    );
    // ...and a malformed value.
    assert_eq!(
        kind(c.insert(&json!({"id":"e","title":"e","photo": {"sha256": meta.sha256}}))),
        NookErrorKind::Schema
    );
    assert_eq!(refs(&db).into_values().collect::<Vec<_>>(), vec![3]);
}

#[test]
fn upsert_replacement_keeps_counts_exact() {
    let (db, ir) = setup();
    let c = notes(&db, &ir);
    insert_note(&c, "a");
    let meta = c.put_attachment("a", "photo", b"pic", &png()).unwrap();
    // Replace with the same metadata: one reference.
    c.upsert(&json!({"id":"a","title":"again","photo": meta.to_json()}))
        .unwrap();
    assert_eq!(refs(&db).into_values().collect::<Vec<_>>(), vec![1]);
    // Replace without it: released.
    c.upsert(&json!({"id":"a","title":"none"})).unwrap();
    assert_eq!(stored(&db), 0);
}

// ── transactions ────────────────────────────────────────────────────────────

#[test]
fn a_rolled_back_transaction_leaves_no_content_behind() {
    let (db, ir) = setup();
    let c = notes(&db, &ir);
    insert_note(&c, "n");
    let r = db.write(|tx| {
        c.put_attachment_in_tx(tx, "n", "photo", &bytes(3 * DEFAULT_CHUNK_SIZE, 2), &png())?;
        Err::<(), _>(nookdb_core::NookError::Transaction {
            msg: "abort".into(),
        })
    });
    assert!(r.is_err());
    assert_eq!(stored(&db), 0);
    assert_eq!(c.count(&json!({})).unwrap(), 1);
    assert!(c.get_attachment("n", "photo").unwrap().is_none());

    // A failed put in a transaction that goes on writes nothing either.
    let e = db
        .write(|tx| {
            c.put_attachment_in_tx(tx, "ghost", "photo", b"x", &png())
                .map(|_| ())
        })
        .unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::InvalidArg);
    assert_eq!(stored(&db), 0);
}

#[test]
fn several_attachment_ops_commit_together() {
    let (db, ir) = setup();
    let c = notes(&db, &ir);
    db.write(|tx| {
        c.insert_in_tx(tx, &json!({"id":"n","title":"t"}))?;
        c.put_attachment_in_tx(tx, "n", "photo", b"first", &png())?;
        c.put_attachment_in_tx(tx, "n", "photo", b"second", &png())?;
        let (meta, data) = c.get_attachment_in_tx(tx, "n", "photo")?.unwrap();
        assert_eq!((meta.size, data.as_slice()), (6, &b"second"[..]));
        // Delete and re-insert inside the transaction keeps the content.
        c.delete_in_tx(tx, &json!({"id":"n"}))?;
        c.insert_in_tx(tx, &json!({"id":"n","title":"t","photo": meta.to_json()}))
    })
    .unwrap();
    assert_eq!(
        c.get_attachment("n", "photo").unwrap().unwrap().1,
        b"second"
    );
    assert_eq!(refs(&db).into_values().collect::<Vec<_>>(), vec![1]);
}

#[test]
fn an_overlay_buffers_content_until_commit() {
    let (db, ir) = setup();
    let c = notes(&db, &ir);
    insert_note(&c, "n");
    let input = AttachmentInput {
        id: Some("fixed".into()),
        ..png()
    };
    let mut overlay = db.begin_overlay().unwrap();
    let meta = overlay
        .apply(|tx| c.put_attachment_in_tx(tx, "n", "photo", b"buffered", &input))
        .unwrap();
    assert_eq!(meta.id, "fixed");
    assert_eq!(stored(&db), 0, "not committed");
    db.commit_overlay(Some(overlay), |_| unreachable!())
        .unwrap();
    assert_eq!(c.get_attachment("n", "photo").unwrap().unwrap().0, meta);

    // A dropped overlay writes nothing.
    let mut dropped = db.begin_overlay().unwrap();
    dropped
        .apply(|tx| c.put_attachment_in_tx(tx, "n", "photo", b"never", &png()))
        .unwrap();
    drop(dropped);
    assert_eq!(db.attachment_contents().unwrap().len(), 1);
}

// ── limits and validation ───────────────────────────────────────────────────

#[test]
fn size_limits_are_enforced() {
    let (db, ir) = setup();
    let c = notes(&db, &ir);
    insert_note(&c, "n");
    assert_eq!(db.max_attachment_size(), DEFAULT_MAX_ATTACHMENT_SIZE);
    db.set_max_attachment_size(8);
    let e = c.put_attachment("n", "photo", &[0; 9], &png()).unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::InvalidArg);
    assert!(e.to_string().contains("attachment too large"), "{e}");
    c.put_attachment("n", "photo", &[0; 8], &png()).unwrap();

    // The field's maxSize (16) applies under a larger global limit.
    db.set_max_attachment_size(1024);
    let txt = input("a.txt", "text/plain");
    c.put_attachment("n", "doc", &[1; 16], &txt).unwrap();
    let e = c.put_attachment("n", "doc", &[1; 17], &txt).unwrap_err();
    assert!(e.to_string().contains("16-byte limit of notes.doc"), "{e}");
}

#[test]
fn accept_and_input_are_checked() {
    let (db, ir) = setup();
    let c = notes(&db, &ir);
    insert_note(&c, "n");
    let e = c.put_attachment("n", "doc", b"x", &png()).unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::InvalidArg);
    assert!(e.to_string().contains("does not accept"), "{e}");
    c.put_attachment("n", "doc", b"x", &input("a.pdf", "Application/PDF"))
        .unwrap();
    assert_eq!(
        c.get_attachment("n", "doc").unwrap().unwrap().0.mime,
        "application/pdf"
    );
    assert_eq!(
        kind(c.put_attachment("n", "photo", b"x", &input("a", "not a mime"))),
        NookErrorKind::InvalidArg
    );
    assert_eq!(
        kind(c.put_attachment("n", "photo", b"x", &input("bad\nname", "image/png"))),
        NookErrorKind::InvalidArg
    );
    // Default MIME type.
    let meta = c
        .put_attachment("n", "photo", b"x", &AttachmentInput::default())
        .unwrap();
    assert_eq!(meta.mime, "application/octet-stream");
    // Not an attachment field / missing document.
    assert_eq!(
        kind(c.put_attachment("n", "title", b"x", &png())),
        NookErrorKind::Schema
    );
    assert_eq!(
        kind(c.put_attachment("ghost", "photo", b"x", &png())),
        NookErrorKind::InvalidArg
    );
    assert_eq!(kind(c.get_attachment("n", "title")), NookErrorKind::Schema);
    // An optional, non-nullable field is removed from the document.
    assert!(c.remove_attachment("n", "doc").unwrap());
    let doc = c.find_one(&json!({"id":"n"})).unwrap().unwrap();
    assert!(doc.get("doc").is_none());
}

#[test]
fn schema_rules_for_attachment_fields() {
    let compile = |field: &str| {
        SchemaIr::compile(&format!(
            r#"{{"c":{{"idField":"id","fields":[{{"name":"id","type":"id"}},{field}]}}}}"#
        ))
    };
    let err = |field: &str| {
        let e = compile(field).unwrap_err();
        assert_eq!(e.kind(), NookErrorKind::Schema, "{e}");
        e.to_string()
    };
    assert!(err(r#"{"name":"f","type":"attachment"}"#).contains("must be optional or nullable"));
    assert!(
        err(r#"{"name":"f","type":"array","items":{"name":"__item__","type":"attachment"}}"#)
            .contains("cannot be array items")
    );
    assert!(
        err(r#"{"name":"f","type":"attachment","optional":true,"accept":["image"]}"#)
            .contains("invalid accept pattern")
    );
    assert!(err(r#"{"name":"f","type":"string","maxSize":3}"#).contains("attachment fields only"));
    compile(r#"{"name":"f","type":"attachment","nullable":true,"accept":["*/*"],"maxSize":0}"#)
        .unwrap();
    let e = SchemaIr::compile(
        r#"{"c":{"idField":"id","fields":[{"name":"id","type":"id"},
           {"name":"f","type":"attachment","optional":true}],
           "indexes":[{"field":"f","unique":false}]}}"#,
    )
    .unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Schema);
}

#[test]
fn schema_hash_changes_with_attachment_rules_only_for_attachment_fields() {
    let hash = |extra: &str| {
        SchemaIr::compile(&format!(
            r#"{{"c":{{"idField":"id","fields":[{{"name":"id","type":"id"}},
               {{"name":"f","type":"attachment","optional":true{extra}}}]}}}}"#
        ))
        .unwrap()
        .schema_hash()
    };
    assert_ne!(hash(""), hash(r#","maxSize":10"#));
    assert_ne!(hash(""), hash(r#","accept":["image/*"]"#));
    assert_eq!(hash(r#","maxSize":10"#), hash(r#","maxSize":10"#));
}

// ── undo ────────────────────────────────────────────────────────────────────

#[test]
fn undo_restores_previous_metadata_and_content() {
    let (db, ir) = setup();
    db.enable_undo(UndoOptions::default());
    let c = notes(&db, &ir);
    insert_note(&c, "n");
    let a = c
        .put_attachment("n", "photo", b"version a", &png())
        .unwrap();
    let b = c
        .put_attachment("n", "photo", b"version b", &png())
        .unwrap();
    // Both kept: the undo history can bring `a` back.
    assert_eq!(db.attachment_contents().unwrap().len(), 2);

    assert!(matches!(db.undo(&ir).unwrap(), UndoOutcome::Applied { .. }));
    let (meta, data) = c.get_attachment("n", "photo").unwrap().unwrap();
    assert_eq!((meta, data.as_slice()), (a.clone(), &b"version a"[..]));
    assert!(matches!(db.redo(&ir).unwrap(), UndoOutcome::Applied { .. }));
    assert_eq!(c.get_attachment("n", "photo").unwrap().unwrap().0, b);
    assert!(matches!(db.undo(&ir).unwrap(), UndoOutcome::Applied { .. }));
    assert!(matches!(db.undo(&ir).unwrap(), UndoOutcome::Applied { .. }));
    assert!(c.get_attachment("n", "photo").unwrap().is_none());
    assert_eq!(refs(&db).values().sum::<u64>(), 0);

    // Undo a delete: the document comes back with its attachment.
    assert!(matches!(db.redo(&ir).unwrap(), UndoOutcome::Applied { .. }));
    assert_eq!(c.delete(&json!({"id":"n"})).unwrap(), 1);
    assert!(matches!(db.undo(&ir).unwrap(), UndoOutcome::Applied { .. }));
    assert_eq!(c.get_attachment("n", "photo").unwrap().unwrap().0, a);

    // Once nothing can bring content back, it is reclaimed.
    db.clear_undo();
    c.update(&json!({"id":"n"}), &json!({"title": "x"}))
        .unwrap();
    assert_eq!(refs(&db), BTreeMap::from([(a.sha256, 1)]));
}

#[test]
fn released_content_is_reclaimed_after_its_undo_step_is_dropped() {
    let (db, ir) = setup();
    db.enable_undo(UndoOptions {
        collections: None,
        limit: 1,
    });
    let c = notes(&db, &ir);
    insert_note(&c, "n");
    c.put_attachment("n", "photo", b"old", &png()).unwrap();
    let new = c.put_attachment("n", "photo", b"new", &png()).unwrap();
    assert_eq!(db.attachment_contents().unwrap().len(), 2);
    // The step that released `old` is pushed out by this one ...
    c.update(&json!({"id":"n"}), &json!({"title": "y"}))
        .unwrap();
    // ... and the next commit reclaims it.
    c.update(&json!({"id":"n"}), &json!({"title": "z"}))
        .unwrap();
    assert_eq!(refs(&db), BTreeMap::from([(new.sha256, 1)]));
}

// ── backup / restore ────────────────────────────────────────────────────────

#[test]
fn backup_round_trips_attachments_in_format_2() {
    let (db, ir) = setup();
    let c = notes(&db, &ir);
    insert_note(&c, "a");
    insert_note(&c, "b");
    let big = bytes(2 * DEFAULT_CHUNK_SIZE + 5, 3);
    c.put_attachment("a", "photo", &big, &png()).unwrap();
    c.put_attachment("b", "photo", &big, &png()).unwrap();
    c.put_attachment("b", "doc", b"hello", &input("h.txt", "text/plain"))
        .unwrap();

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("a.nbkp");
    backup_to_path(&db, &path, None).unwrap();
    let raw = std::fs::read(&path).unwrap();
    assert_eq!(&raw[8..10], &2u16.to_be_bytes(), "format version 2");

    let restored = Database::open_in_memory().unwrap();
    restore_from_path(&restored, &path, RestoreOptions::default()).unwrap();
    let rc = notes(&restored, &ir);
    assert_eq!(rc.get_attachment("a", "photo").unwrap().unwrap().1, big);
    assert_eq!(rc.get_attachment("b", "doc").unwrap().unwrap().1, b"hello");
    assert_eq!(refs(&restored), refs(&db));

    // Restoring over a database replaces its attachments too.
    let target = Database::open_in_memory().unwrap();
    let tc = notes(&target, &ir);
    insert_note(&tc, "z");
    tc.put_attachment("z", "photo", b"gone", &png()).unwrap();
    restore_from_path(
        &target,
        &path,
        RestoreOptions {
            allow_overwrite: true,
            ..RestoreOptions::default()
        },
    )
    .unwrap();
    assert_eq!(refs(&target), refs(&db));
    assert!(tc.find_one(&json!({"id":"z"})).unwrap().is_none());
}

#[test]
fn a_database_without_attachments_still_writes_format_1() {
    let (db, ir) = setup();
    insert_note(&notes(&db, &ir), "a");
    let mut buf = Vec::new();
    write_backup(&db, &mut buf, None).unwrap();
    assert_eq!(&buf[8..10], &1u16.to_be_bytes());
    let restored = Database::open_in_memory().unwrap();
    read_backup(&restored, &mut buf.as_slice(), RestoreOptions::default()).unwrap();
    assert_eq!(notes(&restored, &ir).count(&json!({})).unwrap(), 1);
}

#[test]
fn a_format_1_backup_restores_into_a_database_with_stale_content() {
    // Content left in an otherwise empty database is dropped by a restore.
    let (src, ir) = setup();
    insert_note(&notes(&src, &ir), "a");
    let mut v1 = Vec::new();
    write_backup(&src, &mut v1, None).unwrap();

    let (target, _) = setup();
    // With undo on, a deleted document's content is kept for the undo step.
    target.enable_undo(UndoOptions::default());
    let tc = notes(&target, &ir);
    insert_note(&tc, "x");
    tc.put_attachment("x", "photo", b"stale", &png()).unwrap();
    tc.delete(&json!({"id":"x"})).unwrap();
    assert_eq!(target.attachment_contents().unwrap().len(), 1);
    read_backup(&target, &mut v1.as_slice(), RestoreOptions::default()).unwrap();
    assert_eq!(stored(&target), 0);
}

#[test]
fn a_corrupt_attachment_section_is_rejected() {
    let (db, ir) = setup();
    let c = notes(&db, &ir);
    insert_note(&c, "a");
    c.put_attachment("a", "photo", b"pic", &png()).unwrap();
    let mut buf = Vec::new();
    write_backup(&db, &mut buf, None).unwrap();
    let n = buf.len();
    buf[n - 10] ^= 0xff;
    let target = Database::open_in_memory().unwrap();
    let e = read_backup(&target, &mut buf.as_slice(), RestoreOptions::default()).unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Corruption);
    assert_eq!(stored(&target), 0);
}

// ── commit records ──────────────────────────────────────────────────────────

#[test]
fn a_put_is_one_document_update() {
    use nookdb_core::{ChangeOp, CommitEvent, CommitObserver};
    use std::sync::{Arc, Mutex};

    struct Seen(Mutex<Vec<(String, ChangeOp)>>);
    impl CommitObserver for Seen {
        fn on_commit(&self, e: &CommitEvent) {
            let mut seen = self.0.lock().unwrap();
            for c in &e.changes {
                seen.push((String::from_utf8_lossy(&c.doc_id).into_owned(), c.op));
            }
        }
    }
    let (db, ir) = setup();
    let c = notes(&db, &ir);
    insert_note(&c, "n");
    let seen = Arc::new(Seen(Mutex::new(Vec::new())));
    let _h = db.add_observer(seen.clone());
    c.put_attachment("n", "photo", b"x", &png()).unwrap();
    c.remove_attachment("n", "photo").unwrap();
    assert_eq!(
        *seen.0.lock().unwrap(),
        vec![
            ("n".to_string(), ChangeOp::Update),
            ("n".to_string(), ChangeOp::Update)
        ]
    );
}

#[test]
fn the_change_log_records_metadata_not_content() {
    let (db, ir) = setup();
    db.enable_change_log(nookdb_core::ChangeLogOptions::default())
        .unwrap();
    let c = notes(&db, &ir);
    insert_note(&c, "n");
    let content = vec![0xAB_u8; 4096];
    let meta = c.put_attachment("n", "photo", &content, &png()).unwrap();
    let page = db.change_log_read(0, 100, None).unwrap();
    let last = page.entries.last().unwrap();
    assert_eq!(last.op, nookdb_core::LogOp::Update);
    let after: Value = serde_json::from_slice(last.after.as_deref().unwrap()).unwrap();
    assert_eq!(after["photo"], meta.to_json());
    assert!(last.after.as_ref().unwrap().len() < 1024);
}

// ── reference counts under random operations ────────────────────────────────

mod refcounts {
    use super::*;
    use proptest::prelude::*;

    #[derive(Debug, Clone)]
    enum Op {
        Insert(usize),
        Delete(usize),
        Put(usize, usize, usize),
        Remove(usize, usize),
        Copy(usize, usize, usize),
        RolledBackPut(usize, usize),
        DeleteThenReinsertInOneTx(usize),
    }

    const DOCS: usize = 3;
    const FIELDS: [&str; 2] = ["photo", "doc"];
    const CONTENTS: [&[u8]; 3] = [b"", b"alpha", b"beta beta"];

    fn op() -> impl Strategy<Value = Op> {
        prop_oneof![
            (0..DOCS).prop_map(Op::Insert),
            (0..DOCS).prop_map(Op::Delete),
            (0..DOCS, 0..2usize, 0..CONTENTS.len()).prop_map(|(d, f, c)| Op::Put(d, f, c)),
            (0..DOCS, 0..2usize).prop_map(|(d, f)| Op::Remove(d, f)),
            (0..DOCS, 0..DOCS, 0..2usize).prop_map(|(a, b, f)| Op::Copy(a, b, f)),
            (0..DOCS, 0..2usize).prop_map(|(d, f)| Op::RolledBackPut(d, f)),
            (0..DOCS).prop_map(Op::DeleteThenReinsertInOneTx),
        ]
    }

    fn id(d: usize) -> String {
        format!("d{d}")
    }

    fn run(c: &Collection<'_>, db: &Database, op: &Op) {
        let txt = input("f.txt", "text/plain");
        // Errors (missing documents, duplicate inserts) are expected; the
        // invariant must hold whatever happened.
        let _ = match op {
            Op::Insert(d) => c.insert(&json!({"id": id(*d), "title": "t"})),
            Op::Delete(d) => c.delete(&json!({"id": id(*d)})).map(|_| ()),
            Op::Put(d, f, k) => c
                .put_attachment(&id(*d), FIELDS[*f], CONTENTS[*k], &txt)
                .map(|_| ()),
            Op::Remove(d, f) => c.remove_attachment(&id(*d), FIELDS[*f]).map(|_| ()),
            Op::Copy(from, to, field) => c.find_one(&json!({"id": id(*from)})).and_then(|doc| {
                let value = doc.and_then(|found| found.get(FIELDS[*field]).cloned());
                match value {
                    Some(value) if !value.is_null() => c
                        .update(
                            &json!({"id": id(*to)}),
                            &json!({"$set": {FIELDS[*field]: value}}),
                        )
                        .map(|_| ()),
                    _ => Ok(()),
                }
            }),
            Op::RolledBackPut(d, f) => db.write(|tx| {
                c.put_attachment_in_tx(tx, &id(*d), FIELDS[*f], b"rolled back", &txt)?;
                Err::<(), _>(nookdb_core::NookError::Transaction { msg: "x".into() })
            }),
            Op::DeleteThenReinsertInOneTx(d) => db.write(|tx| {
                let Some(doc) = c.find_one_in_tx(
                    tx,
                    &json!({"id": id(*d)}),
                    &nookdb_core::query::QueryOptions::default(),
                )?
                else {
                    return Ok(());
                };
                c.delete_in_tx(tx, &json!({"id": id(*d)}))?;
                c.insert_in_tx(tx, &doc)
            }),
        };
    }

    /// Every stored content is referenced exactly as often as documents
    /// name it, nothing referenced is missing and nothing unreferenced is
    /// kept (undo is off).
    fn check(c: &Collection<'_>, db: &Database) -> Result<(), TestCaseError> {
        let mut expected: BTreeMap<String, u64> = BTreeMap::new();
        for doc in c.find(&json!({})).unwrap() {
            for f in FIELDS {
                if let Some(meta) = doc.get(f).and_then(AttachmentMeta::from_value) {
                    *expected.entry(meta.sha256).or_default() += 1;
                }
            }
        }
        prop_assert_eq!(refs(db), expected);
        for content in db.attachment_contents().unwrap() {
            prop_assert_eq!(
                u64::from(content.chunks),
                content.size.div_ceil(DEFAULT_CHUNK_SIZE as u64)
            );
        }
        Ok(())
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(96))]
        #[test]
        fn counts_match_the_documents(ops in proptest::collection::vec(op(), 1..40)) {
            let (db, ir) = setup();
            let c = notes(&db, &ir);
            for op in &ops {
                run(&c, &db, op);
                check(&c, &db)?;
            }
        }
    }
}
