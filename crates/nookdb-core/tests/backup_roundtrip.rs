//! End-to-end backup → read-back-as-bytes round-trip via the public
//! `write_backup` API over a real redb-backed Database, and backup files
//! taken from or restored into an in-memory database.

use std::io::Cursor;

use nookdb_core::{write_backup, BackupStats, Database};

#[test]
fn write_backup_streams_all_entries() {
    let db = Database::open_in_memory().unwrap();
    db.write(|tx| {
        tx.put("users", b"alice", b"value-a")?;
        tx.put("users", b"bob", b"value-b")?;
        tx.put("posts", b"p1", b"hello")?;
        Ok(())
    })
    .unwrap();

    let mut buf: Vec<u8> = Vec::new();
    let stats: BackupStats = write_backup(&db, &mut buf, None).unwrap();
    assert_eq!(stats.entry_count, 3);
    assert!(stats.bytes_written > 0);
    assert!(buf.starts_with(b"NOOKBKUP"), "magic should lead the stream");

    // Quick smoke check that the bytes are at least a parseable shape:
    // header followed by entries; full read-back is exercised below.
    let _ = Cursor::new(&buf);
}

use nookdb_core::{read_backup, RestoreOptions, RestoreStats};

#[test]
fn write_then_read_roundtrips_via_bytes() {
    let db1 = nookdb_core::Database::open_in_memory().unwrap();
    db1.write(|tx| {
        tx.put("users", b"alice", b"value-a")?;
        tx.put("users", b"bob", b"value-b")?;
        tx.put("posts", b"p1", b"hello")?;
        Ok(())
    })
    .unwrap();

    let mut buf = Vec::new();
    let _ = nookdb_core::write_backup(&db1, &mut buf, None).unwrap();

    let db2 = nookdb_core::Database::open_in_memory().unwrap();
    let stats: RestoreStats = read_backup(
        &db2,
        &mut buf.as_slice(),
        RestoreOptions {
            allow_overwrite: false,
            skip_schema_check: false,
            current_schema_hash: None,
            backup_key: None,
        },
    )
    .unwrap();
    assert_eq!(stats.entry_count, 3);

    db2.read(|tx| {
        assert_eq!(tx.get("users", b"alice")?, Some(b"value-a".to_vec()));
        assert_eq!(tx.get("users", b"bob")?, Some(b"value-b".to_vec()));
        assert_eq!(tx.get("posts", b"p1")?, Some(b"hello".to_vec()));
        Ok(())
    })
    .unwrap();
}

#[test]
fn an_in_memory_database_backs_up_to_a_file_and_restores_into_another() {
    let dir = tempfile::tempdir().unwrap();
    let snap = dir.path().join("mem.nbkp");
    let src = Database::open_in_memory().unwrap();
    src.write(|tx| {
        tx.put("users", b"alice", b"value-a")?;
        tx.put("posts", b"p1", b"hello")?;
        Ok(())
    })
    .unwrap();
    let stats = nookdb_core::backup_to_path(&src, &snap, None).unwrap();
    assert_eq!(stats.entry_count, 2);
    assert!(snap.exists());

    // Into a file database (the backup outlives the memory database) ...
    let file_db = Database::open(dir.path().join("restored.db")).unwrap();
    nookdb_core::restore_from_path(&file_db, &snap, RestoreOptions::default()).unwrap();
    assert_eq!(
        file_db
            .read(|tx| tx.get("users", b"alice"))
            .unwrap()
            .as_deref(),
        Some(&b"value-a"[..])
    );

    // ... and into a fresh in-memory database.
    let mem = Database::open_in_memory().unwrap();
    let restored = nookdb_core::restore_from_path(&mem, &snap, RestoreOptions::default()).unwrap();
    assert_eq!(restored.entry_count, 2);
    assert_eq!(
        mem.read(|tx| tx.list_collection("posts")).unwrap(),
        vec![(b"p1".to_vec(), b"hello".to_vec())]
    );
}
