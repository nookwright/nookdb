//! Crash-test worker.
//!
//! Opens the DB at `argv[1]` and writes (`worker/<i>`, `v_old`) then
//! immediately overwrites with `v_new` in an infinite loop. Designed
//! to be killed mid-execution by `tests/crash_safety.rs`.
//!
//! On every iteration, the worker uses two separate write transactions
//! so the kill can land in the gap between them (testing partial
//! crash) or during a commit's fsync (testing torn-write resistance).
//!
//! `crash_worker <db-path> rekey` instead opens an encrypted database with
//! whichever of the two test keys ([`REKEY_KEYS`]) it was left under, seeds
//! [`REKEY_DOCS`] documents and [`REKEY_FILES`] documents holding an
//! attachment if it is empty, then switches the key back and forth in an
//! infinite loop, so the kill lands inside a rekey.

use std::path::PathBuf;
use std::process::ExitCode;

/// The two keys the rekey mode alternates between.
const REKEY_KEYS: [[u8; 32]; 2] = [[0x11; 32], [0x22; 32]];
/// Documents the rekey mode seeds.
const REKEY_DOCS: u32 = 200;
/// Documents with an attachment the rekey mode seeds (collection `files`).
const REKEY_FILES: u32 = 3;
/// Schema of the `files` collection.
const FILES_SCHEMA: &str = r#"{"files":{"idField":"id","fields":[
    {"name":"id","type":"id"},
    {"name":"file","type":"attachment","optional":true}]}}"#;

/// Content of the attachment of `files` document `i` (shared with the test).
fn file_content(i: u32) -> Vec<u8> {
    format!("attachment {i} ").repeat(500).into_bytes()
}

/// Seeds the documents and attachments of the rekey mode in one write.
fn seed_rekey(db: &nookdb_core::Database) -> Result<(), nookdb_core::NookError> {
    let schema = nookdb_core::schema::ir::SchemaIr::compile(FILES_SCHEMA)?;
    let files = nookdb_core::collection::Collection::new(db, &schema, "files")?;
    db.write(|tx| {
        for i in 0..REKEY_DOCS {
            tx.put(
                "worker",
                i.to_string().as_bytes(),
                format!("value {i}").as_bytes(),
            )?;
        }
        for i in 0..REKEY_FILES {
            let id = format!("f{i}");
            files.insert_in_tx(tx, &serde_json::json!({ "id": id }))?;
            files.put_attachment_in_tx(
                tx,
                &id,
                "file",
                &file_content(i),
                &nookdb_core::AttachmentInput::default(),
            )?;
        }
        Ok(())
    })
}

fn rekey_loop(path: &std::path::Path) -> ExitCode {
    let keys = REKEY_KEYS.map(|k| nookdb_core::EncryptionKey::from_bytes(&k).expect("32 bytes"));
    let mut current = 0;
    let db = match nookdb_core::Database::open_with_key(path, Some(&keys[0])) {
        Ok(d) => d,
        Err(_) => match nookdb_core::Database::open_with_key(path, Some(&keys[1])) {
            Ok(d) => {
                current = 1;
                d
            }
            Err(e) => {
                eprintln!("worker: open failed: {e}");
                return ExitCode::from(3);
            }
        },
    };
    let seeded = db.read(|tx| tx.count_collection("worker")).unwrap_or(0);
    if seeded == 0 {
        if let Err(e) = seed_rekey(&db) {
            eprintln!("worker: seed failed: {e}");
            return ExitCode::from(4);
        }
    }
    // Tell the test the seed is committed, so its kill lands inside a rekey
    // and never before the seed (which would rightly leave no documents).
    eprintln!("worker: ready");
    loop {
        current = 1 - current;
        if let Err(e) = db.rekey(Some(&keys[current]), None) {
            eprintln!("worker: rekey failed: {e}");
            return ExitCode::from(5);
        }
    }
}

fn main() -> ExitCode {
    let Some(arg) = std::env::args().nth(1) else {
        eprintln!("usage: crash_worker <db-path> [rekey]");
        return ExitCode::from(2);
    };
    let path = PathBuf::from(arg);
    if std::env::args().nth(2).as_deref() == Some("rekey") {
        return rekey_loop(&path);
    }
    let db = match nookdb_core::Database::open(&path) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("worker: open failed: {e}");
            return ExitCode::from(3);
        }
    };

    let mut i: u32 = 0;
    loop {
        let key_string = i.to_string();
        let key_bytes = key_string.as_bytes();

        if let Err(e) = db.write(|tx| tx.put("worker", key_bytes, b"v_old")) {
            eprintln!("worker: put v_old failed: {e}");
            return ExitCode::from(4);
        }
        if let Err(e) = db.write(|tx| tx.put("worker", key_bytes, b"v_new")) {
            eprintln!("worker: put v_new failed: {e}");
            return ExitCode::from(5);
        }

        i = i.wrapping_add(1);
    }
}
