//! File attachments: content storage, deduplication and reference counts.
//!
//! An `attachment` field holds metadata in the document
//! ([`AttachmentMeta`]: `{ id, name, mime, size, sha256 }`); the content
//! lives in the `attachments` table, split into chunks of
//! [`DEFAULT_CHUNK_SIZE`] bytes and addressed by its SHA-256 digest, so the
//! same bytes are stored once however many documents (or fields) hold them.
//!
//! # Table layout
//!
//! | key                       | value                                       |
//! | ------------------------- | ------------------------------------------- |
//! | `r` sha256                | record: version, refs, size, chunk size     |
//! | `c` sha256 index(u32 BE)  | one chunk of the content                    |
//! | `o` sha256                | orphan marker: session, generation          |
//!
//! # Encrypted databases
//!
//! On an encrypted database (see [`crate::crypto`]) nothing in this table
//! names the content in clear: the SHA-256 in each key is replaced by the
//! content's storage id, a keyed hash of the digest
//! ([`crate::crypto::Keyring::attachment_id`]), so a known file cannot be
//! looked up by hashing it. Chunks are sealed with AES-256-GCM, bound to
//! the storage id and their index; records are sealed with the real digest
//! inside, bound to the storage id. Orphan markers hold no content
//! information. Equal content still gets the same storage id, so it is
//! stored once. The digest itself is only kept inside encrypted values:
//! the document's metadata and the record.
//!
//! # Reference counts
//!
//! `refs` counts the (document, field) pairs whose metadata names the
//! content. Both collection write chokepoints maintain it: storing a
//! document acquires a reference for each attachment it holds (and rejects
//! metadata whose content is not stored), removing one releases them. Every
//! write is built from those two steps (an update or a replacement is a
//! removal followed by a store), so inserts, updates, upserts, deletes,
//! relation cascades, `putAttachment` and `removeAttachment` all keep the
//! counts exact. Undo and redo do the same around their own writes.
//!
//! # Reclaiming content
//!
//! A count that drops to zero does not delete the content at once: it
//! marks it as an orphan. A document removed and stored again in the same
//! transaction (a replacement, or a delete followed by an insert) thus
//! finds its content still there. Just before each commit, orphans are
//! swept ([`before_commit`]):
//!
//! - without undo, every orphan is deleted in the same commit;
//! - with undo, content released by the commit itself is kept (the undo
//!   step it pushes still names it), and older orphans are deleted unless a
//!   step on the undo or redo stack still holds their digest.
//!
//! Released content is therefore reclaimed at the latest by the first write
//! after no undo step can bring it back. Undoing a step whose content is
//! gone is refused as a conflict, so a document never names missing
//! content.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use redb::TableDefinition;
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::crypto::Keyring;
use crate::database::Database;
use crate::error::NookError;
use crate::schema::ir::{CollectionIr, FieldIr, FieldType};
use crate::storage::{Entry, ReadTx, WriteTx};

/// The attachment table (see the [module docs](self)).
pub(crate) const ATTACHMENTS: TableDefinition<&[u8], &[u8]> = TableDefinition::new("attachments");

/// Size of the chunks content is split into.
pub const DEFAULT_CHUNK_SIZE: usize = 1024 * 1024;

/// Largest attachment a database accepts unless configured otherwise
/// ([`Database::set_max_attachment_size`]).
pub const DEFAULT_MAX_ATTACHMENT_SIZE: u64 = 64 * 1024 * 1024;

/// MIME type given to content stored without one.
pub const DEFAULT_MIME: &str = "application/octet-stream";

/// Longest file name accepted, in characters.
const MAX_NAME_CHARS: usize = 1024;

/// Longest MIME type accepted, in bytes.
const MAX_MIME_LEN: usize = 255;

const RECORD: u8 = b'r';
const CHUNK: u8 = b'c';
const ORPHAN: u8 = b'o';
const RECORD_VERSION: u8 = 1;
/// Length of an encoded [`Record`].
const RECORD_LEN: usize = 21;

/// A SHA-256 digest.
pub type Digest32 = [u8; 32];

// ── Metadata ─────────────────────────────────────────────────────────────────

/// What a document stores for an attachment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttachmentMeta {
    /// Identifies this upload; changes every time content is put.
    pub id: String,
    /// The file name given when it was put.
    pub name: String,
    /// The MIME type given when it was put (lower case).
    pub mime: String,
    /// Content length in bytes.
    pub size: u64,
    /// SHA-256 of the content, lower-case hex.
    pub sha256: String,
}

impl AttachmentMeta {
    /// The JSON form stored in documents: `{ id, name, mime, size, sha256 }`.
    #[must_use]
    pub fn to_json(&self) -> Value {
        serde_json::json!({
            "id": self.id,
            "name": self.name,
            "mime": self.mime,
            "size": self.size,
            "sha256": self.sha256,
        })
    }

    /// Reads metadata stored in a document, or `None` when `v` does not have
    /// the exact metadata shape.
    #[must_use]
    pub fn from_value(v: &Value) -> Option<Self> {
        let obj = v.as_object()?;
        if obj.len() != 5 {
            return None;
        }
        let text = |k: &str| obj.get(k).and_then(Value::as_str).map(str::to_string);
        let meta = Self {
            id: text("id")?,
            name: text("name")?,
            mime: text("mime")?,
            size: obj.get("size").and_then(Value::as_u64)?,
            sha256: text("sha256")?,
        };
        parse_hex(&meta.sha256)?;
        Some(meta)
    }

