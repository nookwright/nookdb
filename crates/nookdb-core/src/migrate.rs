//! Migration-version ledger.
//!
//! A stable public surface over a `_meta` schema-version ledger. The
//! migration steps themselves are user code that runs elsewhere (the
//! `nookdb` package runs them inside a write transaction); this module
//! decides which versions are pending ([`Runner::plan`]) and records
//! applied versions, either atomically with a migration's own writes
//! ([`Runner::record_in_tx`]) or on their own ([`Runner::run`]).

use crate::database::Database;
use crate::error::NookError;
use crate::storage::WriteTx;

/// Reserved internal collection holding the migration ledger.
///
/// It shares the single `entries` keyspace (composite key) with user collections,
/// so a user collection with this name would alias the ledger: schemas
/// may not declare it and the raw binding API refuses to write to it.
pub const META_COLLECTION: &str = "_meta";

/// Returns `true` if `name` is a collection reserved for internal use.
#[must_use]
pub fn is_reserved_collection(name: &str) -> bool {
    name == META_COLLECTION
}
const APPLIED_KEY: &[u8] = b"applied_versions";

/// Snapshot of the current migration-ledger state.
pub struct MigrationStatus {
    /// The highest version number that has been applied, or 0 if none.
    pub current_version: u32,
    /// The number of migration versions that have been applied.
    pub applied_count: usize,
}

/// Migration-version ledger runner.
///
/// Maintains a JSON ledger of applied version numbers in the `_meta`
/// collection. It tracks versions only; running the actual migration
/// steps is up to the caller.
///
/// # Examples
///
/// ```
/// use nookdb_core::Database;
/// use nookdb_core::migrate::Runner;
/// # let dir = tempfile::tempdir().unwrap();
/// let db = Database::open(dir.path().join("m.db")).unwrap();
/// let r = Runner::new(&db);
/// assert_eq!(r.status().unwrap().current_version, 0);
/// assert_eq!(r.list_pending(&[1, 2]).unwrap(), vec![1, 2]);
/// r.run(&[1, 2]).unwrap();
/// assert_eq!(r.list_applied().unwrap(), vec![1, 2]);
/// assert_eq!(r.status().unwrap().current_version, 2);
/// ```
pub struct Runner<'a> {
    db: &'a Database,
}

impl<'a> Runner<'a> {
    /// Creates a new `Runner` bound to the given database.
    #[must_use]
    pub const fn new(db: &'a Database) -> Self {
        Self { db }
    }

    fn applied(&self) -> Result<Vec<u32>, NookError> {
        let raw = self.db.read(|tx| tx.get(META_COLLECTION, APPLIED_KEY))?;
        decode_ledger(raw.as_deref())
    }

    /// Returns the list of applied migration version numbers in ascending
    /// order.
    ///
    /// # Errors
    ///
    /// Returns `NookError::Migration` if the ledger is corrupt, or a
    /// storage error if the underlying read fails.
    pub fn list_applied(&self) -> Result<Vec<u32>, NookError> {
        self.applied()
    }

    /// Returns a snapshot of the current migration state.
    ///
    /// # Errors
    ///
    /// Returns `NookError::Migration` if the ledger is corrupt, or a
    /// storage error if the underlying read fails.
    pub fn status(&self) -> Result<MigrationStatus, NookError> {
        let a = self.applied()?;
        Ok(MigrationStatus {
            current_version: a.iter().copied().max().unwrap_or(0),
            applied_count: a.len(),
        })
    }

    /// Returns the versions in `all` that have not yet been applied,
    /// in the same order as given.
    ///
    /// # Errors
    ///
    /// Returns `NookError::Migration` if the ledger is corrupt, or a
    /// storage error if the underlying read fails.
    pub fn list_pending(&self, all: &[u32]) -> Result<Vec<u32>, NookError> {
        let a = self.applied()?;
        Ok(all.iter().copied().filter(|v| !a.contains(v)).collect())
    }

