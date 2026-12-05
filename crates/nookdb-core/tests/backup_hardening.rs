//! Restore must reject malformed input with an error (never a panic or an
//! attacker-sized allocation), and a failed backup must not leave its
//! temporary file behind.

use std::sync::{Arc, Mutex};

use nookdb_core::{
    backup_to_path, restore_from_path, ChangeOp, CommitEvent, CommitObserver, Database,
    NookErrorKind, RestoreOptions,
};

fn source_db(dir: &std::path::Path) -> Database {
    let db = Database::open(dir.join("src.db")).unwrap();
    db.write(|tx| {
        tx.put("c", b"k1", b"v1")?;
        tx.put("c", b"k2", b"v2")?;
        Ok(())
    })
    .unwrap();
    db
}

#[test]
fn truncated_backup_file_is_rejected_as_corruption() {
    let dir = tempfile::tempdir().unwrap();
    let src = source_db(dir.path());
    let snap = dir.path().join("snap.nbkp");
    backup_to_path(&src, &snap, None).unwrap();

    let bytes = std::fs::read(&snap).unwrap();
    // Cut at several points: inside the header, inside an entry, and right
    // before the checksum footer.
    for cut in [10, bytes.len() - 12, bytes.len() - 2] {
        let truncated = dir.path().join(format!("cut-{cut}.nbkp"));
        std::fs::write(&truncated, &bytes[..cut]).unwrap();
        let dst = Database::open(dir.path().join(format!("dst-{cut}.db"))).unwrap();
        let err = restore_from_path(&dst, &truncated, RestoreOptions::default()).unwrap_err();
        assert_eq!(err.kind(), NookErrorKind::Corruption, "cut={cut}: {err}");
        let restored = dst.read(nookdb_core::ReadTx::list_entries_raw).unwrap();
        assert!(
            restored.is_empty(),
            "nothing restored from a truncated file"
        );
    }
}

#[test]
fn oversized_length_field_is_rejected_before_allocating() {
    let dir = tempfile::tempdir().unwrap();
    let src = source_db(dir.path());
    let snap = dir.path().join("snap.nbkp");
    backup_to_path(&src, &snap, None).unwrap();

    // The first entry's key length sits right after the 63-byte header.
    let mut bytes = std::fs::read(&snap).unwrap();
    bytes[63..67].copy_from_slice(&u32::MAX.to_be_bytes());
    let crafted = dir.path().join("crafted.nbkp");
    std::fs::write(&crafted, &bytes).unwrap();

    let dst = Database::open(dir.path().join("dst.db")).unwrap();
    let err = restore_from_path(&dst, &crafted, RestoreOptions::default()).unwrap_err();
    assert_eq!(err.kind(), NookErrorKind::Corruption, "{err}");
    assert!(err.to_string().contains("exceeds"), "{err}");
}

#[test]
fn failed_backup_removes_its_temporary_file() {
    let dir = tempfile::tempdir().unwrap();
    let src = source_db(dir.path());
    // A directory at the destination makes the final rename fail after the
    // temporary file was fully written.
    let dest = dir.path().join("out.nbkp");
    std::fs::create_dir(&dest).unwrap();
    std::fs::write(dest.join("keep"), b"x").unwrap();

    backup_to_path(&src, &dest, None).unwrap_err();
    assert!(
        !dir.path().join("out.nbkp.tmp").exists(),
        "the .tmp file must be removed when the backup fails"
    );
}

#[derive(Default)]
struct Recorder(Mutex<Vec<CommitEvent>>);
impl CommitObserver for Recorder {
    fn on_commit(&self, ev: &CommitEvent) {
        self.0.lock().unwrap().push(ev.clone());
    }
}

#[test]
fn restore_dispatches_a_reset_for_every_affected_collection() {
    let dir = tempfile::tempdir().unwrap();
    let src = source_db(dir.path());
    let snap = dir.path().join("snap.nbkp");
    backup_to_path(&src, &snap, None).unwrap();

    let dst = Database::open(dir.path().join("dst.db")).unwrap();
    // `old` only exists in the target; overwriting must report it too.
    dst.write(|tx| tx.put("old", b"x", b"y")).unwrap();
    let rec = Arc::new(Recorder::default());
    let _h = dst.add_observer(rec.clone());

    restore_from_path(
        &dst,
        &snap,
        RestoreOptions {
            allow_overwrite: true,
            ..RestoreOptions::default()
        },
    )
    .unwrap();

    let events = rec.0.lock().unwrap().clone();
    assert_eq!(events.len(), 1, "one commit, one event");
    let touched: Vec<&str> = events[0].touched_collections().into_iter().collect();
    assert_eq!(touched, vec!["c", "old"]);
    assert!(events[0].changes.iter().all(|c| c.op == ChangeOp::Reset));
}
