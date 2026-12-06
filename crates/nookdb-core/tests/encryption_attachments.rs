//! Attachments on encrypted databases: keyed storage ids, sealed chunks,
//! rekey, undo retention, and backups in every combination of encrypted /
//! unencrypted source and target, with and without attachments.

use std::path::Path;

use nookdb_core::attachments::DEFAULT_CHUNK_SIZE;
use nookdb_core::collection::Collection;
use nookdb_core::schema::ir::SchemaIr;
use nookdb_core::{
    read_backup, write_backup, AttachmentInput, Database, EncryptionKey, NookErrorKind,
    RestoreOptions, UndoOptions, UndoOutcome,
};
use redb::{ReadableTable, TableDefinition};
use serde_json::json;

const ATTACHMENTS: TableDefinition<&[u8], &[u8]> = TableDefinition::new("attachments");

const SCHEMA: &str = r#"{
  "notes":{"idField":"id","fields":[
    {"name":"id","type":"id"},
    {"name":"title","type":"string"},
    {"name":"photo","type":"attachment","optional":true,"nullable":true}]}
}"#;

const MARKER: &[u8] = b"SECRETCHUNKMARKER";

fn key(b: u8) -> EncryptionKey {
    EncryptionKey::from_bytes(&[b; 32]).unwrap()
}

fn schema() -> SchemaIr {
    SchemaIr::compile(SCHEMA).unwrap()
}

fn notes<'a>(db: &'a Database, s: &'a SchemaIr) -> Collection<'a> {
    Collection::new(db, s, "notes").unwrap()
}

fn png() -> AttachmentInput {
    AttachmentInput {
        name: "a.png".to_string(),
        mime: Some("image/png".to_string()),
        id: None,
    }
}

/// Content spanning three chunks, holding [`MARKER`] in each.
fn big() -> Vec<u8> {
    let mut data = Vec::with_capacity(2 * DEFAULT_CHUNK_SIZE + 64);
    while data.len() < 2 * DEFAULT_CHUNK_SIZE + 40 {
        data.extend_from_slice(MARKER);
        data.push(u8::try_from(data.len() % 251).unwrap());
    }
    data
}

fn contains(hay: &[u8], needle: &[u8]) -> bool {
    hay.windows(needle.len()).any(|w| w == needle)
}

fn digest_bytes(hex: &str) -> Vec<u8> {
    (0..32)
        .map(|i| u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).unwrap())
        .collect()
}

/// Every raw row of the attachment table (database closed).
fn raw_rows(path: &Path) -> Vec<(Vec<u8>, Vec<u8>)> {
    let db = redb::Database::open(path).unwrap();
    let txn = db.begin_read().unwrap();
    let t = txn.open_table(ATTACHMENTS).unwrap();
    t.iter()
        .unwrap()
        .map(|r| {
            let (k, v) = r.unwrap();
            (k.value().to_vec(), v.value().to_vec())
        })
        .collect()
}

/// Rewrites raw attachment rows (database closed).
fn raw_put(path: &Path, rows: &[(Vec<u8>, Vec<u8>)]) {
    let db = redb::Database::open(path).unwrap();
    let txn = db.begin_write().unwrap();
    {
        let mut t = txn.open_table(ATTACHMENTS).unwrap();
        for (k, v) in rows {
            t.insert(k.as_slice(), v.as_slice()).unwrap();
        }
    }
    txn.commit().unwrap();
}

/// `true` when no row key or value names the content `sha` or holds
/// [`MARKER`].
fn rows_hide(rows: &[(Vec<u8>, Vec<u8>)], sha: &str) -> bool {
    let raw = digest_bytes(sha);
    rows.iter().all(|(k, v)| {
        !contains(k, &raw)
            && !contains(v, &raw)
            && !contains(v, MARKER)
            && !contains(v, sha.as_bytes())
    })
}

