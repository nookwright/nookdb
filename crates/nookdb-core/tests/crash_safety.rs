//! Kill-9 crash-safety test.
//!
//! Spawns the `crash_worker` binary against a temp DB, kills it mid-flight,
//! reopens the DB, and asserts every observed value is `v_old` or `v_new`
//! (no torn writes, no garbage), and every key parses as a `u32`.

// The test file uses serial_test macros that may generate pedantic/nursery
// warnings. Scope the allow to this file only, not crate-wide.
#![allow(clippy::pedantic)]

use std::process::{Command, Stdio};
use std::time::Duration;

use serial_test::serial;
use tempfile::TempDir;

/// `true` when a failed open means the killed worker's process still holds
/// the file: redb's lock is still taken ("Database already open"), or
/// Windows refuses the file while the terminated process is torn down
/// (sharing / lock violation, OS errors 32 and 33). Only these are worth
/// retrying; any other failure is a real defect.
fn is_still_held(e: &nookdb_core::NookError) -> bool {
    if e.kind() != nookdb_core::NookErrorKind::Storage {
        return false;
    }
    let msg = e.to_string();
    msg.contains("Database already open")
        || msg.contains("os error 32")
        || msg.contains("os error 33")
}

/// Reopens the database after the worker was hard-killed, tolerating the
/// window during which the OS has not yet released the killed process's
/// file lock.
///
/// Retries ONLY while the error says the file is still held (see
/// [`is_still_held`]) and only within a bounded deadline. ANY other error
/// panics IMMEDIATELY, including every other `Storage` error and
/// crucially `Corruption`: a file that cannot be opened after a crash is a
/// real defect and must never be retried/masked. The deadline is generous
/// because a terminated process's handles can take a while to close on a
/// fully loaded machine; if it elapses while the file is still held, we
/// panic with the last error (a lock that never goes away is a real failure
/// too).
fn open_after_kill(db_path: &std::path::Path) -> nookdb_core::Database {
    use std::time::{Duration, Instant};
    let start = Instant::now();
    let deadline = start + Duration::from_secs(10);
    let mut retries = 0u32;
    loop {
        match nookdb_core::Database::open(db_path) {
            Ok(db) => {
                if retries > 0 {
                    eprintln!(
                        "reopened after {retries} retries ({:?}) while the killed \
                         worker still held the file",
                        start.elapsed()
                    );
                }
                return db;
            }
            Err(e) => {
                assert!(
                    is_still_held(&e),
                    "post-kill reopen failed (kind={:?}); a database that \
                     cannot be opened after a crash is a REAL defect and must \
                     not be retried: {e}",
                    e.kind(),
                );
                assert!(
                    Instant::now() < deadline,
                    "db still held {:?} after worker kill ({retries} retries); \
                     last error (kind={:?}): {e}",
                    start.elapsed(),
                    e.kind(),
                );
                retries += 1;
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    }
}

#[test]
#[serial]
fn database_survives_kill_9_mid_write() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("crash.db");

    let worker_exe = env!("CARGO_BIN_EXE_crash_worker");

    let mut child = Command::new(worker_exe)
        .arg(&db_path)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn crash_worker");

    // Efficacy-critical: do NOT shorten. The worker must commit many entries
    // BEFORE the kill, or the integrity assertions become vacuous (0 entries).
    // Empirically ~100+ entries at 500ms.
    std::thread::sleep(Duration::from_millis(500));

    child.kill().expect("kill worker");
    // Reap the child; its exit status is irrelevant — the kill was unconditional.
    // Handle release is handled by open_after_kill's bounded retry.
    let _ = child.wait();

    // Reopen and verify integrity.
    let db = open_after_kill(&db_path);

    db.read(|tx| {
        let entries = tx.list_collection("worker")?;
        // Worker writes at least once if it ran. Empty is suspicious
        // but not strictly an integrity failure — accept it but warn.
        if entries.is_empty() {
            // Should not occur with the 500ms window (empirically ~100+ entries).
            // If this ever fires consistently in CI, investigate worker startup/spawn
            // latency — do NOT just lengthen blindly.
            eprintln!("warning: worker produced 0 entries before kill");
        }
        for (key, value) in entries {
            // Value must be one of the two intended values.
            assert!(
                value == b"v_old" || value == b"v_new",
                "corrupted value at key={:?}: {:?}",
                String::from_utf8_lossy(&key),
                value,
            );
            // Key must be a valid u32 string.
            let key_str =
                std::str::from_utf8(&key).unwrap_or_else(|_| panic!("non-utf8 key: {key:?}"));
            key_str
                .parse::<u32>()
                .unwrap_or_else(|_| panic!("non-u32 key: {key_str:?}"));
        }
        Ok(())
    })
    .expect("read after crash");
}

#[test]
#[serial]
fn database_survives_three_consecutive_kills() {
    // Hammer test: open, run, kill, reopen, repeat. Three iterations is
    // enough to catch a class of bugs where the first kill happens to
    // miss a write-in-progress but subsequent ones don't.
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("hammer.db");
    let worker_exe = env!("CARGO_BIN_EXE_crash_worker");

    for round in 0..3 {
        let mut child = Command::new(worker_exe)
            .arg(&db_path)
            // Hammer test: worker output is discarded; test1 captures diagnostics.
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn crash_worker");
        // Efficacy-critical: do NOT shorten. 300ms ×3 rounds is the
        // budget-conscious choice; still lands during active writes.
        // The worker must commit many entries BEFORE the kill, or the
        // integrity assertions become vacuous (0 entries).
        std::thread::sleep(Duration::from_millis(300));
        child.kill().expect("kill worker");
        // Reap the child; its exit status is irrelevant — the kill was unconditional.
        // Handle release is handled by open_after_kill's bounded retry.
        let _ = child.wait();

        let db = open_after_kill(&db_path);
        db.read(|tx| {
            let entries = tx.list_collection("worker")?;
            for (key, value) in entries {
                assert!(
                    value == b"v_old" || value == b"v_new",
                    "round {round}: corrupted value at key={:?}: {:?}",
                    String::from_utf8_lossy(&key),
                    value,
                );
            }
            Ok(())
        })
        .unwrap_or_else(|e| panic!("round {round}: read failed: {e}"));
        // Database `db` drops here, releasing the lock so the next round can open.
    }
}

/// Opens the database the rekey worker left behind with whichever test key
/// it is under, retrying only while the killed process still holds the
/// file. Exactly one of the two keys must work; the other must be refused
/// as wrong.
fn open_rekeyed_after_kill(db_path: &std::path::Path) -> nookdb_core::Database {
    use nookdb_core::{Database, EncryptionKey, NookErrorKind};
    use std::time::{Duration, Instant};
    let keys = [[0x11u8; 32], [0x22u8; 32]].map(|k| EncryptionKey::from_bytes(&k).unwrap());
    let deadline = Instant::now() + Duration::from_secs(10);
    // One open at a time: a second handle on the same file is refused.
    let try_open = |k: &EncryptionKey| loop {
        match Database::open_with_key(db_path, Some(k)) {
            Err(e) if is_still_held(&e) => {
                assert!(
                    Instant::now() < deadline,
                    "db did not reopen within deadline after worker kill: {e}"
                );
                std::thread::sleep(Duration::from_millis(20));
            }
            other => return other,
        }
    };
    let mut opened = None;
    for (i, k) in keys.iter().enumerate() {
        match try_open(k) {
            Ok(db) => {
                assert!(opened.is_none(), "both keys opened the database");
                drop(db);
                opened = Some(i);
            }
            Err(e) => assert_eq!(
                e.kind(),
                NookErrorKind::Encryption,
                "post-kill reopen failed with a non-key error: {e}"
            ),
        }
    }
    let i = opened.expect("neither key opens the database after a killed rekey");
    try_open(&keys[i]).unwrap()
}

/// Waits until the rekey worker reports its seed is committed. On a loaded
/// machine the seed alone can take longer than the kill delay; killing
/// before it commits would leave an empty database, which is correct
/// behaviour but not what this test is about.
fn wait_for_ready(child: &mut std::process::Child) {
    use std::io::{BufRead, BufReader};
    let stderr = child.stderr.take().expect("worker stderr is piped");
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines() {
            let Ok(line) = line else { break };
            let ready = line == "worker: ready";
            let _ = tx.send(line);
            if ready {
                break;
            }
        }
    });
    match rx.recv_timeout(Duration::from_secs(60)) {
        Ok(line) if line == "worker: ready" => {}
        Ok(line) => panic!("rekey worker failed before it was ready: {line}"),
        Err(e) => panic!("rekey worker never became ready: {e}"),
    }
}

