//! Drives the migration runner only through its public API, the way an
//! external package does: plan pending versions, apply each one together
//! with its own writes in one write transaction, and watch status /
//! applied / pending move.

use nookdb_core::migrate::Runner;
use nookdb_core::{Database, NookError, NookErrorKind};

const ALL: [u32; 3] = [1, 2, 3];

#[test]
fn status_applied_and_pending_follow_each_applied_migration() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("m.db");
    {
        let db = Database::open(&path).unwrap();
        let r = Runner::new(&db);
        assert_eq!(r.status().unwrap().current_version, 0);
        assert_eq!(r.status().unwrap().applied_count, 0);
        assert_eq!(r.list_pending(&ALL).unwrap(), vec![1, 2, 3]);

        // Migration 1 writes a document and records itself atomically.
        let pending = r.plan(&ALL).unwrap();
        assert_eq!(pending, vec![1, 2, 3]);
        db.write(|tx| {
            tx.put("notes", b"n1", b"{}")?;
            Runner::record_in_tx(tx, 1)
        })
        .unwrap();
        assert_eq!(r.list_applied().unwrap(), vec![1]);
        assert_eq!(r.list_pending(&ALL).unwrap(), vec![2, 3]);
        assert_eq!(r.status().unwrap().current_version, 1);

        // Migration 2 fails: neither its write nor its ledger entry lands.
        let failed = db.write(|tx| -> Result<(), NookError> {
            tx.put("notes", b"n2", b"{}")?;
            Runner::record_in_tx(tx, 2)?;
            Err(NookError::Migration {
                msg: "step failed".into(),
            })
        });
        assert!(failed.is_err());
        assert_eq!(r.list_applied().unwrap(), vec![1]);
        assert_eq!(db.read(|tx| tx.get("notes", b"n2")).unwrap(), None);
        assert_eq!(r.plan(&ALL).unwrap(), vec![2, 3]);
    }
    // Reopen: the ledger persisted; finish the remaining migrations.
    let db = Database::open(&path).unwrap();
    let r = Runner::new(&db);
    assert_eq!(r.list_applied().unwrap(), vec![1]);
    for v in r.plan(&ALL).unwrap() {
        db.write(|tx| Runner::record_in_tx(tx, v)).unwrap();
    }
    let status = r.status().unwrap();
    assert_eq!(
        (status.current_version, status.applied_count),
        (3, ALL.len())
    );
    assert_eq!(r.list_pending(&ALL).unwrap(), Vec::<u32>::new());
    assert_eq!(r.plan(&ALL).unwrap(), Vec::<u32>::new());
    // Applying a version twice is refused.
    let e = db.write(|tx| Runner::record_in_tx(tx, 3)).unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Migration);
    // A new migration below the applied maximum is refused by `plan`.
    assert_eq!(r.plan(&[1, 2, 3, 4]).unwrap(), vec![4]);
    r.run(&[5]).unwrap();
    assert_eq!(
        r.plan(&[1, 2, 3, 4, 5]).unwrap_err().kind(),
        NookErrorKind::Migration
    );
}
