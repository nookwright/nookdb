//! Portable `.nbkp` backup and restore.
//!
//! Online logical export of all entries via a redb read-txn snapshot;
//! restore replays into a single redb write transaction. The Rust core
//! is schema-agnostic — the schema hash, when known to the caller, is
//! recorded in the backup header.
//!
//! # Format
//!
//! ```text
//! version 1: header | entry frames | sentinel | crc32
//! version 2: header | flags | [key header] | entry frames | sentinel
//!            | [attachment frames | sentinel] | crc32
//! ```
//!
//! Version 2 adds a `flags` byte after the version 1 header, naming the
//! optional parts that follow:
//!
//! - [`FLAG_ENCRYPTED`]: the backup was made from an encrypted database
//!   (see [`crate::crypto`]). The database's key header (salt and key check
//!   value, nothing secret) follows the flags, and every entry and
//!   attachment row is copied as stored, encrypted.
//! - [`FLAG_ATTACHMENTS`]: an attachment section follows the entries: the
//!   rows of the attachment table (content chunks and their bookkeeping,
//!   see [`crate::attachments`]) as frames of the same `key | value` shape.
//!
//! A version 2 file sets at least one flag and no unknown one. An
//! unencrypted database without attachments is still written as version 1,
//! so such backups stay readable by older releases; both versions restore.
//!
//! # Encrypted backups
//!
//! Restoring checks the backup's key before writing anything. When the
//! backup or the target is encrypted, every entry and attachment content is
//! decrypted with the backup's key (if any) and stored with the target's
//! keys (if any): so an unencrypted backup restored into an encrypted
//! database is encrypted, and an encrypted backup restored into an
//! unencrypted database (given its key) is decrypted.

use std::collections::BTreeSet;
use std::fs::{self, File};
use std::io::{BufReader, BufWriter, Write as _};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::codec::collection_of_composite;
use crate::crypto::keyring::HEADER_LEN as KEY_HEADER_LEN;
use crate::crypto::{EncryptionKey, Keyring};
use crate::database::Database;
use crate::error::NookError;
use crate::schema::ir::SchemaIr;

const MAGIC: &[u8; 8] = b"NOOKBKUP";
const FORMAT_VER: u16 = 1;
/// The format version with a flags byte (see the [module docs](self)).
pub const FORMAT_VER_FLAGS: u16 = 2;
/// Version 2 flag: made from an encrypted database; the key header follows
/// the flags byte.
pub const FLAG_ENCRYPTED: u8 = 0b01;
/// Version 2 flag: an attachment section follows the entries.
pub const FLAG_ATTACHMENTS: u8 = 0b10;

/// The redb major.minor marker recorded in the header. Informational; the
/// logical backup format does not depend on redb internals.
const REDB_MARKER: u32 = 0x0200_0000;

/// Largest key or value a backup frame may declare (256 MiB).
///
/// A length field is read before the checksum can be verified, so a crafted
/// or corrupt file could otherwise force an allocation of up to 4 GiB per
/// frame. Writers refuse to produce larger frames for the same reason.
pub const MAX_FRAME_LEN: usize = 256 * 1024 * 1024;

/// Backup header. All multi-byte integers are big-endian.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct BackupHeader {
    pub format_ver: u16,
    pub created_ms: u64,
    pub schema_hash: Option<[u8; 32]>,
    pub redb_marker: u32,
    pub entry_count_hint: u64,
    /// The key header of the encrypted database the backup was made from
    /// (version 2 with [`FLAG_ENCRYPTED`]); `None` otherwise.
    pub key_header: Option<Vec<u8>>,
    /// An attachment section follows the entries (version 2 with
    /// [`FLAG_ATTACHMENTS`]).
    pub attachments: bool,
}

impl BackupHeader {
    /// Total on-disk size of the header, in bytes.
    #[cfg(test)]
    pub(crate) const SIZE: usize = 8 + 2 + 8 + 1 + 32 + 4 + 8;

    /// The version 2 flags byte this header describes.
    const fn flags(&self) -> u8 {
        let mut flags = 0;
        if self.key_header.is_some() {
            flags |= FLAG_ENCRYPTED;
        }
        if self.attachments {
            flags |= FLAG_ATTACHMENTS;
        }
        flags
    }