    /// The content digest.
    fn digest(&self) -> Result<Digest32, NookError> {
        parse_hex(&self.sha256).ok_or_else(|| NookError::Corruption {
            msg: format!("malformed attachment digest {:?}", self.sha256),
        })
    }
}

/// Name, type and (optionally) id of content being put.
#[derive(Debug, Clone, Default)]
pub struct AttachmentInput {
    /// File name; may be empty.
    pub name: String,
    /// MIME type; [`DEFAULT_MIME`] when `None` or empty.
    pub mime: Option<String>,
    /// Upload id to record; a fresh one when `None`. Callers that replay an
    /// operation pass the id of the first run so the result is the same.
    pub id: Option<String>,
}

/// A fresh upload id: 32 lower-case hex characters.
#[must_use]
pub fn new_attachment_id() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let mut h = Sha256::new();
    h.update(now_nanos().to_le_bytes());
    h.update(COUNTER.fetch_add(1, Ordering::Relaxed).to_le_bytes());
    h.update(format!("{:?}", std::thread::current().id()).as_bytes());
    to_hex(&h.finalize()[..16])
}

fn now_nanos() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_nanos()).unwrap_or(u64::MAX))
}

fn to_hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(s, "{b:02x}");
    }
    s
}

/// Parses 64 lower-case hex characters.
fn parse_hex(s: &str) -> Option<Digest32> {
    if s.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, pair) in s.as_bytes().chunks(2).enumerate() {
        let nib = |c: u8| match c {
            b'0'..=b'9' => Some(c - b'0'),
            b'a'..=b'f' => Some(c - b'a' + 10),
            _ => None,
        };
        out[i] = nib(pair[0])? << 4 | nib(pair[1])?;
    }
    Some(out)
}

/// SHA-256 of `data`.
#[must_use]
pub fn sha256(data: &[u8]) -> Digest32 {
    Sha256::digest(data).into()
}

// ── MIME types ───────────────────────────────────────────────────────────────

fn is_token(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"!#$&-^_.+".contains(&b))
}

/// The `type/subtype` part of a MIME type, lower case, without parameters.
fn essence(mime: &str) -> String {
    mime.split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}

/// `true` for a MIME type (`type/subtype`, parameters allowed).
fn is_mime(mime: &str) -> bool {
    if mime.len() > MAX_MIME_LEN || mime.chars().any(char::is_control) {
        return false;
    }
    let e = essence(mime);
    matches!(e.split_once('/'), Some((t, s)) if is_token(t) && is_token(s))
}

/// `true` for an `accept` pattern: `type/subtype`, `type/*` or `*/*`.
#[must_use]
pub fn is_mime_pattern(pattern: &str) -> bool {
    match pattern.split_once('/') {
        Some(("*", "*")) => true,
        Some((t, "*")) => is_token(t),
        Some((t, s)) => is_token(t) && is_token(s),
        None => false,
    }
}

/// `true` when `mime` matches one of `accept` (or `accept` is empty).
#[must_use]
pub fn mime_accepted(accept: &[String], mime: &str) -> bool {
    if accept.is_empty() {
        return true;
    }
    let e = essence(mime);
    accept.iter().any(|p| {
        let p = p.to_ascii_lowercase();
        p == "*/*"
            || p == e
            || p.strip_suffix('*')
                .is_some_and(|prefix| prefix.ends_with('/') && e.starts_with(prefix))
    })
}

/// Checks the stored value of an attachment field (shape, `maxSize`,
/// `accept`). Called by document validation.
///
/// # Errors
///
/// `NookError::Schema` naming `path` and the problem.
pub(crate) fn check_meta_value(f: &FieldIr, v: &Value, path: &str) -> Result<(), NookError> {
    let bad = |m: String| NookError::Schema { msg: m };
    let Some(meta) = AttachmentMeta::from_value(v) else {
        return Err(bad(format!(
            "field {path:?} must be attachment metadata {{ id, name, mime, size, sha256 }}; use putAttachment to store a file"
        )));
    };
    if !is_mime(&meta.mime) {
        return Err(bad(format!(
            "field {path:?} has an invalid MIME type {:?}",
            meta.mime
        )));
    }
    if f.max_size.is_some_and(|m| meta.size > m) {
        return Err(bad(format!(
            "field {path:?}: attachment of {} bytes exceeds its maxSize of {} bytes",
            meta.size,
            f.max_size.unwrap_or_default()
        )));
    }
    if !mime_accepted(&f.accept, &meta.mime) {
        return Err(bad(format!(
            "field {path:?} does not accept {:?} (accepts {})",
            meta.mime,
            f.accept.join(", ")
        )));
    }
    Ok(())
}

// ── Settings ─────────────────────────────────────────────────────────────────

/// Per-handle attachment settings, owned by [`Database`].
#[derive(Debug)]
pub(crate) struct Settings {
    max_size: AtomicU64,
    /// Identifies this handle in orphan markers, so markers left by an
    /// earlier session are never mistaken for this commit's.
    session: u64,
}

