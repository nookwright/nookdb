//! Recovery of a database file whose creation was interrupted.
//!
//! redb creates a database in place. It sizes the new file, writes its
//! header (without the magic number) and allocator pages, syncs them, and
//! only then writes the magic number as the last step. A process killed
//! (or a machine that loses power) before that last step leaves a file
//! that redb refuses on every later open with `InvalidData`: the path can
//! never be opened again, although nothing was ever stored in it.
//!
//! Such a file is recognised byte for byte. Its length is the length redb
//! gives a new file, and every byte is either zero or the byte redb writes
//! there before the magic number. The reference image is taken by creating
//! a database in memory with the same redb build and recording the storage
//! just before the magic number is written, so it follows whatever redb
//! version is in use. A file that matches holds no information beyond that
//! empty skeleton: emptying it loses nothing, and redb then creates the
//! database afresh. Any other file is left untouched and the open fails as
//! before.
//!
//! The check runs while holding the same exclusive file lock redb takes
//! ([`redb::backends::FileBackend`]), so a creation still in progress in
//! another process is never mistaken for an interrupted one.

use std::fs::OpenOptions;
use std::io;
use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};

use redb::StorageBackend;

use crate::database::map_redb_db_error;
use crate::error::NookError;

/// `true` for the error redb returns when a file does not start with its
/// magic number (or is empty and may not be initialised).
pub fn is_invalid_data(e: &redb::DatabaseError) -> bool {
    matches!(
        e,
        redb::DatabaseError::Storage(redb::StorageError::Io(io))
            if io.kind() == io::ErrorKind::InvalidData
    )
}

/// Empties the file at `path` when it is provably a database whose creation
/// was interrupted (see the module documentation), so that the next
/// `redb::Database::create` initialises it. Returns `true` when it did.
///
/// Returns `false`, touching nothing, when the file is open in another
/// process or handle, or when its content is anything else.
pub fn reset_if_interrupted(path: &Path) -> Result<bool, NookError> {
    let file = OpenOptions::new().read(true).write(true).open(path)?;
    let backend = match redb::backends::FileBackend::new(file) {
        Ok(backend) => backend,
        // Someone holds the file: it is not ours to judge.
        Err(redb::DatabaseError::DatabaseAlreadyOpen) => return Ok(false),
        Err(e) => return Err(map_redb_db_error(e)),
    };
    let len = backend.len()?;
    let Some(reference) = reference_image() else {
        return Ok(false);
    };
    if len == 0 || len != reference.len() as u64 {
        return Ok(false);
    }
    let current = backend.read(0, reference.len())?;
    if !is_unfinished_skeleton(&current, &reference) {
        return Ok(false);
    }
    backend.set_len(0)?;
    backend.sync_data(false)?;
    Ok(true)
}

/// `true` when every byte of `current` is zero or equal to the byte of
/// `reference` at the same offset: a state some prefix of redb's writes
/// during creation can leave behind, and nothing more.
fn is_unfinished_skeleton(current: &[u8], reference: &[u8]) -> bool {
    current.len() == reference.len()
        && current
            .iter()
            .zip(reference)
            .all(|(&c, &r)| c == 0 || c == r)
}

/// The storage of a new database just before redb writes the magic number,
/// or `None` when it cannot be recorded faithfully (in which case nothing
/// is ever reset).
fn reference_image() -> Option<Vec<u8>> {
    let state = Arc::new(Mutex::new(Recording::default()));
    let backend = Recorder {
        state: Arc::clone(&state),
    };
    // Dropping the database again is all that is needed: the recording is
    // complete once creation returns.
    drop(redb::Builder::new().create_with_backend(backend).ok()?);
    let recording = Arc::try_unwrap(state)
        .ok()?
        .into_inner()
        .unwrap_or_else(PoisonError::into_inner);
    let snapshot = recording.snapshot?;
    (recording.faithful && snapshot.first() == Some(&0)).then_some(snapshot)
}

#[derive(Debug)]
struct Recording {
    bytes: Vec<u8>,
    /// The storage just before the first write that made byte 0 (the start
    /// of the magic number) non-zero.
    snapshot: Option<Vec<u8>>,
    /// `false` once a write before the snapshot replaced a non-zero byte by
    /// another value, or the storage shrank: then a crashed creation could
    /// leave bytes the snapshot does not show, and it must not be used.
    faithful: bool,
}

impl Default for Recording {
    fn default() -> Self {
        Self {
            bytes: Vec::new(),
            snapshot: None,
            faithful: true,
        }
    }
}

/// An in-memory [`StorageBackend`] that records [`Recording::snapshot`].
#[derive(Debug)]
struct Recorder {
    state: Arc<Mutex<Recording>>,
}

impl Recorder {
    fn lock(&self) -> std::sync::MutexGuard<'_, Recording> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

fn out_of_range() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, "access out of range")
}

fn range(offset: u64, len: usize, size: usize) -> io::Result<std::ops::Range<usize>> {
    let start = usize::try_from(offset).map_err(|_| out_of_range())?;
    let end = start
        .checked_add(len)
        .filter(|&end| end <= size)
        .ok_or_else(out_of_range)?;
    Ok(start..end)
}

impl StorageBackend for Recorder {
    fn len(&self) -> io::Result<u64> {
        Ok(self.lock().bytes.len() as u64)
    }