    pub(crate) fn write_to<W: std::io::Write>(&self, w: &mut W) -> std::io::Result<()> {
        w.write_all(MAGIC)?;
        w.write_all(&self.format_ver.to_be_bytes())?;
        w.write_all(&self.created_ms.to_be_bytes())?;
        if let Some(h) = self.schema_hash {
            w.write_all(&[1u8])?;
            w.write_all(&h)?;
        } else {
            w.write_all(&[0u8])?;
            w.write_all(&[0u8; 32])?;
        }
        w.write_all(&self.redb_marker.to_be_bytes())?;
        w.write_all(&self.entry_count_hint.to_be_bytes())?;
        let flags = self.flags();
        if self.format_ver == FORMAT_VER_FLAGS {
            w.write_all(&[flags])?;
            if let Some(kh) = &self.key_header {
                w.write_all(kh)?;
            }
        } else if flags != 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "a version 1 backup cannot hold encrypted data or attachments",
            ));
        }
        Ok(())
    }

    pub(crate) fn read_from<R: std::io::Read>(r: &mut R) -> Result<Self, NookError> {
        let mut magic = [0u8; 8];
        read_exact_or_truncated(r, &mut magic)?;
        if &magic != MAGIC {
            return Err(NookError::Corruption {
                msg: "invalid backup magic".into(),
            });
        }
        let mut fv = [0u8; 2];
        read_exact_or_truncated(r, &mut fv)?;
        let format_ver = u16::from_be_bytes(fv);
        if format_ver != FORMAT_VER && format_ver != FORMAT_VER_FLAGS {
            return Err(NookError::Corruption {
                msg: format!("unsupported backup format version {format_ver}"),
            });
        }
        let mut cm = [0u8; 8];
        read_exact_or_truncated(r, &mut cm)?;
        let created_ms = u64::from_be_bytes(cm);
        let mut sp = [0u8; 1];
        read_exact_or_truncated(r, &mut sp)?;
        let mut sh = [0u8; 32];
        read_exact_or_truncated(r, &mut sh)?;
        let schema_hash = match sp[0] {
            0 => None,
            1 => Some(sh),
            other => {
                return Err(NookError::Corruption {
                    msg: format!("invalid schema_present byte {other}"),
                });
            }
        };
        let mut rm = [0u8; 4];
        read_exact_or_truncated(r, &mut rm)?;
        let redb_marker = u32::from_be_bytes(rm);
        let mut ec = [0u8; 8];
        read_exact_or_truncated(r, &mut ec)?;
        let entry_count_hint = u64::from_be_bytes(ec);
        let flags = if format_ver == FORMAT_VER_FLAGS {
            let mut flags = [0u8; 1];
            read_exact_or_truncated(r, &mut flags)?;
            let flags = flags[0];
            if flags == 0 || flags & !(FLAG_ENCRYPTED | FLAG_ATTACHMENTS) != 0 {
                return Err(NookError::Corruption {
                    msg: format!("invalid backup flags {flags:#04x}"),
                });
            }
            flags
        } else {
            0
        };
        let key_header = if flags & FLAG_ENCRYPTED != 0 {
            let mut kh = vec![0u8; KEY_HEADER_LEN];
            read_exact_or_truncated(r, &mut kh)?;
            Some(kh)
        } else {
            None
        };
        Ok(Self {
            format_ver,
            created_ms,
            schema_hash,
            redb_marker,
            entry_count_hint,
            key_header,
            attachments: flags & FLAG_ATTACHMENTS != 0,
        })
    }
}

fn read_exact_or_truncated<R: std::io::Read>(r: &mut R, buf: &mut [u8]) -> Result<(), NookError> {
    r.read_exact(buf).map_err(|e| match e.kind() {
        std::io::ErrorKind::UnexpectedEof => NookError::Corruption {
            msg: "truncated backup stream".into(),
        },
        _ => NookError::Storage(e),
    })
}

/// Encodes a frame length, refusing anything above [`MAX_FRAME_LEN`] (which
/// restore would reject).
fn frame_len(len: usize, what: &str) -> std::io::Result<[u8; 4]> {
    if len > MAX_FRAME_LEN {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!(
                "{what} of {len} bytes exceeds the backup frame limit of {MAX_FRAME_LEN} bytes"
            ),
        ));
    }
    u32::try_from(len).map(u32::to_be_bytes).map_err(|_| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!("{what} of {len} bytes does not fit a backup frame"),
        )
    })
}

/// Writes one entry: `key_len u32 BE | key | value_len u32 BE | value`.
/// `key.len()` must be > 0 — a zero-length key is reserved for the sentinel.
///
/// # Errors
///
/// `InvalidInput` if the key or value exceeds [`MAX_FRAME_LEN`]; otherwise
/// any error from `w`.
pub(crate) fn write_entry<W: std::io::Write>(
    w: &mut W,
    key: &[u8],
    value: &[u8],
) -> std::io::Result<()> {
    debug_assert!(!key.is_empty(), "entry key must be non-empty");
    w.write_all(&frame_len(key.len(), "key")?)?;
    w.write_all(key)?;
    w.write_all(&frame_len(value.len(), "value")?)?;
    w.write_all(value)?;
    Ok(())
}

/// Writes the end-of-entries sentinel: a single `u32 BE = 0` key length.
pub(crate) fn write_sentinel<W: std::io::Write>(w: &mut W) -> std::io::Result<()> {
    w.write_all(&0u32.to_be_bytes())?;
    Ok(())
}

/// One streamed read result: either an entry, or the sentinel marking EOF.
#[derive(Debug)]
pub(crate) enum ReadEntry {
    Entry { key: Vec<u8>, value: Vec<u8> },
    Sentinel,
}