impl Default for Settings {
    fn default() -> Self {
        static SESSIONS: AtomicU64 = AtomicU64::new(0);
        Self {
            max_size: AtomicU64::new(DEFAULT_MAX_ATTACHMENT_SIZE),
            session: now_nanos() ^ SESSIONS.fetch_add(1, Ordering::Relaxed).rotate_left(48),
        }
    }
}

/// When content was released: the session and the commit generation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Mark {
    session: u64,
    generation: u64,
}

impl Mark {
    fn encode(self) -> [u8; 16] {
        let mut out = [0u8; 16];
        out[..8].copy_from_slice(&self.session.to_be_bytes());
        out[8..].copy_from_slice(&self.generation.to_be_bytes());
        out
    }

    fn decode(bytes: &[u8]) -> Self {
        let word = |r: std::ops::Range<usize>| {
            bytes
                .get(r)
                .and_then(|b| <[u8; 8]>::try_from(b).ok())
                .map_or(0, u64::from_be_bytes)
        };
        Self {
            session: word(0..8),
            generation: word(8..16),
        }
    }
}

impl Database {
    /// Sets the largest attachment this handle accepts, in bytes (default
    /// [`DEFAULT_MAX_ATTACHMENT_SIZE`]). A field's own `maxSize` can only
    /// lower it.
    pub fn set_max_attachment_size(&self, bytes: u64) {
        self.attachments.max_size.store(bytes, Ordering::SeqCst);
    }

    /// The largest attachment this handle accepts, in bytes.
    #[must_use]
    pub fn max_attachment_size(&self) -> u64 {
        self.attachments.max_size.load(Ordering::SeqCst)
    }

    /// The mark content released now is given.
    pub(crate) fn attachment_mark(&self) -> Mark {
        Mark {
            session: self.attachments.session,
            generation: self.commit_generation(),
        }
    }

    /// Chunk `index` of the content whose SHA-256 is `sha256` (hex), or
    /// `None` when no such content (or chunk) is stored. Lets a caller
    /// stream content one chunk at a time; see
    /// [`crate::collection::Collection::attachment_info`].
    ///
    /// # Errors
    ///
    /// `NookError::InvalidArg` for a malformed digest; storage errors.
    pub fn read_attachment_chunk(
        &self,
        sha256: &str,
        index: u32,
    ) -> Result<Option<Vec<u8>>, NookError> {
        let digest = parse_hex(sha256).ok_or_else(|| NookError::InvalidArg {
            msg: format!("{sha256:?} is not a SHA-256 digest (64 lower-case hex characters)"),
        })?;
        self.read(|tx| {
            let crypto = tx.crypto();
            let sid = storage_id(crypto, &digest);
            tx.attach_get(&chunk_key(&sid, index))?
                .map(|v| decode_chunk(crypto, &sid, index, &v))
                .transpose()
        })
    }
}

/// One stored content, as listed by [`Database::attachment_contents`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredContent {
    /// SHA-256 of the content, lower-case hex.
    pub sha256: String,
    /// Content length in bytes.
    pub size: u64,
    /// Number of (document, field) pairs holding it.
    pub refs: u64,
    /// Number of chunks it is stored in.
    pub chunks: u32,
}

impl Database {
    /// Every content stored in the attachment table, in digest order:
    /// what disk space attachments use and how often each is shared.
    /// Content no document holds any more (`refs == 0`) is listed until it
    /// is reclaimed (see the [module docs](crate::attachments)).
    ///
    /// # Errors
    ///
    /// Storage or corruption errors.
    pub fn attachment_contents(&self) -> Result<Vec<StoredContent>, NookError> {
        self.read(|tx| {
            let mut out = tx
                .attach_range(&[RECORD], &[RECORD + 1])?
                .into_iter()
                .map(|(k, v)| {
                    let (rec, d) = decode_record(tx.crypto(), &id_of_key(&k)?, &v)?;
                    Ok(StoredContent {
                        sha256: to_hex(&d),
                        size: rec.size,
                        refs: rec.refs,
                        chunks: rec.chunks(),
                    })
                })
                .collect::<Result<Vec<_>, NookError>>()?;
            // Storage ids are keyed hashes on an encrypted database.
            out.sort_by(|a, b| a.sha256.cmp(&b.sha256));
            Ok(out)
        })
    }
}

// ── Keys and records ─────────────────────────────────────────────────────────

fn key33(tag: u8, d: &Digest32) -> [u8; 33] {
    let mut k = [0u8; 33];
    k[0] = tag;
    k[1..].copy_from_slice(d);
    k
}

fn chunk_key(d: &Digest32, index: u32) -> [u8; 37] {
    let mut k = [0u8; 37];
    k[0] = CHUNK;
    k[1..33].copy_from_slice(d);
    k[33..].copy_from_slice(&index.to_be_bytes());
    k
}

/// The id content `d` is stored under: its SHA-256 on an unencrypted
/// database, a keyed hash of it on an encrypted one (see the
/// [module docs](self#encrypted-databases)).
fn storage_id(crypto: Option<&Keyring>, d: &Digest32) -> Digest32 {
    crypto.map_or(*d, |k| k.attachment_id(d))
}