#[test]
#[serial]
fn rekey_survives_kill_9() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("rekey.db");
    let worker_exe = env!("CARGO_BIN_EXE_crash_worker");

    for round in 0..3 {
        let mut child = Command::new(worker_exe)
            .arg(&db_path)
            .arg("rekey")
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn crash_worker");
        wait_for_ready(&mut child);
        // Long enough for many rekeys (each re-encrypts every document).
        std::thread::sleep(Duration::from_millis(400));
        child.kill().expect("kill worker");
        let _ = child.wait();

        let db = open_rekeyed_after_kill(&db_path);
        db.read(|tx| {
            let entries = tx.list_collection("worker")?;
            assert_eq!(entries.len(), 200, "round {round}: documents lost or added");
            for (key, value) in entries {
                let i: u32 = std::str::from_utf8(&key).unwrap().parse().unwrap();
                assert_eq!(value, format!("value {i}").as_bytes(), "round {round}");
            }
            Ok(())
        })
        .unwrap_or_else(|e| panic!("round {round}: read failed: {e}"));
        // Attachment content moves to the new keys in the same transaction:
        // every content is readable, and each is stored exactly once.
        let schema = nookdb_core::schema::ir::SchemaIr::compile(
            r#"{"files":{"idField":"id","fields":[
                {"name":"id","type":"id"},
                {"name":"file","type":"attachment","optional":true}]}}"#,
        )
        .unwrap();
        let files = nookdb_core::collection::Collection::new(&db, &schema, "files").unwrap();
        for i in 0..3u32 {
            let (_, data) = files
                .get_attachment(&format!("f{i}"), "file")
                .unwrap_or_else(|e| panic!("round {round}: attachment {i}: {e}"))
                .unwrap_or_else(|| panic!("round {round}: attachment {i} lost"));
            assert_eq!(
                data,
                format!("attachment {i} ").repeat(500).into_bytes(),
                "round {round}"
            );
        }
        let contents = db.attachment_contents().unwrap();
        assert_eq!(contents.len(), 3, "round {round}");
        assert!(contents.iter().all(|c| c.refs == 1), "round {round}");
    }
}