    /// Records the pending subset of `all` as applied (idempotent). There
    /// is no migration-step type: this only maintains the version ledger.
    ///
    /// Already-applied versions in `all` are silently skipped; the call
    /// is safe to repeat with the same arguments.
    ///
    /// The read-merge-write happens in a single write
    /// transaction so concurrent `run`s cannot lost-update the ledger.
    /// See `tests/migrate_concurrent.rs`.
    ///
    /// # Errors
    ///
    /// Returns `NookError::Migration` if the ledger is corrupt or cannot be
    /// serialised, or a storage error if the underlying write fails.
    pub fn run(&self, all: &[u32]) -> Result<(), NookError> {
        self.db.write(|tx| {
            let mut a = applied_in_tx(tx)?;
            let initial_len = a.len();
            for v in all {
                if !a.contains(v) {
                    a.push(*v);
                }
            }
            if a.len() == initial_len {
                return Ok(());
            }
            write_ledger(tx, a)
        })
    }

    /// Checks a migration list against the ledger and returns its pending
    /// versions in ascending order, the order to run them in.
    ///
    /// Applied versions that are missing from `all` are ignored (a
    /// migration may be deleted from the code once every database has run
    /// it).
    ///
    /// # Errors
    ///
    /// Returns `NookError::Migration` if a version is 0, appears more than
    /// once, or is pending while a higher version is already applied
    /// (versions must only grow, or databases would run migrations in
    /// different orders), or if the ledger is corrupt. Storage errors
    /// propagate.
    pub fn plan(&self, all: &[u32]) -> Result<Vec<u32>, NookError> {
        let mut sorted = all.to_vec();
        sorted.sort_unstable();
        for pair in sorted.windows(2) {
            if pair[0] == pair[1] {
                return Err(NookError::Migration {
                    msg: format!("migration version {} appears more than once", pair[0]),
                });
            }
        }
        if sorted.first() == Some(&0) {
            return Err(NookError::Migration {
                msg: "migration versions must be at least 1".to_string(),
            });
        }
        let applied = self.applied()?;
        let highest = applied.iter().copied().max().unwrap_or(0);
        let pending: Vec<u32> = sorted
            .into_iter()
            .filter(|v| !applied.contains(v))
            .collect();
        if let Some(low) = pending.first().filter(|v| **v < highest) {
            return Err(NookError::Migration {
                msg: format!(
                    "migration {low} is pending but version {highest} is already applied;                      new migrations need a version higher than every applied one"
                ),
            });
        }
        Ok(pending)
    }

    /// Records `version` as applied inside the caller's write transaction,
    /// so the ledger entry commits or rolls back together with the
    /// migration's own writes.
    ///
    /// # Errors
    ///
    /// Returns `NookError::Migration` if `version` is already applied (as
    /// seen by `tx`) or the ledger is corrupt. Storage errors propagate.
    pub fn record_in_tx(tx: &mut WriteTx<'_>, version: u32) -> Result<(), NookError> {
        let mut a = applied_in_tx(tx)?;
        if a.contains(&version) {
            return Err(NookError::Migration {
                msg: format!("migration {version} is already applied"),
            });
        }
        a.push(version);
        write_ledger(tx, a)
    }
}

fn decode_ledger(raw: Option<&[u8]>) -> Result<Vec<u32>, NookError> {
    raw.map_or_else(
        || Ok(vec![]),
        |b| {
            serde_json::from_slice(b).map_err(|e| NookError::Migration {
                msg: format!("corrupt ledger: {e}"),
            })
        },
    )
}

fn applied_in_tx(tx: &WriteTx<'_>) -> Result<Vec<u32>, NookError> {
    decode_ledger(tx.get(META_COLLECTION, APPLIED_KEY)?.as_deref())
}