    fn read(&self, offset: u64, len: usize) -> io::Result<Vec<u8>> {
        let state = self.lock();
        let r = range(offset, len, state.bytes.len())?;
        Ok(state.bytes[r].to_vec())
    }

    fn set_len(&self, len: u64) -> io::Result<()> {
        let len = usize::try_from(len).map_err(|_| out_of_range())?;
        let mut state = self.lock();
        if state.snapshot.is_none() && len < state.bytes.len() {
            state.faithful = false;
        }
        state.bytes.resize(len, 0);
        drop(state);
        Ok(())
    }

    fn sync_data(&self, _eventual: bool) -> io::Result<()> {
        Ok(())
    }

    fn write(&self, offset: u64, data: &[u8]) -> io::Result<()> {
        let mut state = self.lock();
        let r = range(offset, data.len(), state.bytes.len())?;
        if state.snapshot.is_none() {
            if r.start == 0 && data.first().is_some_and(|&b| b != 0) {
                state.snapshot = Some(state.bytes.clone());
            } else if state.bytes[r.clone()]
                .iter()
                .zip(data)
                .any(|(&old, &new)| old != 0 && old != new)
            {
                state.faithful = false;
            }
        }
        state.bytes[r].copy_from_slice(data);
        drop(state);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Database;

    fn write_file(path: &Path, bytes: &[u8]) {
        std::fs::write(path, bytes).unwrap();
    }

    #[test]
    fn reference_image_is_a_header_without_magic_number() {
        let reference = reference_image().expect("recordable with this redb");
        assert!(reference.len() > 4096, "redb reserves its first regions");
        assert!(
            reference[..9].iter().all(|&b| b == 0),
            "no magic number yet"
        );
        assert!(
            reference.iter().any(|&b| b != 0),
            "header and allocator pages"
        );
        // Deterministic: the same skeleton every time.
        assert_eq!(reference_image().unwrap(), reference);
    }

    /// Regression: a file left by a creation killed after its header and
    /// allocator pages were written, but before the magic number, could
    /// never be opened again ("storage error: invalid data").
    #[test]
    fn opens_a_file_whose_creation_stopped_before_the_magic_number() {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("unfinished.db");
        write_file(&path, &reference_image().unwrap());

        let db = Database::open(&path).expect("an unfinished creation reopens");
        db.write(|tx| tx.put("c", b"k", b"v")).unwrap();
        drop(db);
        let db = Database::open(&path).unwrap();
        assert_eq!(
            db.read(|tx| tx.get("c", b"k")).unwrap().as_deref(),
            Some(&b"v"[..])
        );
    }

    /// Regression: the same, killed right after the file was sized (all
    /// zeros), and every partial set of the skeleton's writes in between.
    #[test]
    fn opens_a_file_whose_creation_stopped_at_any_earlier_write() {
        let reference = reference_image().unwrap();
        let dir = tempfile::TempDir::new().unwrap();
        // All zeros, the first page only, everything but the first page.
        let mut first_page = vec![0; reference.len()];
        first_page[..4096].copy_from_slice(&reference[..4096]);
        let mut rest = reference.clone();
        rest[..4096].fill(0);
        for (i, image) in [vec![0; reference.len()], first_page, rest]
            .iter()
            .enumerate()
        {
            let path = dir.path().join(format!("partial-{i}.db"));
            write_file(&path, image);
            Database::open(&path).unwrap_or_else(|e| panic!("image {i}: {e}"));
        }
    }

    #[test]
    fn leaves_any_other_file_untouched() {
        let reference = reference_image().unwrap();
        let dir = tempfile::TempDir::new().unwrap();
        let mut one_byte_off = reference.clone();
        // A byte the skeleton leaves zero, now holding something.
        let free = reference.iter().rposition(|&b| b == 0).unwrap();
        one_byte_off[free] = 0x5a;
        let mut longer = reference.clone();
        longer.push(0);
        let images = [
            one_byte_off,
            longer,
            reference[..reference.len() - 1].to_vec(),
            b"{\"not\":\"a database\"}".to_vec(),
            vec![0; 4096],
        ];
        for (i, image) in images.iter().enumerate() {
            let path = dir.path().join(format!("other-{i}.db"));
            write_file(&path, image);
            let err = Database::open(&path)
                .err()
                .unwrap_or_else(|| panic!("image {i} opened"));
            assert_eq!(err.kind(), crate::NookErrorKind::Storage, "image {i}");
            assert_eq!(&std::fs::read(&path).unwrap(), image, "image {i} changed");
        }
    }

    #[test]
    fn never_touches_a_file_held_by_another_handle() {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("held.db");
        let db = Database::open(&path).unwrap();
        db.write(|tx| tx.put("c", b"k", b"v")).unwrap();
        assert!(!reset_if_interrupted(&path).unwrap());
        assert_eq!(
            db.read(|tx| tx.get("c", b"k")).unwrap().as_deref(),
            Some(&b"v"[..])
        );
    }

    #[test]
    fn leaves_a_real_database_alone() {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("real.db");
        drop(Database::open(&path).unwrap());
        let before = std::fs::read(&path).unwrap();
        assert!(!reset_if_interrupted(&path).unwrap());
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }
}