/// Reads a frame length and checks it against [`MAX_FRAME_LEN`] before
/// anything is allocated for the frame body.
fn read_frame_len<R: std::io::Read>(r: &mut R, what: &str) -> Result<usize, NookError> {
    let mut buf = [0u8; 4];
    read_exact_or_truncated(r, &mut buf)?;
    let declared = u32::from_be_bytes(buf);
    match usize::try_from(declared) {
        Ok(len) if len <= MAX_FRAME_LEN => Ok(len),
        _ => Err(NookError::Corruption {
            msg: format!(
                "backup {what} length {declared} exceeds the frame limit of {MAX_FRAME_LEN} bytes"
            ),
        }),
    }
}

pub(crate) fn read_entry<R: std::io::Read>(r: &mut R) -> Result<ReadEntry, NookError> {
    let key_len = read_frame_len(r, "key")?;
    if key_len == 0 {
        return Ok(ReadEntry::Sentinel);
    }
    let key = read_frame_body(r, key_len)?;
    let value_len = read_frame_len(r, "value")?;
    let value = read_frame_body(r, value_len)?;
    Ok(ReadEntry::Entry { key, value })
}

/// Reads a frame body of `len` bytes. The buffer grows with the bytes that
/// actually arrive, so a large declared length in a short or crafted file
/// cannot force a large allocation up front.
fn read_frame_body<R: std::io::Read>(r: &mut R, len: usize) -> Result<Vec<u8>, NookError> {
    use std::io::Read as _;
    const INITIAL_CAPACITY: usize = 64 * 1024;
    let mut buf = Vec::with_capacity(len.min(INITIAL_CAPACITY));
    let limit = u64::try_from(len).unwrap_or(u64::MAX);
    r.take(limit)
        .read_to_end(&mut buf)
        .map_err(NookError::Storage)?;
    if buf.len() < len {
        return Err(NookError::Corruption {
            msg: "truncated backup stream".into(),
        });
    }
    Ok(buf)
}

/// Wrapper that mirrors bytes through to `inner` while updating a
/// running CRC32 hash.
pub(crate) struct CrcWriter<W: std::io::Write> {
    inner: W,
    crc: crc32fast::Hasher,
}

impl<W: std::io::Write> CrcWriter<W> {
    pub(crate) fn new(inner: W) -> Self {
        Self {
            inner,
            crc: crc32fast::Hasher::new(),
        }
    }
    pub(crate) fn finish(mut self) -> std::io::Result<(W, u32)> {
        let sum = self.crc.finalize();
        self.inner.write_all(&sum.to_be_bytes())?;
        Ok((self.inner, sum))
    }
}

impl<W: std::io::Write> std::io::Write for CrcWriter<W> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let n = self.inner.write(buf)?;
        self.crc.update(&buf[..n]);
        Ok(n)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

/// Wrapper that mirrors bytes from `inner` while updating a running
/// CRC32 hash. Caller is responsible for reading exactly the bytes that
/// were CRC'd at write time, then calling `finish_and_verify`.
pub(crate) struct CrcReader<R: std::io::Read> {
    inner: R,
    crc: crc32fast::Hasher,
}

impl<R: std::io::Read> CrcReader<R> {
    pub(crate) fn new(inner: R) -> Self {
        Self {
            inner,
            crc: crc32fast::Hasher::new(),
        }
    }
    pub(crate) fn finish_and_verify(mut self) -> Result<(), NookError> {
        let mut footer = [0u8; 4];
        // Read the footer DIRECTLY from inner (do NOT update CRC with the footer itself).
        self.inner
            .read_exact(&mut footer)
            .map_err(|e| match e.kind() {
                std::io::ErrorKind::UnexpectedEof => NookError::Corruption {
                    msg: "truncated backup stream".into(),
                },
                _ => NookError::from(e),
            })?;
        let expected = u32::from_be_bytes(footer);
        let actual = self.crc.finalize();
        if expected != actual {
            return Err(NookError::Corruption {
                msg: "backup checksum mismatch".into(),
            });
        }
        Ok(())
    }
}

impl<R: std::io::Read> std::io::Read for CrcReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.crc.update(&buf[..n]);
        Ok(n)
    }
}

/// Statistics returned by a successful [`write_backup`] call.
#[derive(Debug, Clone, Copy, Default)]
pub struct BackupStats {
    pub entry_count: u64,
    pub bytes_written: u64,
}

/// Statistics returned by a successful restore call.
#[derive(Debug, Clone, Copy, Default)]
pub struct RestoreStats {
    pub entry_count: u64,
    pub bytes_read: u64,
}

/// Options controlling restore behaviour.
#[derive(Debug, Clone, Default)]
pub struct RestoreOptions {
    pub allow_overwrite: bool,
    pub skip_schema_check: bool,
    pub current_schema_hash: Option<[u8; 32]>,
    /// The key of an encrypted backup. Defaults to the target database's
    /// own key; needed when the backup was made with another key or the
    /// target is not encrypted.
    pub backup_key: Option<EncryptionKey>,
}

