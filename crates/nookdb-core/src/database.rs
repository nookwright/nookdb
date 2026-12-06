//! `Database` — top-level handle owning the redb file lock (or, for an
//! in-memory database, the in-memory storage).

use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock, RwLockReadGuard};

use redb::Database as RedbDatabase;

use crate::crypto::{EncryptionKey, Keyring};
use crate::error::NookError;
use crate::notify::{CommitEvent, CommitObserver, Notifier, ObserverHandle};
use crate::storage::{Overlay, ReadTx, WriteTx};

/// Owning handle to a Nook database: a file ([`Database::open`]) or an
/// in-memory database ([`Database::open_in_memory`]).
///
/// A file database holds the OS-level file lock for the duration of its
/// lifetime; drop releases the lock. There is no explicit `close()`
/// method on this type; the NAPI binding implements its own closure
/// semantics on top.
///
/// Both kinds share every code path above the storage layer: redb runs
/// the same B-trees and transactions on top of either a file or a
/// growable byte buffer, so collections, indexes, transactions, live
/// queries, migrations and backups behave identically. Only durability
/// differs: an in-memory database lives exactly as long as its handle.
pub struct Database {
    pub(crate) inner: RedbDatabase,
    /// Which storage backend `inner` runs on.
    backend: Backend,
    notifier: Notifier,
    /// Counts write transactions that reached commit. Bumped while the
    /// writer slot is still held (just before the commit), so a reader
    /// holding the writer slot sees a value that covers every commit.
    /// Lets an [`Overlay`] tell whether its snapshot is still current.
    commit_seq: AtomicU64,
    /// Change log configuration (see [`crate::changelog`]).
    pub(crate) log: crate::changelog::LogState,
    /// Undo and redo stacks (see [`crate::undo`]).
    pub(crate) undo: crate::undo::UndoHistory,
    /// Attachment limits and bookkeeping (see [`crate::attachments`]).
    pub(crate) attachments: crate::attachments::Settings,
    /// The keys of an encrypted database (see [`crate::crypto`]); `None`
    /// when it is not encrypted. Replaced only by a rekey, while it holds
    /// the writer slot: a transaction takes its keys right after starting
    /// (a write transaction after taking the writer slot), under the read
    /// lock, so it always pairs a snapshot with the keys it was written
    /// with.
    crypto: RwLock<Option<Arc<Keyring>>>,
}

/// What a write transaction is, for the undo stacks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum WriteMode {
    /// An ordinary write: may push an undo step.
    Normal,
    /// Applies the top undo step.
    Undo,
    /// Applies the top redo step.
    Redo,
    /// An ordinary write kept out of the undo history: logged, but it
    /// pushes no step and leaves both stacks as they are.
    NoUndo,
}

/// What the commit path captured from one transaction, to finish once the
/// transaction has committed.
struct Tracked {
    diffs: Vec<crate::changelog::DocDiff>,
    reset: bool,
    marked_stale: bool,
}

/// The storage a [`Database`] runs on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Backend {
    /// A redb file on disk.
    File,
    /// A byte buffer in memory ([`crate::memory::MemoryBackend`]): nothing
    /// touches disk.
    Memory,
}

impl Database {
    /// Opens the database at `path`, creating it (and any missing parent
    /// directories) if necessary.
    ///
    /// # Errors
    ///
    /// Returns `NookError::Storage` if the file or parent directories cannot
    /// be created, or if the database file cannot be opened or is locked by
    /// another process.
    pub fn open(path: impl AsRef<Path>) -> Result<Self, NookError> {
        Self::open_with_key(path, None)
    }