#[test]
fn content_is_stored_under_keyed_ids_in_sealed_chunks_and_deduplicated() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("enc.nookdb");
    let s = schema();
    let data = big();
    let sha;
    {
        let db = Database::open_with_key(&path, Some(&key(1))).unwrap();
        let c = notes(&db, &s);
        c.insert(&json!({"id": "a", "title": "a"})).unwrap();
        c.insert(&json!({"id": "b", "title": "b"})).unwrap();
        let meta = c.put_attachment("a", "photo", &data, &png()).unwrap();
        let again = c.put_attachment("b", "photo", &data, &png()).unwrap();
        assert_eq!(meta.sha256, again.sha256);
        sha = meta.sha256;
        // Stored once, listed under its real digest.
        let contents = db.attachment_contents().unwrap();
        assert_eq!(contents.len(), 1);
        assert_eq!((contents[0].sha256.as_str(), contents[0].refs), (&*sha, 2));
        assert_eq!(contents[0].chunks, 3);
        // Chunk-by-chunk reads by digest still work.
        let mut streamed = Vec::new();
        for i in 0..3 {
            streamed.extend(db.read_attachment_chunk(&sha, i).unwrap().unwrap());
        }
        assert_eq!(streamed, data);
        assert_eq!(db.read_attachment_chunk(&sha, 3).unwrap(), None);
    }
    let rows = raw_rows(&path);
    // Record + 3 chunks; no orphan marker (the content is referenced).
    assert_eq!(rows.len(), 4);
    assert!(rows_hide(&rows, &sha));
    // Every chunk carries the AES-GCM overhead.
    let chunk_bytes: usize = rows
        .iter()
        .filter(|(k, _)| k[0] == b'c')
        .map(|(_, v)| v.len())
        .sum();
    assert_eq!(
        chunk_bytes,
        data.len() + 3 * nookdb_core::crypto::SEAL_OVERHEAD
    );

    let db = Database::open_with_key(&path, Some(&key(1))).unwrap();
    assert_eq!(
        notes(&db, &s)
            .get_attachment("b", "photo")
            .unwrap()
            .unwrap()
            .1,
        data
    );
}

#[test]
fn storage_ids_differ_between_files_with_the_same_key() {
    let dir = tempfile::tempdir().unwrap();
    let s = schema();
    let mut keys = Vec::new();
    for name in ["one.nookdb", "two.nookdb"] {
        let path = dir.path().join(name);
        {
            let db = Database::open_with_key(&path, Some(&key(1))).unwrap();
            let c = notes(&db, &s);
            c.insert(&json!({"id": "a", "title": "a"})).unwrap();
            c.put_attachment("a", "photo", b"same bytes", &png())
                .unwrap();
        }
        keys.push(
            raw_rows(&path)
                .into_iter()
                .map(|(k, _)| k)
                .collect::<Vec<_>>(),
        );
    }
    assert_ne!(keys[0], keys[1]);
}

#[test]
fn moved_or_tampered_chunks_fail_authentication() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("enc.nookdb");
    let s = schema();
    {
        let db = Database::open_with_key(&path, Some(&key(1))).unwrap();
        let c = notes(&db, &s);
        c.insert(&json!({"id": "a", "title": "a"})).unwrap();
        c.put_attachment("a", "photo", &big(), &png()).unwrap();
    }
    let rows = raw_rows(&path);
    let chunks: Vec<_> = rows.iter().filter(|(k, _)| k[0] == b'c').collect();
    // Swap chunks 0 and 1: each is bound to its index.
    raw_put(
        &path,
        &[
            (chunks[0].0.clone(), chunks[1].1.clone()),
            (chunks[1].0.clone(), chunks[0].1.clone()),
        ],
    );
    {
        let db = Database::open_with_key(&path, Some(&key(1))).unwrap();
        let e = notes(&db, &s).get_attachment("a", "photo").unwrap_err();
        assert_eq!(e.kind(), NookErrorKind::Corruption);
    }
    // Restore the order, then flip one bit of the record.
    raw_put(
        &path,
        &[
            (chunks[0].0.clone(), chunks[0].1.clone()),
            (chunks[1].0.clone(), chunks[1].1.clone()),
        ],
    );
    let (rk, rv) = rows.iter().find(|(k, _)| k[0] == b'r').unwrap();
    let mut bad = rv.clone();
    *bad.last_mut().unwrap() ^= 1;
    raw_put(&path, &[(rk.clone(), bad)]);
    let db = Database::open_with_key(&path, Some(&key(1))).unwrap();
    let e = notes(&db, &s).get_attachment("a", "photo").unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Corruption);
}