/// Streams every entry and attachment row of `db` to `w` as `.nbkp`.
///
/// Version 1 is written, or version 2 when the database is encrypted or
/// holds attachments (see the [module docs](self)).
///
/// The DB is read under a single redb read transaction (consistent MVCC snapshot —
/// concurrent writers are not blocked). `schema_hash` is recorded in the header when
/// `Some`; pass `None` if no schema is registered with this Database.
///
/// # Errors
///
/// Returns `NookError::Storage` on I/O failures and `NookError::Corruption`
/// on internal invariants violated (e.g. composite key with empty prefix —
/// not expected on a well-formed redb).
pub fn write_backup<W: std::io::Write>(
    db: &Database,
    w: &mut W,
    schema_hash: Option<[u8; 32]>,
) -> Result<BackupStats, NookError> {
    let created_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX));

    // Entries, attachment rows and the key header from one snapshot: stored
    // values are copied as they are (encrypted on an encrypted database),
    // never decrypted.
    let (entries, attachment_rows, key_header) = db.read(|tx| {
        Ok((
            tx.list_entries_raw()?,
            crate::attachments::all_rows(tx)?,
            tx.crypto().map(Keyring::header),
        ))
    })?;

    let mut counting = CountingWriter { inner: w, count: 0 };
    let mut crc = CrcWriter::new(&mut counting);
    let header = BackupHeader {
        format_ver: if attachment_rows.is_empty() && key_header.is_none() {
            FORMAT_VER
        } else {
            FORMAT_VER_FLAGS
        },
        created_ms,
        schema_hash,
        redb_marker: REDB_MARKER,
        entry_count_hint: u64::try_from(entries.len()).unwrap_or(u64::MAX),
        key_header,
        attachments: !attachment_rows.is_empty(),
    };
    header.write_to(&mut crc).map_err(NookError::from)?;
    for (k, v) in &entries {
        write_entry(&mut crc, k, v).map_err(NookError::from)?;
    }
    write_sentinel(&mut crc).map_err(NookError::from)?;
    if !attachment_rows.is_empty() {
        for (k, v) in &attachment_rows {
            write_entry(&mut crc, k, v).map_err(NookError::from)?;
        }
        write_sentinel(&mut crc).map_err(NookError::from)?;
    }
    crc.finish().map_err(NookError::from)?;

    Ok(BackupStats {
        entry_count: u64::try_from(entries.len()).unwrap_or(u64::MAX),
        bytes_written: u64::try_from(counting.count).unwrap_or(u64::MAX),
    })
}

struct CountingWriter<'a, W: std::io::Write> {
    inner: &'a mut W,
    count: usize,
}

impl<W: std::io::Write> std::io::Write for CountingWriter<'_, W> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let n = self.inner.write(buf)?;
        self.count += n;
        Ok(n)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

/// Reads a `.nbkp` stream (version 1 or 2) from `r` into `db` according to
/// `opts`.
///
/// Validates magic, format version, and CRC32 footer. Schema-hash and
/// overwrite checks are applied before any data is written; the redb
/// write transaction is atomic (rolled back on any failure).
///
/// The schema-hash check runs only when both the backup header and
/// `opts.current_schema_hash` carry a hash (and `skip_schema_check` is
/// off). A backup written without a schema hash, or a restore into a
/// database without a registered schema, is accepted without a schema
/// comparison.
///
/// The commit dispatches a [`crate::ChangeOp::Reset`] change for every
/// collection whose contents the restore replaced (collections in the
/// backup plus, when overwriting, collections that were cleared), so live
/// queries on those collections recompute.
///
/// # Errors
///
/// `NookError::Corruption` for format problems (magic, version, flags, CRC,
/// truncation, attachment content that does not match its digest).
/// `NookError::Encryption` when the backup is encrypted and no key, or the
/// wrong key, is available. `NookError::Schema` for schema-hash mismatch.
/// `NookError::Conflict` for non-empty target without `allow_overwrite`.
/// `NookError::Storage` for I/O failures.
pub fn read_backup<R: std::io::Read>(
    db: &Database,
    r: &mut R,
    opts: RestoreOptions,
) -> Result<RestoreStats, NookError> {
    read_backup_with_schema(db, r, opts, None)
}

/// Why a restore refuses a backup made with another schema.
const SCHEMA_MISMATCH: &str =
    "backup schema hash mismatch: the backup was made with another schema \
     than this database's. Restore it into a database opened with that \
     schema, or pass skipSchemaCheck (CLI: --skip-schema-check) to restore \
     it anyway";

/// Why a restore refuses a target that already holds documents.
const TARGET_NOT_EMPTY: &str =
    "restore target not empty: the database already holds documents. Pass \
     allowOverwrite (CLI: --allow-overwrite) to replace them, or restore into \
     a new database";

