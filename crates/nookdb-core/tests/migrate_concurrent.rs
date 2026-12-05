//! Two threads each call `Runner::run` with disjoint version sets. With
//! an implementation that used separate read+write txns, one of the
//! two `run`s could lost-update the ledger and the final applied list would
//! be a subset of {1,2,3,4}. Because `run` reads, merges and writes in a
//! single write txn, the final list is exactly {1,2,3,4}.

use std::sync::Arc;

use nookdb_core::migrate::Runner;
use nookdb_core::Database;

#[test]
fn concurrent_run_does_not_lose_updates() {
    // Run several rounds — race window is small; loop amplifies the chance
    // that a non-atomic implementation would lost-update at least once across the rounds.
    for round in 0..16 {
        // Fresh ledger each round.
        let dir = tempfile::tempdir().unwrap();
        let db = Arc::new(Database::open(dir.path().join("l.db")).unwrap());

        let db1 = db.clone();
        let h1 = std::thread::spawn(move || {
            Runner::new(&db1).run(&[1, 2]).unwrap();
        });
        let db2 = db.clone();
        let h2 = std::thread::spawn(move || {
            Runner::new(&db2).run(&[3, 4]).unwrap();
        });
        h1.join().unwrap();
        h2.join().unwrap();

        let mut applied = Runner::new(&db).list_applied().unwrap();
        applied.sort_unstable();
        assert_eq!(applied, vec![1, 2, 3, 4], "lost update in round {round}");
    }
}