#[test]
fn rekey_moves_attachments_to_the_new_key_and_rekey_to_none_decrypts_them() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("enc.nookdb");
    let s = schema();
    let data = big();
    let sha;
    {
        let db = Database::open_with_key(&path, Some(&key(1))).unwrap();
        db.enable_undo(UndoOptions::default());
        let c = notes(&db, &s);
        c.insert(&json!({"id": "a", "title": "a"})).unwrap();
        c.insert(&json!({"id": "b", "title": "b"})).unwrap();
        sha = c
            .put_attachment("a", "photo", &data, &png())
            .unwrap()
            .sha256;
        c.put_attachment("b", "photo", b"small", &png()).unwrap();
        // Released, but kept for the undo step that can bring it back.
        c.remove_attachment("b", "photo").unwrap();
        assert_eq!(db.attachment_contents().unwrap().len(), 2);
    }
    let before = raw_rows(&path);
    {
        let db = Database::open_with_key(&path, Some(&key(1))).unwrap();
        db.rekey(Some(&key(2)), Some(&s)).unwrap();
        assert_eq!(
            notes(&db, &s)
                .get_attachment("a", "photo")
                .unwrap()
                .unwrap()
                .1,
            data
        );
    }
    let after = raw_rows(&path);
    assert_eq!(
        after.len(),
        before.len(),
        "same rows, orphan marker included"
    );
    assert!(
        after
            .iter()
            .all(|(k, _)| before.iter().all(|(b, _)| b != k)),
        "every storage id changed"
    );
    assert!(rows_hide(&after, &sha));
    let Err(e) = Database::open_with_key(&path, Some(&key(1))) else {
        panic!("the old key still opens the database");
    };
    assert_eq!(e.kind(), NookErrorKind::Encryption);
    {
        let db = Database::open_with_key(&path, Some(&key(2))).unwrap();
        let contents = db.attachment_contents().unwrap();
        assert_eq!(contents.iter().map(|c| c.refs).sum::<u64>(), 1);
        assert_eq!(contents.len(), 2);
        db.rekey(None, Some(&s)).unwrap();
    }
    let plain = raw_rows(&path);
    // Unencrypted: keyed by the digest, chunks in clear.
    assert!(plain
        .iter()
        .any(|(k, _)| k[0] == b'r' && k[1..] == digest_bytes(&sha)[..]));
    assert!(plain.iter().any(|(_, v)| contains(v, MARKER)));
    let db = Database::open(&path).unwrap();
    assert_eq!(
        notes(&db, &s)
            .get_attachment("a", "photo")
            .unwrap()
            .unwrap()
            .1,
        data
    );
}

#[test]
fn undo_keeps_released_content_on_an_encrypted_database() {
    let s = schema();
    let db = Database::open_in_memory_with_key(Some(&key(1))).unwrap();
    db.enable_undo(UndoOptions::default());
    let c = notes(&db, &s);
    c.insert(&json!({"id": "a", "title": "a"})).unwrap();
    let meta = c.put_attachment("a", "photo", &big(), &png()).unwrap();
    c.remove_attachment("a", "photo").unwrap();
    // Later commits keep the content: the undo stack still names its
    // digest, while the table only knows its keyed storage id.
    c.update(&json!({"id": "a"}), &json!({"title": "b"}))
        .unwrap();
    c.update(&json!({"id": "a"}), &json!({"title": "c"}))
        .unwrap();
    assert_eq!(db.attachment_contents().unwrap().len(), 1);
    for _ in 0..3 {
        assert!(matches!(db.undo(&s).unwrap(), UndoOutcome::Applied { .. }));
    }
    let (got, data) = c.get_attachment("a", "photo").unwrap().unwrap();
    assert_eq!(got.sha256, meta.sha256);
    assert_eq!(data, big());

    // Once no step names it, released content is reclaimed.
    c.remove_attachment("a", "photo").unwrap();
    db.clear_undo();
    c.update(&json!({"id": "a"}), &json!({"title": "d"}))
        .unwrap();
    db.clear_undo();
    c.update(&json!({"id": "a"}), &json!({"title": "e"}))
        .unwrap();
    assert_eq!(db.attachment_contents().unwrap().len(), 0);
}

