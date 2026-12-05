//! In-memory storage backend for [`crate::Database::open_in_memory`].
//!
//! redb runs its B-trees on any [`redb::StorageBackend`]: a byte array
//! with `len`/`read`/`write`/`set_len`. This one keeps that array in a
//! `Vec<u8>`. redb ships a similar backend, but it grows the array one
//! byte at a time; this one resizes it in one step, which matters because
//! redb reserves its first regions up front when a database is created.

use std::io;
use std::sync::{PoisonError, RwLock};

/// A growable byte array behind a lock: the whole "file" of an in-memory
/// database. Dropped with the database.
#[derive(Debug, Default)]
pub struct MemoryBackend {
    bytes: RwLock<Vec<u8>>,
}

impl MemoryBackend {
    pub fn new() -> Self {
        Self::default()
    }
}

fn out_of_range(offset: u64, len: usize, size: usize) -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidInput,
        format!(
            "in-memory storage access out of range: {len} bytes at offset {offset}, size {size}"
        ),
    )
}

/// The byte range `[offset, offset + len)` of a buffer of `size` bytes,
/// or an error when it does not fit.
fn range(offset: u64, len: usize, size: usize) -> io::Result<std::ops::Range<usize>> {
    let start = usize::try_from(offset).map_err(|_| out_of_range(offset, len, size))?;
    let end = start
        .checked_add(len)
        .filter(|&end| end <= size)
        .ok_or_else(|| out_of_range(offset, len, size))?;
    Ok(start..end)
}

impl redb::StorageBackend for MemoryBackend {
    fn len(&self) -> io::Result<u64> {
        let bytes = self.bytes.read().unwrap_or_else(PoisonError::into_inner);
        Ok(bytes.len() as u64)
    }

    fn read(&self, offset: u64, len: usize) -> io::Result<Vec<u8>> {
        let bytes = self.bytes.read().unwrap_or_else(PoisonError::into_inner);
        let r = range(offset, len, bytes.len())?;
        Ok(bytes[r].to_vec())
    }

    fn set_len(&self, len: u64) -> io::Result<()> {
        let len = usize::try_from(len).map_err(|_| {
            io::Error::new(
                io::ErrorKind::OutOfMemory,
                format!("in-memory database cannot grow to {len} bytes"),
            )
        })?;
        self.bytes
            .write()
            .unwrap_or_else(PoisonError::into_inner)
            .resize(len, 0);
        Ok(())
    }

    fn sync_data(&self, _eventual: bool) -> io::Result<()> {
        // Nothing to make durable.
        Ok(())
    }

    fn write(&self, offset: u64, data: &[u8]) -> io::Result<()> {
        let mut bytes = self.bytes.write().unwrap_or_else(PoisonError::into_inner);
        let r = range(offset, data.len(), bytes.len())?;
        bytes[r].copy_from_slice(data);
        drop(bytes);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use redb::StorageBackend;

    #[test]
    fn grows_zero_filled_and_reads_back_writes() {
        let b = MemoryBackend::new();
        assert_eq!(b.len().unwrap(), 0);
        b.set_len(8).unwrap();
        assert_eq!(b.read(0, 8).unwrap(), vec![0; 8]);
        b.write(2, b"abc").unwrap();
        assert_eq!(b.read(1, 5).unwrap(), b"\0abc\0".to_vec());
        b.set_len(4).unwrap();
        assert_eq!(b.read(0, 4).unwrap(), b"\0\0ab".to_vec());
    }

    #[test]
    fn rejects_out_of_range_access() {
        let b = MemoryBackend::new();
        b.set_len(4).unwrap();
        assert!(b.read(2, 3).is_err());
        assert!(b.write(4, b"x").is_err());
        assert!(b.read(u64::MAX, 1).is_err());
        assert!(b.read(0, 4).is_ok());
    }
}