/// [`read_backup`] for a database opened with `schema`: the indexes and
/// full-text indexes `schema` declares are rebuilt, and its references
/// verified, in the restore's own write transaction.
///
/// Live queries therefore never observe the restored documents next to an
/// empty index (an indexed query would briefly read as empty), and a
/// restored data set that breaks a unique index or a reference is rejected
/// as a whole: nothing is written. With `schema` `None` this is
/// [`read_backup`]; call [`crate::index::sync_indexes`] and
/// [`crate::relations::verify_references`] after it.
///
/// # Errors
///
/// Those of [`read_backup`], plus `NookError::Conflict` when a unique index
/// does not hold over the restored documents and `NookError::Reference`
/// when a restored document references one that does not exist.
pub fn read_backup_with_schema<R: std::io::Read>(
    db: &Database,
    r: &mut R,
    opts: RestoreOptions,
    schema: Option<&SchemaIr>,
) -> Result<RestoreStats, NookError> {
    if let Some(schema) = schema {
        if db.is_encrypted() {
            crate::crypto::check_schema(schema)?;
        }
    }
    let RestoreOptions {
        allow_overwrite,
        skip_schema_check,
        current_schema_hash,
        backup_key,
    } = opts;
    let mut counting = CountingReader { inner: r, count: 0 };
    let mut crc = CrcReader::new(&mut counting);
    let header = BackupHeader::read_from(&mut crc)?;
    // Checked before reading any entry: a wrong key fails fast and writes
    // nothing.
    let source = backup_keyring(db, header.key_header.as_deref(), backup_key.as_ref())?;
    if !skip_schema_check {
        if let (Some(bh), Some(ch)) = (header.schema_hash, current_schema_hash) {
            if bh != ch {
                return Err(NookError::Schema {
                    msg: SCHEMA_MISMATCH.into(),
                });
            }
        }
    }

    let mut entries: Vec<(Vec<u8>, Vec<u8>)> = Vec::new();
    loop {
        match read_entry(&mut crc)? {
            ReadEntry::Sentinel => break,
            ReadEntry::Entry { key, value } => entries.push((key, value)),
        }
    }
    let mut attachment_rows: Vec<(Vec<u8>, Vec<u8>)> = Vec::new();
    if header.attachments {
        loop {
            match read_entry(&mut crc)? {
                ReadEntry::Sentinel => break,
                ReadEntry::Entry { key, value } => attachment_rows.push((key, value)),
            }
        }
    }
    crc.finish_and_verify()?;

    db.write(|tx| {
        // Re-encode entries when either side is encrypted.
        let reencode = source.is_some() || tx.crypto().is_some();
        if allow_overwrite {
            tx.clear_entries()?;
        } else if tx.has_any_entry()? {
            return Err(NookError::Conflict {
                msg: TARGET_NOT_EMPTY.into(),
            });
        } else {
            // No documents, but the index table may still record indexes
            // as built. Those records would claim the restored documents
            // are indexed; drop them so the next `sync_indexes` rebuilds.
            tx.clear_index_table()?;
            tx.clear_search_table()?;
            // Content left behind by documents removed earlier.
            tx.clear_attachment_table()?;
        }
        // Re-encoded for the target's keys when either side is encrypted.
        crate::attachments::restore_rows(
            tx,
            std::mem::take(&mut attachment_rows),
            source.as_ref(),
        )?;
        let mut restored: BTreeSet<&str> = BTreeSet::new();
        for (k, v) in &entries {
            let collection = collection_of_composite(k);
            if reencode {
                let c = collection.ok_or_else(|| NookError::Corruption {
                    msg: "backup entry has a malformed key".to_string(),
                })?;
                if let Some(ring) = &source {
                    let (id, value) = ring.open_doc(k, v)?;
                    tx.put_rewritten(c, &id, &value)?;
                } else {
                    tx.put_rewritten(c, &k[c.len() + 1..], v)?;
                }
            } else {
                tx.put_raw(k, v)?;
            }
            if let Some(c) = collection {
                restored.insert(c);
            }
        }
        for c in restored {
            tx.record_reset(c);
        }
        if let Some(schema) = schema {
            crate::index::sync::rebuild(tx, schema)?;
            crate::relations::verify_in(tx, schema)?;
        }
        Ok(())
    })?;

    let bytes_read = u64::try_from(counting.count).unwrap_or(u64::MAX);
    let entry_count = u64::try_from(entries.len()).unwrap_or(u64::MAX);
    Ok(RestoreStats {
        entry_count,
        bytes_read,
    })
}

/// The keyring that opens the entries of a backup whose key header is
/// `key_header` (`None`: an unencrypted backup): derived from `backup_key`,
/// or from the target database's key, and checked against the header.
///
/// # Errors
///
/// `NookError::Encryption` when the backup is encrypted and no key is
/// available, or the key is not the backup's.
fn backup_keyring(
    db: &Database,
    key_header: Option<&[u8]>,
    backup_key: Option<&EncryptionKey>,
) -> Result<Option<Keyring>, NookError> {
    let Some(kh) = key_header else {
        return Ok(None);
    };
    let own = db.keyring();
    let key = match (backup_key, own.as_deref()) {
        (Some(k), _) => k.clone(),
        (None, Some(ring)) => ring.master().clone(),
        (None, None) => {
            return Err(NookError::Encryption {
                msg: "the backup is encrypted: pass its key to restore it".to_string(),
            })
        }
    };
    Keyring::from_header(&key, kh)
        .map(Some)
        .map_err(|e| match e {
            NookError::Encryption { .. } => NookError::Encryption {
                msg: "wrong key for this backup: it was encrypted with another key".to_string(),
            },
            other => other,
        })
}