#[test]
fn an_unencrypted_file_holding_only_attachment_content_cannot_be_opened_with_a_key() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("plain.nookdb");
    let s = schema();
    {
        let db = Database::open(&path).unwrap();
        db.enable_undo(UndoOptions::default());
        let c = notes(&db, &s);
        c.insert(&json!({"id": "a", "title": "a"})).unwrap();
        c.put_attachment("a", "photo", b"plain bytes", &png())
            .unwrap();
        // The document goes; its content stays for the undo step.
        c.delete(&json!({"id": "a"})).unwrap();
        assert_eq!(db.attachment_contents().unwrap().len(), 1);
    }
    let Err(e) = Database::open_with_key(&path, Some(&key(1))) else {
        panic!("plaintext content would stay readable");
    };
    assert_eq!(e.kind(), NookErrorKind::Encryption);
}

// ── backups ──────────────────────────────────────────────────────────────────

/// A source database: encrypted with `k` or not, with or without
/// attachments. Returns it with the digest of its attachment, if any.
fn source(
    k: Option<&EncryptionKey>,
    attachments: bool,
    s: &SchemaIr,
) -> (Database, Option<String>) {
    let db = Database::open_in_memory_with_key(k).unwrap();
    let c = notes(&db, s);
    c.insert(&json!({"id": "a", "title": "first"})).unwrap();
    c.insert(&json!({"id": "b", "title": "second"})).unwrap();
    let sha = attachments.then(|| {
        let meta = c.put_attachment("a", "photo", &big(), &png()).unwrap();
        c.put_attachment("b", "photo", &big(), &png()).unwrap();
        meta.sha256
    });
    (db, sha)
}

fn backup(db: &Database) -> Vec<u8> {
    let mut buf = Vec::new();
    write_backup(db, &mut buf, None).unwrap();
    buf
}

fn restore(
    target: &Database,
    bytes: &[u8],
    backup_key: Option<EncryptionKey>,
) -> Result<nookdb_core::RestoreStats, nookdb_core::NookError> {
    read_backup(
        target,
        &mut &bytes[..],
        RestoreOptions {
            backup_key,
            ..RestoreOptions::default()
        },
    )
}

/// `true` when `db` holds nothing: no document, no attachment content.
fn is_empty(db: &Database) -> bool {
    db.read(|tx| tx.count_collection("notes")).unwrap() == 0
        && db.attachment_contents().unwrap().is_empty()
}