fn write_ledger(tx: &mut WriteTx<'_>, mut applied: Vec<u32>) -> Result<(), NookError> {
    applied.sort_unstable();
    applied.dedup();
    let bytes =
        serde_json::to_vec(&applied).map_err(|e| NookError::Migration { msg: e.to_string() })?;
    tx.put(META_COLLECTION, APPLIED_KEY, &bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::Database;

    fn db() -> (tempfile::TempDir, Database) {
        let d = tempfile::tempdir().unwrap();
        let db = Database::open(d.path().join("t.db")).unwrap();
        (d, db)
    }

    #[test]
    fn meta_collection_is_reserved_and_user_names_are_not() {
        assert!(is_reserved_collection("_meta"));
        assert!(!is_reserved_collection("meta"));
        assert!(!is_reserved_collection("users"));
    }

    #[test]
    fn status_starts_at_zero_and_run_advances_version() {
        let (_d, db) = db();
        let r = Runner::new(&db);
        assert_eq!(r.status().unwrap().current_version, 0);
        assert_eq!(r.list_applied().unwrap(), Vec::<u32>::new());
        assert_eq!(r.list_pending(&[1, 2]).unwrap(), vec![1, 2]);
        r.run(&[1, 2]).unwrap();
        assert_eq!(r.status().unwrap().current_version, 2);
        assert_eq!(r.list_applied().unwrap(), vec![1, 2]);
        assert_eq!(r.list_pending(&[1, 2, 3]).unwrap(), vec![3]);
    }

    #[test]
    fn plan_returns_pending_versions_in_ascending_order() {
        let (_d, db) = db();
        let r = Runner::new(&db);
        assert_eq!(r.plan(&[3, 1, 2]).unwrap(), vec![1, 2, 3]);
        r.run(&[1, 2]).unwrap();
        assert_eq!(r.plan(&[3, 1, 2, 4]).unwrap(), vec![3, 4]);
        assert_eq!(r.plan(&[1, 2]).unwrap(), Vec::<u32>::new());
    }

    #[test]
    fn plan_rejects_duplicates_zero_and_versions_below_the_applied_maximum() {
        let (_d, db) = db();
        let r = Runner::new(&db);
        let msg = |e: NookError| {
            assert_eq!(e.kind(), crate::error::NookErrorKind::Migration);
            e.to_string()
        };
        assert!(msg(r.plan(&[1, 2, 1]).unwrap_err()).contains("more than once"));
        assert!(msg(r.plan(&[0]).unwrap_err()).contains("at least 1"));
        r.run(&[1, 3]).unwrap();
        let m = msg(r.plan(&[1, 2, 3]).unwrap_err());
        assert!(m.contains('2') && m.contains('3'), "{m}");
    }

    #[test]
    fn record_in_tx_is_atomic_with_the_transaction() {
        let (_d, db) = db();
        let r = Runner::new(&db);
        let err = db
            .write(|tx| -> Result<(), NookError> {
                Runner::record_in_tx(tx, 1)?;
                tx.put("c", b"k", b"v")?;
                Err(NookError::Conflict { msg: "boom".into() })
            })
            .unwrap_err();
        assert!(matches!(err, NookError::Conflict { .. }));
        assert_eq!(r.list_applied().unwrap(), Vec::<u32>::new());
        db.write(|tx| {
            Runner::record_in_tx(tx, 2)?;
            Runner::record_in_tx(tx, 1)
        })
        .unwrap();
        assert_eq!(r.list_applied().unwrap(), vec![1, 2]);
        let e = db.write(|tx| Runner::record_in_tx(tx, 2)).unwrap_err();
        assert_eq!(e.kind(), crate::error::NookErrorKind::Migration);
        assert!(e.to_string().contains("already applied"), "{e}");
    }

    #[test]
    fn run_is_idempotent_for_already_applied_versions() {
        let (_d, db) = db();
        let r = Runner::new(&db);
        r.run(&[1]).unwrap();
        r.run(&[1]).unwrap(); // no-op, no error
        assert_eq!(r.status().unwrap().current_version, 1);
    }
}