struct CountingReader<'a, R: std::io::Read> {
    inner: &'a mut R,
    count: usize,
}

impl<R: std::io::Read> std::io::Read for CountingReader<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.count += n;
        Ok(n)
    }
}

/// Writes a backup to `path` atomically: first to `<path>.tmp`, then
/// fsync, then rename, then (where the platform supports it) fsync of the
/// parent directory so the rename itself is durable.
///
/// On success the original `path` contains the complete backup and no
/// leftover `.tmp` file remains. On failure the `.tmp` file is removed and
/// any previous file at `path` is left untouched.
///
/// # Errors
///
/// Same as [`write_backup`], plus filesystem errors for tmp creation,
/// fsync, or rename.
pub fn backup_to_path(
    db: &Database,
    path: &Path,
    schema_hash: Option<[u8; 32]>,
) -> Result<BackupStats, NookError> {
    let tmp_path = path.with_extension(path.extension().map_or_else(
        || "tmp".to_string(),
        |e| format!("{}.tmp", e.to_string_lossy()),
    ));
    let file = File::create(&tmp_path).map_err(NookError::from)?;
    let written = write_tmp_file(db, file, schema_hash).and_then(|stats| {
        fs::rename(&tmp_path, path)
            .map(|()| stats)
            .map_err(NookError::from)
    });
    let stats = match written {
        Ok(stats) => stats,
        Err(e) => {
            // Best effort: the original error is the one worth reporting.
            let _ = fs::remove_file(&tmp_path);
            return Err(e);
        }
    };
    sync_parent_dir(path)?;
    Ok(stats)
}

/// Streams the backup into `file`, then flushes and fsyncs it.
fn write_tmp_file(
    db: &Database,
    file: File,
    schema_hash: Option<[u8; 32]>,
) -> Result<BackupStats, NookError> {
    let mut bw = BufWriter::new(file);
    let stats = write_backup(db, &mut bw, schema_hash)?;
    let mut file = bw
        .into_inner()
        .map_err(|e| NookError::from(std::io::Error::other(format!("flush tmp: {e}"))))?;
    file.flush().map_err(NookError::from)?;
    file.sync_all().map_err(NookError::from)?;
    Ok(stats)
}

/// Fsyncs the directory containing `path` so a completed rename survives a
/// crash. Windows cannot open a directory as a file for syncing; there the
/// rename's durability is left to the filesystem.
#[cfg(not(windows))]
fn sync_parent_dir(path: &Path) -> Result<(), NookError> {
    let parent = match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => Path::new("."),
    };
    File::open(parent)
        .and_then(|dir| dir.sync_all())
        .map_err(NookError::from)
}

#[cfg(windows)]
#[allow(clippy::unnecessary_wraps)]
const fn sync_parent_dir(_path: &Path) -> Result<(), NookError> {
    Ok(())
}

/// Reads a backup file at `path` and restores it into `db` per `opts`.
///
/// # Errors
///
/// Same as [`read_backup`], plus filesystem errors for opening `path`.
pub fn restore_from_path(
    db: &Database,
    path: &Path,
    opts: RestoreOptions,
) -> Result<RestoreStats, NookError> {
    restore_from_path_with_schema(db, path, opts, None)
}