#[test]
fn backups_restore_in_every_combination_of_encryption_and_attachments() {
    let s = schema();
    for src_k in [None, Some(1u8)] {
        for with_files in [false, true] {
            let src_key = src_k.map(key);
            let (src, sha) = source(src_key.as_ref(), with_files, &s);
            let bytes = backup(&src);
            let expected_version: u16 = if src_k.is_none() && !with_files { 1 } else { 2 };
            assert_eq!(bytes[8..10], expected_version.to_be_bytes());
            if expected_version == 2 {
                let flags = u8::from(src_k.is_some()) | (u8::from(with_files) << 1);
                assert_eq!(bytes[63], flags, "flags byte after the version 1 header");
            }
            if let (Some(_), Some(sha)) = (src_k, &sha) {
                // Copied encrypted: neither content nor digest in the file.
                assert!(!contains(&bytes, MARKER));
                assert!(!contains(&bytes, &digest_bytes(sha)));
            }
            for target_k in [None, Some(1u8), Some(2u8)] {
                let what = format!("source {src_k:?} attachments {with_files} target {target_k:?}");
                let target = Database::open_in_memory_with_key(target_k.map(key).as_ref()).unwrap();
                // An encrypted backup needs its key unless the target has it.
                let needs_key = src_k.is_some() && src_k != target_k;
                if needs_key {
                    // Refused before anything is written, without a key ...
                    let e = restore(&target, &bytes, None).unwrap_err();
                    assert_eq!(e.kind(), NookErrorKind::Encryption, "{what}");
                    // ... and with the wrong one.
                    let e = restore(&target, &bytes, Some(key(9))).unwrap_err();
                    assert_eq!(e.kind(), NookErrorKind::Encryption, "{what}");
                    assert!(is_empty(&target), "{what}");
                }
                let backup_key = if needs_key { src_k.map(key) } else { None };
                restore(&target, &bytes, backup_key).unwrap();
                let c = notes(&target, &s);
                assert_eq!(c.count(&json!({})).unwrap(), 2, "{what}");
                if let Some(sha) = &sha {
                    let (meta, data) = c.get_attachment("b", "photo").unwrap().unwrap();
                    assert_eq!(&meta.sha256, sha, "{what}");
                    assert_eq!(data, big(), "{what}");
                    let contents = target.attachment_contents().unwrap();
                    assert_eq!(contents.len(), 1, "{what}");
                    assert_eq!(contents[0].refs, 2, "{what}");
                } else {
                    assert_eq!(target.attachment_contents().unwrap().len(), 0);
                }
                // It backs up again in the target's own form.
                let again = backup(&target);
                let v: u16 = if target_k.is_none() && sha.is_none() {
                    1
                } else {
                    2
                };
                assert_eq!(again[8..10], v.to_be_bytes(), "{what}");
            }
        }
    }
}

#[test]
fn a_restore_into_an_encrypted_target_stores_no_plaintext_content() {
    let dir = tempfile::tempdir().unwrap();
    let s = schema();
    let (src, sha) = source(None, true, &s);
    let sha = sha.unwrap();
    let bytes = backup(&src);
    assert!(
        contains(&bytes, MARKER),
        "control: the plain backup holds it"
    );
    let path = dir.path().join("enc.nookdb");
    {
        let db = Database::open_with_key(&path, Some(&key(4))).unwrap();
        restore(&db, &bytes, None).unwrap();
    }
    assert!(rows_hide(&raw_rows(&path), &sha));
    let file = std::fs::read(&path).unwrap();
    assert!(!contains(&file, MARKER));
    assert!(!contains(&file, &digest_bytes(&sha)));
}

#[test]
fn truncated_or_corrupt_backups_with_attachments_are_rejected_and_write_nothing() {
    let s = schema();
    for k in [None, Some(key(1))] {
        let (src, _) = source(k.as_ref(), true, &s);
        let bytes = backup(&src);
        let target = Database::open_in_memory_with_key(k.as_ref()).unwrap();
        // Truncated anywhere: a sample of cut points over the whole file.
        let step = (bytes.len() / 97).max(1);
        for cut in (0..bytes.len()).step_by(step) {
            let e = restore(&target, &bytes[..cut], None).unwrap_err();
            assert_eq!(e.kind(), NookErrorKind::Corruption, "cut {cut}");
        }
        // One flipped byte in the attachment section: the checksum fails.
        let mut flipped = bytes;
        let at = flipped.len() - 100;
        flipped[at] ^= 0x20;
        let e = restore(&target, &flipped, None).unwrap_err();
        assert_eq!(e.kind(), NookErrorKind::Corruption);
        assert!(is_empty(&target));
    }
}

#[test]
fn an_encrypted_backup_with_a_tampered_chunk_and_a_valid_checksum_is_rejected() {
    let s = schema();
    let (src, _) = source(Some(&key(1)), true, &s);
    let mut bytes = backup(&src);
    // Flip a byte inside the attachment section, then fix the checksum up,
    // as an attacker could: authentication still catches it.
    let body = bytes.len() - 4;
    bytes[body - 100] ^= 0x20;
    let crc = crc32fast::hash(&bytes[..body]);
    bytes[body..].copy_from_slice(&crc.to_be_bytes());
    let target = Database::open_in_memory_with_key(Some(&key(2))).unwrap();
    let e = restore(&target, &bytes, Some(key(1))).unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Corruption);
    assert!(is_empty(&target));
}