    /// Opens the database at `path` like [`Self::open`], encrypted with
    /// `key` (see [`crate::crypto`]), or unencrypted for `None`.
    ///
    /// A new file, or an existing file that holds no data yet, becomes
    /// encrypted with `key`. The key is checked against an encrypted file
    /// before any user data is read.
    ///
    /// # Errors
    ///
    /// As [`Self::open`], plus `NookError::Encryption` when the file is
    /// encrypted and `key` is `None` or wrong, or when `key` is given for an
    /// unencrypted file that already holds data.
    pub fn open_with_key(
        path: impl AsRef<Path>,
        key: Option<&EncryptionKey>,
    ) -> Result<Self, NookError> {
        let path = path.as_ref();
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() && !parent.exists() {
                std::fs::create_dir_all(parent)?;
            }
        }
        let inner = match RedbDatabase::create(path) {
            Ok(inner) => inner,
            // A creation killed before redb wrote its magic number leaves a
            // file redb refuses for good; it holds nothing, so start it over
            // (see `crate::interrupted_create`). Anything else still fails.
            Err(e)
                if crate::interrupted_create::is_invalid_data(&e)
                    && crate::interrupted_create::reset_if_interrupted(path)? =>
            {
                RedbDatabase::create(path).map_err(map_redb_db_error)?
            }
            Err(e) => return Err(map_redb_db_error(e)),
        };
        let crypto = crate::crypto::attach(&inner, key)?;
        let db = Self::with_backend(inner, Backend::File, crypto);
        db.log.set_dormant(crate::changelog::log_exists(&db.inner)?);
        Ok(db)
    }

    /// Opens a new, empty database held entirely in memory. Nothing is
    /// read from or written to disk, and every call returns an independent
    /// database: its contents are gone once the handle is dropped.
    ///
    /// Behaves exactly like a file database otherwise, which makes it a
    /// good fit for tests and for scratch data. Write it to disk with
    /// [`crate::backup_to_path`] if needed.
    ///
    /// # Errors
    ///
    /// Returns `NookError::Storage` if redb cannot initialise the
    /// in-memory storage (in practice only on allocation failure).
    pub fn open_in_memory() -> Result<Self, NookError> {
        Self::open_in_memory_with_key(None)
    }

    /// [`Self::open_in_memory`], encrypted with `key` (`None`: unencrypted).
    /// Mostly useful in tests of code that runs on encrypted databases.
    ///
    /// # Errors
    ///
    /// As [`Self::open_in_memory`].
    pub fn open_in_memory_with_key(key: Option<&EncryptionKey>) -> Result<Self, NookError> {
        let inner = redb::Builder::new()
            .create_with_backend(crate::memory::MemoryBackend::new())
            .map_err(map_redb_db_error)?;
        let crypto = crate::crypto::attach(&inner, key)?;
        Ok(Self::with_backend(inner, Backend::Memory, crypto))
    }

    fn with_backend(inner: RedbDatabase, backend: Backend, crypto: Option<Arc<Keyring>>) -> Self {
        Self {
            inner,
            backend,
            notifier: Notifier::new(),
            commit_seq: AtomicU64::new(0),
            log: crate::changelog::LogState::default(),
            undo: crate::undo::UndoHistory::default(),
            attachments: crate::attachments::Settings::default(),
            crypto: RwLock::new(crypto),
        }
    }

    /// `true` when the database is encrypted (see [`crate::crypto`]).
    #[must_use]
    pub fn is_encrypted(&self) -> bool {
        self.crypto_lock().is_some()
    }

    pub(crate) fn crypto_lock(&self) -> RwLockReadGuard<'_, Option<Arc<Keyring>>> {
        self.crypto
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// The current keys, or `None` for an unencrypted database.
    pub(crate) fn keyring(&self) -> Option<Arc<Keyring>> {
        self.crypto_lock().clone()
    }

    /// Replaces the keys (a rekey, holding the writer slot).
    pub(crate) fn crypto_write(&self) -> std::sync::RwLockWriteGuard<'_, Option<Arc<Keyring>>> {
        self.crypto
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Bumps the commit sequence number (see [`Self::overlay_is_current`]).
    pub(crate) fn bump_commit_seq(&self) {
        self.commit_seq.fetch_add(1, Ordering::SeqCst);
    }

    /// `true` for a database opened with [`Self::open_in_memory`].
    #[must_use]
    pub fn is_in_memory(&self) -> bool {
        self.backend == Backend::Memory
    }

    /// Registers a commit observer.
    /// The returned handle unregisters on drop (RAII).
    #[must_use = "dropping the ObserverHandle immediately unregisters the observer"]
    pub fn add_observer(&self, obs: Arc<dyn CommitObserver>) -> ObserverHandle {
        self.notifier.add_observer(obs)
    }

    /// Runs `f` inside a read transaction (MVCC snapshot). Read
    /// transactions never block writers and may run in parallel with
    /// each other.
    ///
    /// # Errors
    ///
    /// Returns `NookError::Transaction` if the read transaction cannot be
    /// started, or propagates any error returned by `f`.
    pub fn read<F, R>(&self, f: F) -> Result<R, NookError>
    where
        F: FnOnce(&ReadTx) -> Result<R, NookError>,
    {
        let (txn, crypto) = {
            let crypto = self.crypto_lock();
            (
                self.inner.begin_read().map_err(map_redb_tx_error)?,
                crypto.clone(),
            )
        };
        let tx = ReadTx::new(&txn, crypto)?;
        f(&tx)
    }

    /// Runs `f` inside a write transaction. The transaction commits on
    /// `Ok` and rolls back on `Err` or panic.
    ///
    /// Write transactions are serializable: only one runs at a time.
    ///
    /// # Errors
    ///
    /// Returns `NookError::Transaction` if the write transaction cannot be
    /// started or committed, or propagates any error returned by `f`.
    /// Returns `NookError::Storage` or `NookError::Corruption` on
    /// underlying storage failure.
    pub fn write<F, R>(&self, f: F) -> Result<R, NookError>
    where
        F: for<'tx> FnOnce(&mut WriteTx<'tx>) -> Result<R, NookError>,
    {
        self.write_as(WriteMode::Normal, |tx, _| f(tx))
    }

    /// Like [`Self::write`], but the write is kept out of the undo history
    /// (see [`crate::undo`]): it pushes no undo step and does not clear the
    /// redo stack. Meant for writes the user did not make, such as changes
    /// pulled from a server. It is still recorded in the change log.
    ///
    /// Undoing a step that touched a document such a write changed since is
    /// refused as a conflict.
    ///
    /// # Errors
    ///
    /// As [`Self::write`].
    pub fn write_without_undo<F, R>(&self, f: F) -> Result<R, NookError>
    where
        F: for<'tx> FnOnce(&mut WriteTx<'tx>) -> Result<R, NookError>,
    {
        self.write_as(WriteMode::NoUndo, |tx, _| f(tx))
    }

    /// The single commit path behind [`Self::write`], undo and redo.
    ///
    /// When the change log or undo is enabled, captures the transaction's
    /// net document changes just before the commit: change log entries are
    /// written in the same write transaction, and the undo stacks are updated
    /// once it has committed. The undo stacks stay locked from right after
    /// the writer slot is taken until they are updated, so an undo or redo
    /// always moves the step it applied. `f` sees them read-only.
    pub(crate) fn write_as<F, R>(&self, mode: WriteMode, f: F) -> Result<R, NookError>
    where
        F: for<'tx> FnOnce(&mut WriteTx<'tx>, Option<&crate::undo::Stacks>) -> Result<R, NookError>,
    {
        let txn = self.inner.begin_write().map_err(map_redb_tx_error)?;
        // Taken after the writer slot: a rekey swaps the keys while holding it.
        let crypto = self.keyring();
        // Lock order: writer slot, then undo stacks (never the reverse).
        let mut stacks = self.undo.is_enabled().then(|| self.undo.lock());
        // Scope-drop `tx` (whose Tables immutably borrow `&txn`) BEFORE
        // `txn.commit()`/`txn.abort()` consume `txn` by value; `take_touched()`
        // moves the change-set out first so it outlives the drop.
        let (result, touched) = {
            let mut tx = WriteTx::new(&txn, crypto)?;
            let scope = stacks.as_deref().and_then(Option::as_ref);
            let r = f(&mut tx, scope).and_then(|value| {
                crate::attachments::before_commit(&mut tx, self, scope).map(|()| value)
            });
            let t = tx.take_touched();
            let r = match r {
                Ok(value) if !t.is_empty() => self
                    .track(&txn, &tx, &t, scope)
                    .map(|tracked| (value, tracked)),
                Ok(value) => Ok((value, None)),
                Err(e) => Err(e),
            };
            (r, t)
        };
        match result {
            Ok((value, tracked)) => {
                self.commit_seq.fetch_add(1, Ordering::SeqCst);
                txn.commit().map_err(map_redb_commit_error)?;
                if let Some(tracked) = tracked {
                    if tracked.marked_stale {
                        self.log.set_dormant(false);
                    }
                    if let Some(s) = stacks.as_deref_mut().and_then(Option::as_mut) {
                        s.after_commit(mode, tracked.diffs, tracked.reset);
                    }
                }
                if let Some(g) = stacks.take() {
                    self.undo.publish(g.as_ref());
                }
                if !touched.is_empty() {
                    self.notifier.dispatch(&CommitEvent::new(touched));
                }
                Ok(value)
            }
            Err(user_err) => {
                drop(stacks);
                if let Err(abort_err) = txn.abort() {
                    return Err(NookError::Transaction {
                        msg: format!("rollback failed ({abort_err}); original error: {user_err}"),
                    });
                }
                Err(user_err)
            }
        }
    }

    /// Captures what a transaction about to commit changed: change log
    /// entries are written into `txn` here, the changes for the undo stacks
    /// are returned. `None` when neither needs anything.
    fn track(
        &self,
        txn: &redb::WriteTransaction,
        tx: &WriteTx<'_>,
        touched: &[crate::notify::DocChange],
        stacks: Option<&crate::undo::Stacks>,
    ) -> Result<Option<Tracked>, NookError> {
        let log = self.log.options();
        let marked_stale = log.is_none() && self.log.is_dormant();
        if marked_stale {
            crate::changelog::mark_stale(txn)?;
        }
        if log.is_none() && stacks.is_none() {
            return Ok(marked_stale.then(|| Tracked {
                diffs: Vec::new(),
                reset: false,
                marked_stale,
            }));
        }
        let logging = log.is_some();
        // The writer slot is held, so this snapshot is the state the
        // transaction started from.
        let crypto = tx.crypto_arc();
        let snapshot = ReadTx::new(
            &self.inner.begin_read().map_err(map_redb_tx_error)?,
            crypto.clone(),
        )?;
        let captured = crate::changelog::capture(&snapshot, tx, touched, |c| {
            logging || stacks.is_some_and(|s| s.covers(c))
        })?;
        if let Some(opts) = &log {
            crate::changelog::append(txn, &captured, opts, crypto.as_deref())?;
        }
        Ok(Some(Tracked {
            reset: !captured.resets.is_empty(),
            diffs: captured.diffs,
            marked_stale,
        }))
    }

    /// Runs `f` inside a write transaction that is always rolled back,
    /// whether `f` succeeds or fails. Nothing `f` writes is persisted and
    /// no commit observer is notified.
    ///
    /// Useful to evaluate reads against a speculative state: `f` can apply
    /// pending writes and then query the transaction's own view of them.
    /// Like [`Self::write`], it holds the single writer slot while `f` runs.
    ///
    /// # Errors
    ///
    /// Returns `NookError::Transaction` if the write transaction cannot be
    /// started or rolled back, or propagates any error returned by `f`.
    pub fn write_discard<F, R>(&self, f: F) -> Result<R, NookError>
    where
        F: for<'tx> FnOnce(&mut WriteTx<'tx>) -> Result<R, NookError>,
    {
        let txn = self.inner.begin_write().map_err(map_redb_tx_error)?;
        let crypto = self.keyring();
        // `tx` borrows `txn`; drop it before `abort` consumes `txn`. Its
        // change-set is discarded with it.
        let result = {
            let mut tx = WriteTx::new(&txn, crypto)?;
            f(&mut tx)
        };
        if let Err(abort_err) = txn.abort() {
            return Err(NookError::Transaction {
                msg: match result {
                    Ok(_) => format!("rollback failed ({abort_err})"),
                    Err(user_err) => {
                        format!("rollback failed ({abort_err}); original error: {user_err}")
                    }
                },
            });
        }
        result
    }
}