/// The storage id in a `r` / `o` key (`tag | id`).
fn id_of_key(k: &[u8]) -> Result<Digest32, NookError> {
    k.get(1..)
        .and_then(|b| Digest32::try_from(b).ok())
        .ok_or_else(|| NookError::Corruption {
            msg: "malformed attachment key".to_string(),
        })
}

/// The stored value of record `rec` of content `d` stored under `sid`:
/// the plain record, or on an encrypted database the record and `d`
/// sealed together.
fn encode_record(
    crypto: Option<&Keyring>,
    sid: &Digest32,
    d: &Digest32,
    rec: Record,
) -> Result<Vec<u8>, NookError> {
    let Some(k) = crypto else {
        return Ok(rec.encode().to_vec());
    };
    let mut pt = Vec::with_capacity(RECORD_LEN + 32);
    pt.extend_from_slice(&rec.encode());
    pt.extend_from_slice(d);
    k.seal_attachment_record(sid, &pt)
}

/// Reads the record stored under `sid`: the record and the SHA-256 of the
/// content.
///
/// # Errors
///
/// `NookError::Corruption` when the value is malformed or fails
/// authentication.
fn decode_record(
    crypto: Option<&Keyring>,
    sid: &Digest32,
    bytes: &[u8],
) -> Result<(Record, Digest32), NookError> {
    let Some(k) = crypto else {
        return Ok((Record::decode(bytes)?, *sid));
    };
    let pt = k.open_attachment_record(sid, bytes)?;
    let corrupt = || NookError::Corruption {
        msg: "malformed attachment record".to_string(),
    };
    if pt.len() != RECORD_LEN + 32 {
        return Err(corrupt());
    }
    let rec = Record::decode(&pt[..RECORD_LEN])?;
    let d = Digest32::try_from(&pt[RECORD_LEN..]).map_err(|_| corrupt())?;
    if k.attachment_id(&d) != *sid {
        return Err(corrupt());
    }
    Ok((rec, d))
}

/// The stored value of chunk `index` of the content stored under `sid`.
fn encode_chunk(
    crypto: Option<&Keyring>,
    sid: &Digest32,
    index: u32,
    chunk: &[u8],
) -> Result<Vec<u8>, NookError> {
    crypto.map_or_else(|| Ok(chunk.to_vec()), |k| k.seal_chunk(sid, index, chunk))
}

/// Opens chunk `index` of the content stored under `sid`.
///
/// # Errors
///
/// `NookError::Corruption` when the chunk fails authentication.
fn decode_chunk(
    crypto: Option<&Keyring>,
    sid: &Digest32,
    index: u32,
    stored: &[u8],
) -> Result<Vec<u8>, NookError> {
    crypto.map_or_else(
        || Ok(stored.to_vec()),
        |k| k.open_chunk(sid, index, stored).map(|v| v.to_vec()),
    )
}

/// The chunk index in a chunk key (`c | id | index`).
fn index_of_chunk_key(k: &[u8]) -> Option<u32> {
    k.get(33..37)
        .and_then(|b| <[u8; 4]>::try_from(b).ok())
        .map(u32::from_be_bytes)
}

/// One stored content's bookkeeping.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Record {
    pub refs: u64,
    pub size: u64,
    pub chunk_size: u32,
}

impl Record {
    fn encode(self) -> [u8; RECORD_LEN] {
        let mut out = [0u8; RECORD_LEN];
        out[0] = RECORD_VERSION;
        out[1..9].copy_from_slice(&self.refs.to_be_bytes());
        out[9..17].copy_from_slice(&self.size.to_be_bytes());
        out[17..].copy_from_slice(&self.chunk_size.to_be_bytes());
        out
    }

    fn decode(bytes: &[u8]) -> Result<Self, NookError> {
        let corrupt = || NookError::Corruption {
            msg: "malformed attachment record".to_string(),
        };
        if bytes.len() != RECORD_LEN || bytes[0] != RECORD_VERSION {
            return Err(corrupt());
        }
        let u64_at = |at: usize| {
            <[u8; 8]>::try_from(&bytes[at..at + 8])
                .map(u64::from_be_bytes)
                .map_err(|_| corrupt())
        };
        Ok(Self {
            refs: u64_at(1)?,
            size: u64_at(9)?,
            chunk_size: <[u8; 4]>::try_from(&bytes[17..21])
                .map(u32::from_be_bytes)
                .map_err(|_| corrupt())?,
        })
    }

    /// Number of chunks the content is split into.
    pub fn chunks(self) -> u32 {
        if self.size == 0 || self.chunk_size == 0 {
            return 0;
        }
        u32::try_from(self.size.div_ceil(u64::from(self.chunk_size))).unwrap_or(u32::MAX)
    }
}

/// Read access to the attachment table: a snapshot or a write transaction.
pub(crate) trait AttachSource {
    fn attach_value(&self, k: &[u8]) -> Result<Option<Vec<u8>>, NookError>;
    fn attach_entries(&self, lo: &[u8], hi: &[u8]) -> Result<Vec<Entry>, NookError>;
    /// The database's keys, or `None` for an unencrypted database.
    fn attach_crypto(&self) -> Option<&Keyring>;
}