/// [`restore_from_path`] with the index rebuild and reference check of
/// [`read_backup_with_schema`] in the same transaction.
///
/// # Errors
///
/// Same as [`read_backup_with_schema`], plus filesystem errors for opening
/// `path`.
pub fn restore_from_path_with_schema(
    db: &Database,
    path: &Path,
    opts: RestoreOptions,
    schema: Option<&SchemaIr>,
) -> Result<RestoreStats, NookError> {
    let file = File::open(path).map_err(NookError::from)?;
    let mut br = BufReader::new(file);
    read_backup_with_schema(db, &mut br, opts, schema)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> BackupHeader {
        BackupHeader {
            format_ver: FORMAT_VER,
            created_ms: 1_700_000_000_000,
            schema_hash: Some([7u8; 32]),
            redb_marker: REDB_MARKER,
            entry_count_hint: 42,
            key_header: None,
            attachments: false,
        }
    }

    #[test]
    fn header_roundtrip_with_schema_hash() {
        let h = sample();
        let mut buf = Vec::new();
        h.write_to(&mut buf).unwrap();
        assert_eq!(buf.len(), BackupHeader::SIZE);
        let read = BackupHeader::read_from(&mut buf.as_slice()).unwrap();
        assert_eq!(read, h);
    }

    #[test]
    fn header_roundtrip_without_schema_hash() {
        let h = BackupHeader {
            schema_hash: None,
            ..sample()
        };
        let mut buf = Vec::new();
        h.write_to(&mut buf).unwrap();
        let read = BackupHeader::read_from(&mut buf.as_slice()).unwrap();
        assert_eq!(read, h);
        assert!(read.schema_hash.is_none());
    }

    #[test]
    fn header_rejects_bad_magic() {
        let mut buf = Vec::new();
        sample().write_to(&mut buf).unwrap();
        buf[0] = b'X';
        let err = BackupHeader::read_from(&mut buf.as_slice()).unwrap_err();
        match err {
            crate::error::NookError::Corruption { msg } => {
                assert!(msg.contains("invalid backup magic"), "msg={msg}");
            }
            other => panic!("expected Corruption, got {other:?}"),
        }
    }

    #[test]
    fn header_rejects_unknown_format_version() {
        let mut buf = Vec::new();
        sample().write_to(&mut buf).unwrap();
        buf[8] = 0; // high byte
        buf[9] = 3; // low byte → format_ver=3 (BE), not a known version
        let err = BackupHeader::read_from(&mut buf.as_slice()).unwrap_err();
        match err {
            crate::error::NookError::Corruption { msg } => assert!(
                msg.contains("unsupported backup format version 3"),
                "msg={msg}"
            ),
            other => panic!("expected Corruption, got {other:?}"),
        }
    }

    fn flagged(key_header: Option<Vec<u8>>, attachments: bool) -> BackupHeader {
        BackupHeader {
            format_ver: FORMAT_VER_FLAGS,
            key_header,
            attachments,
            ..sample()
        }
    }

    #[test]
    fn version_2_headers_round_trip_every_flag_combination() {
        for (kh, att, flags) in [
            (Some(vec![1u8; KEY_HEADER_LEN]), false, FLAG_ENCRYPTED),
            (None, true, FLAG_ATTACHMENTS),
            (
                Some(vec![2u8; KEY_HEADER_LEN]),
                true,
                FLAG_ENCRYPTED | FLAG_ATTACHMENTS,
            ),
        ] {
            let h = flagged(kh.clone(), att);
            let mut buf = Vec::new();
            h.write_to(&mut buf).unwrap();
            assert_eq!(buf[BackupHeader::SIZE], flags);
            let expected = BackupHeader::SIZE + 1 + kh.as_ref().map_or(0, Vec::len);
            assert_eq!(buf.len(), expected);
            assert_eq!(BackupHeader::read_from(&mut buf.as_slice()).unwrap(), h);
            // Cut anywhere inside the version 2 part: truncated.
            for cut in BackupHeader::SIZE..buf.len() {
                let err = BackupHeader::read_from(&mut &buf[..cut]).unwrap_err();
                assert!(err.to_string().contains("truncated"), "{err}");
            }
        }
    }

    #[test]
    fn version_2_rejects_empty_and_unknown_flags() {
        let mut buf = Vec::new();
        flagged(None, true).write_to(&mut buf).unwrap();
        for bad in [0u8, 0b100, 0x80, 0xff] {
            buf[BackupHeader::SIZE] = bad;
            let err = BackupHeader::read_from(&mut buf.as_slice()).unwrap_err();
            assert!(
                matches!(&err, NookError::Corruption { msg } if msg.contains("invalid backup flags")),
                "{err:?}"
            );
        }
    }

    #[test]
    fn version_1_cannot_carry_flags() {
        let h = BackupHeader {
            attachments: true,
            ..sample()
        };
        assert!(h.write_to(&mut Vec::new()).is_err());
    }

    #[test]
    fn header_truncated_yields_corruption() {
        let mut buf = Vec::new();
        sample().write_to(&mut buf).unwrap();
        buf.truncate(BackupHeader::SIZE - 1);
        let err = BackupHeader::read_from(&mut buf.as_slice()).unwrap_err();
        match err {
            crate::error::NookError::Corruption { msg } => {
                assert!(msg.contains("truncated"), "msg={msg}");
            }
            other => panic!("expected Corruption, got {other:?}"),
        }
    }

    #[test]
    fn entry_roundtrip() {
        let mut buf = Vec::new();
        write_entry(&mut buf, b"users\0alice", b"value-a").unwrap();
        write_entry(&mut buf, b"posts\0p1", b"hello").unwrap();
        write_sentinel(&mut buf).unwrap();
        let mut r = buf.as_slice();
        match read_entry(&mut r).unwrap() {
            ReadEntry::Entry { key, value } => {
                assert_eq!(key, b"users\0alice");
                assert_eq!(value, b"value-a");
            }
            ReadEntry::Sentinel => panic!("expected entry"),
        }
        match read_entry(&mut r).unwrap() {
            ReadEntry::Entry { key, value } => {
                assert_eq!(key, b"posts\0p1");
                assert_eq!(value, b"hello");
            }
            ReadEntry::Sentinel => panic!("expected entry"),
        }
        assert!(matches!(read_entry(&mut r).unwrap(), ReadEntry::Sentinel));
    }

    #[test]
    fn entry_truncated_after_key_len_is_corruption() {
        // 4 bytes of key_len = 5, then EOF before the key body.
        let buf = [0u8, 0u8, 0u8, 5u8];
        let err = read_entry(&mut buf.as_slice()).unwrap_err();
        match err {
            crate::error::NookError::Corruption { msg } => {
                assert!(msg.contains("truncated"), "msg={msg}");
            }
            other => panic!("expected Corruption, got {other:?}"),
        }
    }

    #[test]
    fn oversized_key_or_value_length_is_rejected_before_allocating() {
        let too_big = u32::try_from(MAX_FRAME_LEN + 1).unwrap().to_be_bytes();
        // Oversized key length: rejected straight after the length field.
        let err = read_entry(&mut too_big.as_slice()).unwrap_err();
        assert!(
            matches!(&err, NookError::Corruption { msg } if msg.contains("key length")),
            "{err:?}"
        );
        // Valid key, oversized value length.
        let mut buf = Vec::new();
        buf.extend_from_slice(&1u32.to_be_bytes());
        buf.push(b'k');
        buf.extend_from_slice(&u32::MAX.to_be_bytes());
        let err = read_entry(&mut buf.as_slice()).unwrap_err();
        assert!(
            matches!(&err, NookError::Corruption { msg } if msg.contains("value length")),
            "{err:?}"
        );
    }

    #[test]
    fn frame_at_the_limit_is_accepted_by_the_length_check() {
        let at_limit = u32::try_from(MAX_FRAME_LEN).unwrap().to_be_bytes();
        assert_eq!(
            read_frame_len(&mut at_limit.as_slice(), "key").unwrap(),
            MAX_FRAME_LEN
        );
    }

    #[test]
    fn entry_empty_value_roundtrip() {
        let mut buf = Vec::new();
        write_entry(&mut buf, b"k", b"").unwrap();
        write_sentinel(&mut buf).unwrap();
        let mut r = buf.as_slice();
        match read_entry(&mut r).unwrap() {
            ReadEntry::Entry { key, value } => {
                assert_eq!(key, b"k");
                assert_eq!(value, b"");
            }
            ReadEntry::Sentinel => panic!("expected entry"),
        }
    }

    #[test]
    fn crc_roundtrip_clean() {
        let mut buf: Vec<u8> = Vec::new();
        {
            let mut w = CrcWriter::new(&mut buf);
            sample().write_to(&mut w).unwrap();
            write_entry(&mut w, b"k", b"v").unwrap();
            write_sentinel(&mut w).unwrap();
            let (_inner, _sum) = w.finish().unwrap();
        }
        let mut r = CrcReader::new(buf.as_slice());
        let _hdr = BackupHeader::read_from(&mut r).unwrap();
        match read_entry(&mut r).unwrap() {
            ReadEntry::Entry { .. } => {}
            ReadEntry::Sentinel => panic!("expected entry"),
        }
        assert!(matches!(read_entry(&mut r).unwrap(), ReadEntry::Sentinel));
        r.finish_and_verify().unwrap();
    }

    #[test]
    fn crc_byte_flip_in_payload_detected() {
        let mut buf: Vec<u8> = Vec::new();
        {
            let mut w = CrcWriter::new(&mut buf);
            sample().write_to(&mut w).unwrap();
            write_entry(&mut w, b"k", b"v").unwrap();
            write_sentinel(&mut w).unwrap();
            w.finish().unwrap();
        }
        // Flip one byte of the entry value (after the header).
        buf[BackupHeader::SIZE + 4 + 1 + 4] ^= 0x55;
        let mut r = CrcReader::new(buf.as_slice());
        let _hdr = BackupHeader::read_from(&mut r).unwrap();
        // The corrupted value may still parse as an entry; we expect the
        // CRC verify at the end to detect the corruption.
        let _ = read_entry(&mut r);
        let _ = read_entry(&mut r);
        let err = r.finish_and_verify().unwrap_err();
        match err {
            crate::error::NookError::Corruption { msg } => {
                assert!(msg.contains("checksum"), "msg={msg}");
            }
            other => panic!("expected Corruption, got {other:?}"),
        }
    }

    use proptest::prelude::*;

    proptest! {
        #[test]
        fn write_then_read_roundtrips_random_entries(
            entries in proptest::collection::vec(
                (proptest::collection::vec(any::<u8>(), 1..32),
                 proptest::collection::vec(any::<u8>(), 0..128)),
                0..50,
            )
        ) {
            let mut buf: Vec<u8> = Vec::new();
            {
                let mut w = CrcWriter::new(&mut buf);
                BackupHeader {
                    format_ver: FORMAT_VER,
                    created_ms: 1,
                    schema_hash: None,
                    redb_marker: REDB_MARKER,
                    entry_count_hint: u64::try_from(entries.len()).unwrap(),
                    key_header: None,
                    attachments: false,
                }.write_to(&mut w).unwrap();
                for (k, v) in &entries {
                    write_entry(&mut w, k, v).unwrap();
                }
                write_sentinel(&mut w).unwrap();
                w.finish().unwrap();
            }
            let mut r = CrcReader::new(buf.as_slice());
            let _hdr = BackupHeader::read_from(&mut r).unwrap();
            let mut read = Vec::new();
            loop {
                match read_entry(&mut r).unwrap() {
                    ReadEntry::Sentinel => break,
                    ReadEntry::Entry { key, value } => read.push((key, value)),
                }
            }
            r.finish_and_verify().unwrap();
            prop_assert_eq!(read, entries);
        }
    }
}