impl Database {
    /// The number of commits this handle has made. Content released during
    /// a write is marked with it (see [`crate::attachments`]).
    pub(crate) fn commit_generation(&self) -> u64 {
        self.commit_seq.load(Ordering::SeqCst)
    }
}

impl Database {
    /// Starts an [`Overlay`] on the latest committed state.
    ///
    /// The snapshot is taken while briefly holding the writer slot, so no
    /// commit is half-way done and the overlay's commit sequence number
    /// matches its snapshot exactly. The slot is released before this
    /// returns: other writers are not blocked while the overlay is open.
    ///
    /// # Errors
    ///
    /// Returns `NookError::Transaction` (or a storage error) if the
    /// transactions needed to take the snapshot cannot be started.
    pub fn begin_overlay(&self) -> Result<Overlay, NookError> {
        let writer = self.inner.begin_write().map_err(map_redb_tx_error)?;
        let seq = self.commit_seq.load(Ordering::SeqCst);
        let crypto = self.keyring();
        let snapshot = self
            .inner
            .begin_read()
            .map_err(map_redb_tx_error)
            .and_then(|txn| ReadTx::new(&txn, crypto));
        writer.abort().map_err(|e| NookError::Transaction {
            msg: format!("rollback failed ({e})"),
        })?;
        Ok(Overlay::new(snapshot?, seq))
    }