impl AttachSource for ReadTx {
    fn attach_value(&self, k: &[u8]) -> Result<Option<Vec<u8>>, NookError> {
        self.attach_get(k)
    }
    fn attach_entries(&self, lo: &[u8], hi: &[u8]) -> Result<Vec<Entry>, NookError> {
        self.attach_range(lo, hi)
    }
    fn attach_crypto(&self) -> Option<&Keyring> {
        self.crypto()
    }
}

impl AttachSource for WriteTx<'_> {
    fn attach_value(&self, k: &[u8]) -> Result<Option<Vec<u8>>, NookError> {
        self.attach_get(k)
    }
    fn attach_entries(&self, lo: &[u8], hi: &[u8]) -> Result<Vec<Entry>, NookError> {
        self.attach_range(lo, hi)
    }
    fn attach_crypto(&self) -> Option<&Keyring> {
        self.crypto()
    }
}

/// The record stored under `sid` and the SHA-256 of its content, or `None`.
fn record_at<S: AttachSource + ?Sized>(
    src: &S,
    sid: &Digest32,
) -> Result<Option<(Record, Digest32)>, NookError> {
    src.attach_value(&key33(RECORD, sid))?
        .map(|b| decode_record(src.attach_crypto(), sid, &b))
        .transpose()
}

/// The record of the content `d`, or `None` when it is not stored.
pub(crate) fn record<S: AttachSource + ?Sized>(
    src: &S,
    d: &Digest32,
) -> Result<Option<Record>, NookError> {
    let sid = storage_id(src.attach_crypto(), d);
    Ok(record_at(src, &sid)?.map(|(rec, _)| rec))
}

/// The whole content `d`, or `None` when it is not stored.
///
/// # Errors
///
/// `NookError::Corruption` when a chunk is missing or the chunks do not add
/// up to the recorded size.
pub(crate) fn read_content<S: AttachSource + ?Sized>(
    src: &S,
    d: &Digest32,
) -> Result<Option<Vec<u8>>, NookError> {
    let crypto = src.attach_crypto();
    let sid = storage_id(crypto, d);
    let Some((rec, _)) = record_at(src, &sid)? else {
        return Ok(None);
    };
    let size = usize::try_from(rec.size).map_err(|_| NookError::Corruption {
        msg: "attachment larger than memory".to_string(),
    })?;
    // The recorded size is read from the file (a restored backup may carry
    // any value): bound the up-front reservation so a hostile size cannot
    // abort the process with a failed allocation. A larger content still
    // grows as its chunks arrive, and a size the chunks do not add up to is
    // reported below.
    let reserve = size.min(usize::try_from(DEFAULT_MAX_ATTACHMENT_SIZE).unwrap_or(usize::MAX));
    let mut out = Vec::with_capacity(reserve);
    for (i, (k, chunk)) in src
        .attach_entries(&chunk_key(&sid, 0), &chunk_upper(&sid))?
        .into_iter()
        .enumerate()
    {
        let index = index_of_chunk_key(&k)
            .filter(|&n| usize::try_from(n).is_ok_and(|n| n == i))
            .ok_or_else(|| NookError::Corruption {
                msg: format!("attachment {} is missing a chunk", to_hex(d)),
            })?;
        out.extend_from_slice(&decode_chunk(crypto, &sid, index, &chunk)?);
    }
    if out.len() != size {
        return Err(NookError::Corruption {
            msg: format!(
                "attachment {} holds {} bytes, expected {size}",
                to_hex(d),
                out.len()
            ),
        });
    }
    Ok(Some(out))
}

/// The exclusive upper bound of the chunk keys of `d`.
fn chunk_upper(d: &Digest32) -> [u8; 33] {
    let mut k = key33(CHUNK, d);
    // Chunk keys are `c | d | index`; the next digest after `d` (or the
    // next tag when `d` is all 0xff) bounds them.
    for i in (1..33).rev() {
        if k[i] == 0xff {
            k[i] = 0;
        } else {
            k[i] += 1;
            return k;
        }
    }
    k[0] += 1;
    k
}

// ── Writes ───────────────────────────────────────────────────────────────────

/// Stores `data` (unless the same content is already stored) and returns
/// its digest. New content starts with no reference, as an orphan marked
/// `mark`: storing a document that holds it takes the first reference.
pub(crate) fn store_content(
    tx: &mut WriteTx<'_>,
    data: &[u8],
    chunk_size: usize,
    mark: Mark,
) -> Result<Digest32, NookError> {
    let d = sha256(data);
    let crypto = tx.crypto_arc();
    let crypto = crypto.as_deref();
    let sid = storage_id(crypto, &d);
    if record_at(tx, &sid)?.is_some() {
        return Ok(d);
    }
    let chunk_size = chunk_size.max(1);
    for (i, chunk) in data.chunks(chunk_size).enumerate() {
        let index = u32::try_from(i).map_err(|_| NookError::InvalidArg {
            msg: "attachment has too many chunks".to_string(),
        })?;
        tx.attach_put(
            &chunk_key(&sid, index),
            &encode_chunk(crypto, &sid, index, chunk)?,
        )?;
    }
    let rec = Record {
        refs: 0,
        size: u64::try_from(data.len()).unwrap_or(u64::MAX),
        chunk_size: u32::try_from(chunk_size).unwrap_or(u32::MAX),
    };
    tx.attach_put(&key33(RECORD, &sid), &encode_record(crypto, &sid, &d, rec)?)?;
    tx.attach_put(&key33(ORPHAN, &sid), &mark.encode())?;
    Ok(d)
}