/// Kills the worker at the earliest moments of its life, while it is still
/// creating the database file, and checks that the path opens afterwards
/// every time.
///
/// Regression: redb writes a new file's magic number as the very last step
/// of creating it. A kill before that step left a file every later open
/// refused with "storage error: invalid data", for good (it is what made
/// `database_survives_three_consecutive_kills` fail on a loaded machine,
/// where the first round's kill could land during creation).
#[test]
#[serial]
fn database_survives_kill_during_creation() {
    use std::time::Instant;
    let worker_exe = env!("CARGO_BIN_EXE_crash_worker");
    let dir = TempDir::new().unwrap();
    for i in 0..60u32 {
        let db_path = dir.path().join(format!("create-{i}.db"));
        let mut child = Command::new(worker_exe)
            .arg(&db_path)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn crash_worker");
        // Wait until redb has sized the new file (its creation is under
        // way: the header, allocator pages and their sync come next, the
        // magic number last), then kill after a varying delay of up to a
        // few hundred microseconds, so the kills spread over the creation.
        let t0 = Instant::now();
        while std::fs::metadata(&db_path).map_or(true, |m| m.len() == 0)
            && t0.elapsed() < Duration::from_secs(10)
        {
            std::hint::spin_loop();
        }
        let delay = Duration::from_micros(u64::from(i % 4) * 100);
        let t1 = Instant::now();
        while t1.elapsed() < delay {
            std::hint::spin_loop();
        }
        child.kill().expect("kill worker");
        let _ = child.wait();

        let db = open_after_kill(&db_path);
        db.read(|tx| {
            for (key, value) in tx.list_collection("worker")? {
                assert!(
                    value == b"v_old" || value == b"v_new",
                    "iteration {i}: corrupted value at key={:?}: {value:?}",
                    String::from_utf8_lossy(&key),
                );
            }
            Ok(())
        })
        .unwrap_or_else(|e| panic!("iteration {i}: read failed: {e}"));
        db.write(|tx| tx.put("check", b"k", b"v"))
            .unwrap_or_else(|e| panic!("iteration {i}: write failed: {e}"));
    }
}