    /// `true` when nothing has been committed since `overlay`'s snapshot
    /// was taken, so the snapshot is still the latest committed state.
    #[must_use]
    pub fn overlay_is_current(&self, overlay: &Overlay) -> bool {
        self.commit_seq.load(Ordering::SeqCst) == overlay.seq()
    }

    /// Commits a transaction kept in an [`Overlay`] in one write
    /// transaction (one durable commit), then notifies commit observers
    /// like [`Self::write`].
    ///
    /// If `overlay` is still current once the writer slot is held, its
    /// buffered writes are written as they are. Otherwise (another commit
    /// landed since its snapshot, or `overlay` is `None`) `replay` runs
    /// instead and must redo the transaction's operations against the
    /// latest state; the commit then fails if they no longer succeed.
    ///
    /// # Errors
    ///
    /// As [`Self::write`], plus any error returned by `replay`.
    pub fn commit_overlay<F>(&self, overlay: Option<Overlay>, replay: F) -> Result<(), NookError>
    where
        F: for<'tx> FnOnce(&mut WriteTx<'tx>) -> Result<(), NookError>,
    {
        self.commit_overlay_as(overlay, true, replay)
    }

    /// [`Self::commit_overlay`], kept out of the undo history when
    /// `undoable` is `false` (see [`Self::write_without_undo`]).
    ///
    /// # Errors
    ///
    /// As [`Self::commit_overlay`].
    pub fn commit_overlay_as<F>(
        &self,
        overlay: Option<Overlay>,
        undoable: bool,
        replay: F,
    ) -> Result<(), NookError>
    where
        F: for<'tx> FnOnce(&mut WriteTx<'tx>) -> Result<(), NookError>,
    {
        let mode = if undoable {
            WriteMode::Normal
        } else {
            WriteMode::NoUndo
        };
        self.write_as(mode, |tx, _| match overlay {
            // Holding the writer slot: no commit can land between this
            // check and ours.
            Some(o) if self.overlay_is_current(&o) => {
                let (data, touched) = o.into_parts();
                tx.apply_overlay(data)?;
                tx.set_touched(touched);
                Ok(())
            }
            _ => replay(tx),
        })
    }
}