/// The attachment fields of a collection.
pub(crate) fn attachment_fields(ir: &CollectionIr) -> impl Iterator<Item = &FieldIr> + '_ {
    ir.fields.iter().filter(|f| f.ty == FieldType::Attachment)
}

/// The metadata `doc` holds in each attachment field, with the field name.
fn metas<'d>(
    ir: &'d CollectionIr,
    doc: &'d Value,
) -> impl Iterator<Item = (&'d str, Result<AttachmentMeta, NookError>)> + 'd {
    attachment_fields(ir).filter_map(move |f| {
        let v = doc.get(&f.name)?;
        if v.is_null() {
            return None;
        }
        let meta = AttachmentMeta::from_value(v).ok_or_else(|| NookError::Schema {
            msg: format!("field {:?} must be attachment metadata", f.name),
        });
        Some((f.name.as_str(), meta))
    })
}

/// Takes a reference on the content of every attachment `doc` holds.
///
/// # Errors
///
/// `NookError::InvalidArg` when an attachment's content is not stored, or
/// is stored with another size (metadata can only name content that was
/// put); storage errors.
pub(crate) fn acquire_doc(
    tx: &mut WriteTx<'_>,
    ir: &CollectionIr,
    doc: &Value,
) -> Result<(), NookError> {
    let crypto = tx.crypto_arc();
    let crypto = crypto.as_deref();
    for (field, meta) in metas(ir, doc) {
        let meta = meta?;
        let d = meta.digest()?;
        let sid = storage_id(crypto, &d);
        let Some((mut rec, _)) = record_at(tx, &sid)? else {
            return Err(NookError::InvalidArg {
                msg: format!(
                    "field {field:?} names attachment content {} that is not stored; use putAttachment to store a file",
                    meta.sha256
                ),
            });
        };
        if rec.size != meta.size {
            return Err(NookError::InvalidArg {
                msg: format!(
                    "field {field:?} gives size {} for attachment content {} of {} bytes",
                    meta.size, meta.sha256, rec.size
                ),
            });
        }
        if rec.refs == 0 {
            tx.attach_delete(&key33(ORPHAN, &sid))?;
        }
        rec.refs = rec.refs.saturating_add(1);
        tx.attach_put(&key33(RECORD, &sid), &encode_record(crypto, &sid, &d, rec)?)?;
    }
    Ok(())
}

/// Releases the references `doc` holds; content left without any becomes
/// an orphan marked `mark`.
///
/// # Errors
///
/// `NookError::Corruption` when a reference has no record; storage errors.
pub(crate) fn release_doc(
    tx: &mut WriteTx<'_>,
    ir: &CollectionIr,
    doc: &Value,
    mark: Mark,
) -> Result<(), NookError> {
    let crypto = tx.crypto_arc();
    let crypto = crypto.as_deref();
    for (field, meta) in metas(ir, doc) {
        let meta = meta?;
        let d = meta.digest()?;
        let sid = storage_id(crypto, &d);
        let Some((mut rec, _)) = record_at(tx, &sid)? else {
            return Err(NookError::Corruption {
                msg: format!(
                    "field {field:?} names attachment content {} that is not stored",
                    meta.sha256
                ),
            });
        };
        rec.refs = rec.refs.saturating_sub(1);
        tx.attach_put(&key33(RECORD, &sid), &encode_record(crypto, &sid, &d, rec)?)?;
        if rec.refs == 0 {
            tx.attach_put(&key33(ORPHAN, &sid), &mark.encode())?;
        }
    }
    Ok(())
}

/// Deletes the content stored under `sid`: its chunks, record and orphan
/// marker.
fn delete_content(tx: &mut WriteTx<'_>, sid: &Digest32) -> Result<(), NookError> {
    for (k, _) in tx.attach_range(&chunk_key(sid, 0), &chunk_upper(sid))? {
        tx.attach_delete(&k)?;
    }
    tx.attach_delete(&key33(RECORD, sid))?;
    tx.attach_delete(&key33(ORPHAN, sid))
}

/// Sweeps orphaned content just before a commit (see the
/// [module docs](self#reclaiming-content)). `stacks` is the undo history,
/// `None` when undo is off.
pub(crate) fn before_commit(
    tx: &mut WriteTx<'_>,
    db: &Database,
    stacks: Option<&crate::undo::Stacks>,
) -> Result<(), NookError> {
    let orphans = tx.attach_range(&[ORPHAN], &[ORPHAN + 1])?;
    if orphans.is_empty() {
        return Ok(());
    }
    let now = db.attachment_mark();
    for (k, v) in orphans {
        let Ok(sid) = id_of_key(&k) else {
            continue;
        };
        let rec = record_at(tx, &sid)?;
        if rec.is_some_and(|(r, _)| r.refs > 0) {
            // Re-acquired since; the marker is stale.
            tx.attach_delete(&k)?;
            continue;
        }
        if let (Some(stacks), Some((_, d))) = (stacks, rec) {
            let mark = Mark::decode(&v);
            let this_commit = mark.session == now.session && mark.generation >= now.generation;
            // Undo images are document JSON, which names content by its
            // real digest (the record holds it, also when the key is a
            // keyed storage id).
            if this_commit || stacks.mentions(to_hex(&d).as_bytes()) {
                continue;
            }
        }
        delete_content(tx, &sid)?;
    }
    Ok(())
}

/// Every attachment-table row as stored (encrypted on an encrypted
/// database), for a backup.
pub(crate) fn all_rows(tx: &ReadTx) -> Result<Vec<Entry>, NookError> {
    tx.attach_all()
}

fn corrupt_section(msg: &str) -> NookError {
    NookError::Corruption {
        msg: format!("backup attachment section: {msg}"),
    }
}

/// Writes the attachment rows of a backup into `tx`.
///
/// When neither the backup nor the target is encrypted the rows are copied
/// as they are. Otherwise every content is read with the backup's keys
/// (`source`, `None` for an unencrypted backup), checked against its
/// digest, and stored again under the target's storage ids and keys.
///
/// # Errors
///
/// `NookError::Corruption` when a row is malformed, fails authentication,
/// or a content is incomplete or does not match its digest; storage errors.
pub(crate) fn restore_rows(
    tx: &mut WriteTx<'_>,
    rows: Vec<Entry>,
    source: Option<&Keyring>,
) -> Result<(), NookError> {
    let target = tx.crypto_arc();
    let target = target.as_deref();
    if source.is_none() && target.is_none() {
        for (k, v) in &rows {
            tx.attach_put(k, v)?;
        }
        return Ok(());
    }
    let mut chunks_total = 0usize;
    for (k, _) in &rows {
        match k.first() {
            Some(&CHUNK) => chunks_total += 1,
            Some(&RECORD | &ORPHAN) => {}
            _ => return Err(corrupt_section("unknown row")),
        }
    }
    let rows: std::collections::BTreeMap<Vec<u8>, Vec<u8>> = rows.into_iter().collect();
    let mut chunks_used = 0usize;
    for (k, v) in rows.range(vec![RECORD]..vec![RECORD + 1]) {
        let sid = id_of_key(k)?;
        let (rec, d) = decode_record(source, &sid, v)?;
        let new_sid = storage_id(target, &d);
        let mut hasher = Sha256::new();
        let mut size = 0u64;
        for index in 0..rec.chunks() {
            let stored = rows
                .get(chunk_key(&sid, index).as_slice())
                .ok_or_else(|| corrupt_section("a chunk is missing"))?;
            let chunk = decode_chunk(source, &sid, index, stored)?;
            hasher.update(&chunk);
            size += u64::try_from(chunk.len()).unwrap_or(u64::MAX);
            tx.attach_put(
                &chunk_key(&new_sid, index),
                &encode_chunk(target, &new_sid, index, &chunk)?,
            )?;
            chunks_used += 1;
        }
        if size != rec.size || Digest32::from(hasher.finalize()) != d {
            return Err(corrupt_section("a content does not match its digest"));
        }
        tx.attach_put(
            &key33(RECORD, &new_sid),
            &encode_record(target, &new_sid, &d, rec)?,
        )?;
        if let Some(mark) = rows.get(key33(ORPHAN, &sid).as_slice()) {
            tx.attach_put(&key33(ORPHAN, &new_sid), mark)?;
        }
    }
    if chunks_used != chunks_total {
        return Err(corrupt_section("a chunk belongs to no content"));
    }
    Ok(())
}

/// Moves every stored content from the keys `old` to the keys `new`
/// (`None`: unencrypted) inside `tx`, one chunk at a time: re-encrypts (or
/// decrypts) chunks and records and re-keys their storage ids. Used by a
/// rekey, in its single write transaction.
///
/// # Errors
///
/// `NookError::Corruption` when a stored value fails authentication or a
/// chunk is missing; storage errors.
pub(crate) fn rekey_rows(
    tx: &mut WriteTx<'_>,
    old: Option<&Keyring>,
    new: Option<&Keyring>,
) -> Result<(), NookError> {
    for (k, v) in tx.attach_range(&[RECORD], &[RECORD + 1])? {
        let sid = id_of_key(&k)?;
        let (rec, d) = decode_record(old, &sid, &v)?;
        let new_sid = storage_id(new, &d);
        for index in 0..rec.chunks() {
            let key = chunk_key(&sid, index);
            let stored = tx.attach_get(&key)?.ok_or_else(|| NookError::Corruption {
                msg: format!("attachment {} is missing a chunk", to_hex(&d)),
            })?;
            let chunk = zeroize::Zeroizing::new(decode_chunk(old, &sid, index, &stored)?);
            tx.attach_delete(&key)?;
            tx.attach_put(
                &chunk_key(&new_sid, index),
                &encode_chunk(new, &new_sid, index, &chunk)?,
            )?;
        }
        let mark = tx.attach_get(&key33(ORPHAN, &sid))?;
        tx.attach_delete(&key33(RECORD, &sid))?;
        tx.attach_delete(&key33(ORPHAN, &sid))?;
        tx.attach_put(
            &key33(RECORD, &new_sid),
            &encode_record(new, &new_sid, &d, rec)?,
        )?;
        if let Some(mark) = mark {
            tx.attach_put(&key33(ORPHAN, &new_sid), &mark)?;
        }
    }
    Ok(())
}

/// Checks a value read from a document as attachment metadata.
pub(crate) fn meta_of(field: &str, v: Option<&Value>) -> Result<Option<AttachmentMeta>, NookError> {
    match v {
        None | Some(Value::Null) => Ok(None),
        Some(v) => AttachmentMeta::from_value(v)
            .map(Some)
            .ok_or_else(|| NookError::Corruption {
                msg: format!("field {field:?} holds malformed attachment metadata"),
            }),
    }
}

/// Parses `sha256` hex into a digest (for callers holding metadata).
pub(crate) fn digest_of(meta: &AttachmentMeta) -> Result<Digest32, NookError> {
    meta.digest()
}

/// Checks and normalizes the name and MIME type of content being put.
pub(crate) fn checked_input(input: &AttachmentInput) -> Result<(String, String), NookError> {
    let invalid = |msg: String| NookError::InvalidArg { msg };
    if input.name.chars().count() > MAX_NAME_CHARS || input.name.chars().any(char::is_control) {
        return Err(invalid(format!(
            "attachment name must be at most {MAX_NAME_CHARS} characters without control characters"
        )));
    }
    let mime = match input.mime.as_deref().map(str::trim) {
        None | Some("") => DEFAULT_MIME.to_string(),
        Some(m) => m.to_ascii_lowercase(),
    };
    if !is_mime(&mime) {
        return Err(invalid(format!(
            "{mime:?} is not a MIME type (expected \"type/subtype\")"
        )));
    }
    Ok((input.name.clone(), mime))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hex_round_trips_and_rejects_upper_case() {
        let d = sha256(b"abc");
        let hex = to_hex(&d);
        assert_eq!(
            hex,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(parse_hex(&hex), Some(d));
        assert_eq!(parse_hex(&hex.to_uppercase()), None);
        assert_eq!(parse_hex("abc"), None);
    }

    #[test]
    fn mime_patterns_and_matching() {
        assert!(is_mime_pattern("image/*"));
        assert!(is_mime_pattern("*/*"));
        assert!(is_mime_pattern("application/pdf"));
        assert!(!is_mime_pattern("image"));
        assert!(!is_mime_pattern("*/png"));
        let accept = vec!["image/*".to_string(), "application/pdf".to_string()];
        assert!(mime_accepted(&accept, "image/png"));
        assert!(mime_accepted(&accept, "IMAGE/JPEG"));
        assert!(mime_accepted(&accept, "application/pdf; x=1"));
        assert!(!mime_accepted(&accept, "text/plain"));
        assert!(!mime_accepted(&accept, "imagex/png"));
        assert!(mime_accepted(&[], "text/plain"));
    }

    #[test]
    fn record_counts_chunks() {
        let rec = |size| Record {
            refs: 0,
            size,
            chunk_size: 4,
        };
        assert_eq!(rec(0).chunks(), 0);
        assert_eq!(rec(1).chunks(), 1);
        assert_eq!(rec(4).chunks(), 1);
        assert_eq!(rec(5).chunks(), 2);
        assert_eq!(Record::decode(&rec(9).encode()).unwrap(), rec(9));
    }

    /// A source holding one record and no chunks, as a hostile backup
    /// restored without re-encoding can leave behind.
    struct OneRecord(Vec<u8>);
    impl AttachSource for OneRecord {
        fn attach_value(&self, k: &[u8]) -> Result<Option<Vec<u8>>, NookError> {
            Ok((k.first() == Some(&RECORD)).then(|| self.0.clone()))
        }
        fn attach_entries(&self, _lo: &[u8], _hi: &[u8]) -> Result<Vec<Entry>, NookError> {
            Ok(Vec::new())
        }
        fn attach_crypto(&self) -> Option<&Keyring> {
            None
        }
    }

    #[test]
    fn huge_recorded_size_is_corruption_not_an_allocation() {
        let rec = Record {
            refs: 1,
            size: u64::MAX / 2,
            chunk_size: 4,
        };
        let src = OneRecord(rec.encode().to_vec());
        let err = read_content(&src, &sha256(b"x")).unwrap_err();
        assert_eq!(err.kind(), crate::error::NookErrorKind::Corruption);
    }

    #[test]
    fn chunk_upper_bounds_only_its_digest() {
        let d = [0xffu8; 32];
        assert!(chunk_key(&d, u32::MAX).as_slice() < chunk_upper(&d).as_slice());
        let mut e = [0u8; 32];
        e[31] = 7;
        let mut next = e;
        next[31] = 8;
        assert!(chunk_key(&e, u32::MAX).as_slice() < chunk_upper(&e).as_slice());
        assert!(chunk_upper(&e).as_slice() <= chunk_key(&next, 0).as_slice());
    }

    #[test]
    fn metadata_shape_is_exact() {
        let ok = serde_json::json!({"id":"a","name":"n","mime":"image/png","size":3,
            "sha256": to_hex(&sha256(b"abc"))});
        assert!(AttachmentMeta::from_value(&ok).is_some());
        let mut extra = ok.clone();
        extra["x"] = Value::from(1);
        assert!(AttachmentMeta::from_value(&extra).is_none());
        let mut neg = ok;
        neg["size"] = Value::from(-1);
        assert!(AttachmentMeta::from_value(&neg).is_none());
    }
}