pub(crate) fn map_redb_db_error(e: redb::DatabaseError) -> NookError {
    match e {
        redb::DatabaseError::Storage(s) => map_redb_storage_error(s),
        other => NookError::Storage(std::io::Error::other(other.to_string())),
    }
}

pub(crate) fn map_redb_storage_error(e: redb::StorageError) -> NookError {
    match e {
        redb::StorageError::Io(io_err) => NookError::Storage(io_err),
        redb::StorageError::Corrupted(msg) => NookError::Corruption { msg },
        other => NookError::Transaction {
            msg: other.to_string(),
        },
    }
}

pub(crate) fn map_redb_table_error(e: redb::TableError) -> NookError {
    match e {
        redb::TableError::Storage(s) => map_redb_storage_error(s),
        other => NookError::Transaction {
            msg: other.to_string(),
        },
    }
}

pub(crate) fn map_redb_tx_error(e: redb::TransactionError) -> NookError {
    match e {
        redb::TransactionError::Storage(s) => map_redb_storage_error(s),
        other => NookError::Transaction {
            msg: other.to_string(),
        },
    }
}

pub(crate) fn map_redb_commit_error(e: redb::CommitError) -> NookError {
    match e {
        redb::CommitError::Storage(s) => map_redb_storage_error(s),
        other => NookError::Transaction {
            msg: other.to_string(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::NookErrorKind;

    /// Tests below exercise transaction semantics, not the file; the
    /// file-specific behaviour (creation, parent dirs, reopen) is tested
    /// on disk explicitly.
    fn fresh_db() -> Database {
        Database::open_in_memory().unwrap()
    }

    // ---- open_in_memory() tests ----

    #[test]
    fn open_in_memory_round_trips_without_a_file() {
        let db = Database::open_in_memory().unwrap();
        assert!(db.is_in_memory());
        db.write(|tx| tx.put("c", b"k", b"v")).unwrap();
        assert_eq!(
            db.read(|tx| tx.get("c", b"k")).unwrap().as_deref(),
            Some(&b"v"[..])
        );
    }

    #[test]
    fn in_memory_databases_are_independent() {
        let a = Database::open_in_memory().unwrap();
        let b = Database::open_in_memory().unwrap();
        a.write(|tx| tx.put("c", b"k", b"a")).unwrap();
        assert_eq!(b.read(|tx| tx.get("c", b"k")).unwrap(), None);
    }

    #[test]
    fn a_file_database_is_not_in_memory() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(dir.path().join("test.db")).unwrap();
        assert!(!db.is_in_memory());
    }

    // ---- open() tests ----

    #[test]
    fn open_creates_file_at_path() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.db");
        assert!(!path.exists());
        let _db = Database::open(&path).unwrap();
        assert!(path.exists());
    }

    #[test]
    fn open_creates_missing_parent_dirs() {
        let dir = tempfile::tempdir().unwrap();
        let nested = dir.path().join("a").join("b").join("c").join("test.db");
        assert!(!nested.exists());
        let _db = Database::open(&nested).unwrap();
        assert!(nested.exists());
    }

    #[test]
    fn open_existing_file_succeeds() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.db");
        {
            let _db = Database::open(&path).unwrap();
        }
        let _db2 = Database::open(&path).unwrap();
        assert!(path.exists());
    }

    // ---- write + read happy path ----

    #[test]
    fn write_then_read_round_trips_a_value() {
        let db = fresh_db();
        db.write(|tx| tx.put("users", b"u1", b"Ali")).unwrap();
        let got = db.read(|tx| tx.get("users", b"u1")).unwrap();
        assert_eq!(got.as_deref(), Some(&b"Ali"[..]));
    }

    #[test]
    fn read_of_missing_key_returns_none() {
        let db = fresh_db();
        let got = db.read(|tx| tx.get("users", b"missing")).unwrap();
        assert_eq!(got, None);
    }

    #[test]
    fn write_get_inside_same_tx_returns_current_value() {
        let db = fresh_db();
        let observed = db
            .write(|tx| {
                tx.put("c", b"k", b"v1")?;
                tx.get("c", b"k")
            })
            .unwrap();
        assert_eq!(observed.as_deref(), Some(&b"v1"[..]));
    }

    #[test]
    fn delete_returns_true_when_key_existed() {
        let db = fresh_db();
        db.write(|tx| tx.put("c", b"k", b"v")).unwrap();
        let removed = db.write(|tx| tx.delete("c", b"k")).unwrap();
        assert!(removed);
        let got = db.read(|tx| tx.get("c", b"k")).unwrap();
        assert_eq!(got, None);
    }

    #[test]
    fn delete_returns_false_when_key_missing() {
        let db = fresh_db();
        let removed = db.write(|tx| tx.delete("c", b"missing")).unwrap();
        assert!(!removed);
    }

    #[test]
    fn list_collection_returns_all_entries_for_that_collection_only() {
        let db = fresh_db();
        db.write(|tx| {
            tx.put("users", b"u1", b"Ali")?;
            tx.put("users", b"u2", b"Veli")?;
            tx.put("posts", b"p1", b"Hello")?;
            Ok(())
        })
        .unwrap();
        let mut users = db.read(|tx| tx.list_collection("users")).unwrap();
        users.sort();
        assert_eq!(
            users,
            vec![
                (b"u1".to_vec(), b"Ali".to_vec()),
                (b"u2".to_vec(), b"Veli".to_vec()),
            ]
        );
        let posts = db.read(|tx| tx.list_collection("posts")).unwrap();
        assert_eq!(posts, vec![(b"p1".to_vec(), b"Hello".to_vec())]);
    }

    #[test]
    fn list_collection_returns_empty_for_unknown_collection() {
        let db = fresh_db();
        let entries = db.read(|tx| tx.list_collection("nope")).unwrap();
        assert_eq!(entries, vec![]);
    }

    // ---- rollback semantics ----

    #[test]
    fn write_rolls_back_when_callback_returns_err() {
        let db = fresh_db();
        let result = db.write(|tx| -> Result<(), NookError> {
            tx.put("c", b"k", b"v")?;
            Err(NookError::Transaction {
                msg: "user-induced rollback".into(),
            })
        });
        assert!(matches!(result, Err(NookError::Transaction { .. })));
        let got = db.read(|tx| tx.get("c", b"k")).unwrap();
        assert_eq!(got, None);
    }

    #[test]
    fn write_rolls_back_when_callback_panics() {
        let db = fresh_db();
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _ = db.write(|tx| -> Result<(), NookError> {
                tx.put("c", b"k", b"v")?;
                panic!("intentional panic");
            });
        }));
        assert!(result.is_err(), "panic should propagate out of write");
        let got = db.read(|tx| tx.get("c", b"k")).unwrap();
        assert_eq!(got, None, "value committed despite panic");
    }

    // ---- persistence ----

    #[test]
    fn writes_persist_across_open_close() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.db");
        {
            let db = Database::open(&path).unwrap();
            db.write(|tx| tx.put("c", b"k", b"persistent")).unwrap();
        }
        {
            let db = Database::open(&path).unwrap();
            let got = db.read(|tx| tx.get("c", b"k")).unwrap();
            assert_eq!(got.as_deref(), Some(&b"persistent"[..]));
        }
    }

    // ---- input validation ----

    #[test]
    fn put_rejects_collection_with_null_byte() {
        let db = fresh_db();
        let err = db.write(|tx| tx.put("bad\0name", b"k", b"v")).unwrap_err();
        assert_eq!(err.kind(), NookErrorKind::InvalidArg);
    }

    #[test]
    fn put_rejects_empty_collection() {
        let db = fresh_db();
        let err = db.write(|tx| tx.put("", b"k", b"v")).unwrap_err();
        assert_eq!(err.kind(), NookErrorKind::InvalidArg);
    }

    // ---- read-tx isolation (MVCC snapshot) ----

    #[test]
    fn read_tx_sees_snapshot_not_later_writes() {
        let db = fresh_db();
        db.write(|tx| tx.put("c", b"k", b"v_old")).unwrap();
        let read_observed: Option<Vec<u8>> = db
            .read(|tx| {
                let snapshot = tx.get("c", b"k")?;
                Ok(snapshot)
            })
            .unwrap();
        assert_eq!(read_observed.as_deref(), Some(&b"v_old"[..]));
    }

    #[test]
    fn list_collection_inside_read_returns_committed_entries() {
        let db = fresh_db();
        db.write(|tx| {
            tx.put("c", b"k1", b"v1")?;
            tx.put("c", b"k2", b"v2")?;
            Ok(())
        })
        .unwrap();
        let entries = db.read(|tx| tx.list_collection("c")).unwrap();
        assert_eq!(entries.len(), 2);
    }

    // ---- post-commit dispatch ----

    use crate::notify::{CommitEvent, CommitObserver};
    use std::sync::{Arc, Mutex};

    #[derive(Default)]
    struct Spy(Mutex<Vec<Vec<String>>>); // one Vec<collection> per received event
    impl CommitObserver for Spy {
        fn on_commit(&self, ev: &CommitEvent) {
            self.0.lock().unwrap().push(
                ev.touched_collections()
                    .into_iter()
                    .map(str::to_string)
                    .collect(),
            );
        }
    }

    #[test]
    fn commit_dispatches_one_event_with_touched_collections() {
        let db = fresh_db();
        let spy = Arc::new(Spy::default());
        let _h = db.add_observer(spy.clone());
        db.write(|tx| {
            tx.put("users", b"u1", b"Ali")?;
            tx.put("posts", b"p1", b"Hi")?;
            Ok(())
        })
        .unwrap();
        let got = spy.0.lock().unwrap().clone();
        assert_eq!(got, vec![vec!["posts".to_string(), "users".to_string()]]);
    }

    #[test]
    fn rollback_and_panic_never_dispatch() {
        let db = fresh_db();
        let spy = Arc::new(Spy::default());
        let _h = db.add_observer(spy.clone());

        let _ = db.write(|tx| -> Result<(), NookError> {
            tx.put("c", b"k", b"v")?;
            Err(NookError::Transaction {
                msg: "rollback".into(),
            })
        });
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _ = db.write(|tx| -> Result<(), NookError> {
                tx.put("c", b"k", b"v")?;
                panic!("boom");
            });
        }));
        assert_eq!(
            spy.0.lock().unwrap().len(),
            0,
            "no dispatch on rollback/panic"
        );
    }

    // ---- write_discard ----

    #[test]
    fn write_discard_returns_value_but_persists_nothing() {
        let db = fresh_db();
        let seen = db
            .write_discard(|tx| {
                tx.put("c", b"k", b"v")?;
                tx.get("c", b"k")
            })
            .unwrap();
        assert_eq!(seen.as_deref(), Some(&b"v"[..]), "closure sees its own put");
        assert_eq!(db.read(|tx| tx.get("c", b"k")).unwrap(), None);
    }

    #[test]
    fn write_discard_propagates_closure_error() {
        let db = fresh_db();
        let err = db
            .write_discard(|tx| -> Result<(), NookError> {
                tx.put("c", b"k", b"v")?;
                Err(NookError::Conflict { msg: "boom".into() })
            })
            .unwrap_err();
        assert!(matches!(err, NookError::Conflict { .. }));
        assert_eq!(db.read(|tx| tx.get("c", b"k")).unwrap(), None);
    }

    #[test]
    fn write_discard_never_dispatches() {
        let db = fresh_db();
        let spy = Arc::new(Spy::default());
        let _h = db.add_observer(spy.clone());
        db.write_discard(|tx| tx.put("c", b"k", b"v")).unwrap();
        assert_eq!(spy.0.lock().unwrap().len(), 0);
        // A later real write is unaffected.
        db.write(|tx| tx.put("c", b"k2", b"v")).unwrap();
        assert_eq!(spy.0.lock().unwrap().len(), 1);
    }

    #[test]
    fn a_no_op_commit_does_not_dispatch() {
        let db = fresh_db();
        let spy = Arc::new(Spy::default());
        let _h = db.add_observer(spy.clone());
        db.write(|_tx| Ok(())).unwrap(); // committed but touched nothing
        assert_eq!(
            spy.0.lock().unwrap().len(),
            0,
            "empty CommitEvent suppressed"
        );
    }
}
