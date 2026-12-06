//! Ordered, persistent change log.
//!
//! When enabled ([`Database::enable_change_log`]), every commit that changes
//! documents appends one entry per changed document to the `change_log`
//! table, inside the same redb write transaction as the change itself: the
//! log can never disagree with the data, even after a crash.
//!
//! Entries are captured in [`Database::write`], the single commit path, from
//! the transaction's change records: every write method (and every future
//! one) is covered without being aware of the log. Each entry carries the
//! document's stored bytes before and after the commit (net of everything the
//! transaction did to it), so the log can drive sync, export, search indexes or
//! history views built on top of it.
//!
//! # Sequence numbers
//!
//! Entries are keyed by `seq`, taken from a persisted counter: strictly
//! increasing, never reused, even after entries are trimmed. Retained
//! entries always form one contiguous range of seqs. `tx` is the seq of the
//! first entry of the commit, so entries sharing a `tx` were committed
//! together.
//!
//! # Retention
//!
//! [`ChangeLogOptions::max_entries`] and [`ChangeLogOptions::max_age`] trim
//! the oldest entries. Trimming runs inside each commit with bounded work
//! (at most the number of entries appended plus [`TRIM_SLACK`]); the full trim
//! runs once, when the log is enabled.
//!
//! # Writes while the log is off
//!
//! A commit made while the log exists but is not enabled marks the log stale.
//! The next [`Database::enable_change_log`] then drops every retained entry
//! (the seq counter carries on), so a reader holding an older cursor learns
//! that it missed changes instead of silently skipping them.
//!
//! # Restore
//!
//! A restore keeps the log (backups never contain it) and appends one
//! [`LogOp::Reset`] entry per collection it cleared or restored.
//!
//! # Encryption
//!
//! On an encrypted database (see [`crate::crypto`]) an entry is version
//! [`SEALED_VERSION`]: its commit time and `tx` stay readable (so retention
//! can trim by age without the key), everything else (op, collection, id,
//! before, after) is sealed with AES-256-GCM, bound to the entry's seq so
//! entries cannot be swapped or reordered.

use std::collections::{BTreeSet, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::RwLock;
use std::time::{Duration, UNIX_EPOCH};

use redb::{ReadableTable, Table, TableDefinition};

use crate::crypto::Keyring;
use crate::database::{map_redb_storage_error, map_redb_table_error, Database};
use crate::error::NookError;
use crate::migrate::is_reserved_collection;
use crate::notify::{ChangeOp, DocChange};
use crate::storage::{ReadTx, WriteTx};
use crate::timestamps::Clock;

/// The log entries, keyed by seq.
pub(crate) const LOG: TableDefinition<u64, &[u8]> = TableDefinition::new("change_log");
/// Log bookkeeping: [`NEXT_SEQ`] and [`STALE`].
const LOG_META: TableDefinition<&str, u64> = TableDefinition::new("change_log_meta");
/// The seq the next entry gets.
const NEXT_SEQ: &str = "next_seq";
/// Present when a commit happened while the log was off.
const STALE: &str = "stale";

/// Deletions a commit may make beyond the number of entries it appends, so
/// that a backlog of expired entries drains over a few commits.
pub const TRIM_SLACK: usize = 64;

/// Version byte of the entry encoding.
const ENTRY_VERSION: u8 = 1;
/// Version byte of an entry sealed with the database's key.
const SEALED_VERSION: u8 = 2;
/// Length of the readable part of an entry: version, `at_ms`, `tx`.
const HEADER_LEN: usize = 17;

/// How the change log is kept. All limits are optional; without any, the log
/// grows without bound.
#[derive(Debug, Clone, Default)]
pub struct ChangeLogOptions {
    /// Keep at most this many entries (the newest ones). `0` is treated as 1.
    pub max_entries: Option<u64>,
    /// Drop entries older than this.
    pub max_age: Option<Duration>,
    /// Source of entry timestamps (and of "now" for `max_age`). The system
    /// clock by default; tests pass a controllable one.
    pub clock: Clock,
}

/// What happened to a document.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogOp {
    /// The document did not exist before the commit.
    Insert,
    /// The document existed before and after the commit, with other content.
    Update,
    /// The document no longer exists after the commit.
    Delete,
    /// Every document of the collection may have changed (a restore). The
    /// entry has no id, before or after: readers resync the collection.
    Reset,
}

impl LogOp {
    /// `"insert"`, `"update"`, `"delete"` or `"reset"`.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Insert => "insert",
            Self::Update => "update",
            Self::Delete => "delete",
            Self::Reset => "reset",
        }
    }

    const fn tag(self) -> u8 {
        match self {
            Self::Insert => 0,
            Self::Update => 1,
            Self::Delete => 2,
            Self::Reset => 3,
        }
    }

    fn from_tag(tag: u8) -> Result<Self, NookError> {
        Ok(match tag {
            0 => Self::Insert,
            1 => Self::Update,
            2 => Self::Delete,
            3 => Self::Reset,
            _ => return Err(corrupt("unknown change log op")),
        })
    }
}

/// One change log entry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LogEntry {
    /// Position in the log: strictly increasing, never reused.
    pub seq: u64,
    /// The seq of the first entry of the same commit.
    pub tx: u64,
    /// Commit time, in milliseconds since the Unix epoch.
    pub at_ms: u64,
    /// The collection the document belongs to.
    pub collection: String,
    /// What happened.
    pub op: LogOp,
    /// The document id (empty for [`LogOp::Reset`]).
    pub id: Vec<u8>,
    /// The stored document before the commit, if it existed.
    pub before: Option<Vec<u8>>,
    /// The stored document after the commit, if it exists.
    pub after: Option<Vec<u8>>,
}

/// A page of the log, as returned by [`Database::change_log_read`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LogPage {
    /// The entries, in seq order.
    pub entries: Vec<LogEntry>,
    /// The seq of the newest entry ever written (`0` when none was).
    pub head: u64,
    /// The seq of the oldest retained entry, or `head + 1` when none is
    /// retained. A reader whose cursor is below `oldest - 1` missed entries.
    pub oldest: u64,
    /// The cursor to read the next page from: the seq of the last entry the
    /// read examined (entries filtered out by collection included).
    pub next: u64,
}

/// The net change of one document in one commit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DocDiff {
    pub collection: String,
    pub id: Vec<u8>,
    pub before: Option<Vec<u8>>,
    pub after: Option<Vec<u8>>,
}

impl DocDiff {
    const fn op(&self) -> LogOp {
        match (&self.before, &self.after) {
            (None, _) => LogOp::Insert,
            (Some(_), None) => LogOp::Delete,
            (Some(_), Some(_)) => LogOp::Update,
        }
    }
}

/// What a commit changed, as captured for the log and for undo.
#[derive(Debug, Default)]
pub(crate) struct Captured {
    /// Net document changes, in first-touch order.
    pub diffs: Vec<DocDiff>,
    /// Collections reset as a whole, in first-touch order.
    pub resets: Vec<String>,
}

/// The database's change log configuration.
#[derive(Debug, Default)]
pub(crate) struct LogState {
    /// `Some` while the log is enabled.
    options: RwLock<Option<ChangeLogOptions>>,
    /// Set while a log exists on disk but is not enabled and has not been
    /// marked stale yet in this session.
    dormant: AtomicBool,
}

impl LogState {
    pub(crate) fn options(&self) -> Option<ChangeLogOptions> {
        self.options
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    pub(crate) fn is_dormant(&self) -> bool {
        self.dormant.load(Ordering::SeqCst)
    }

    pub(crate) fn set_dormant(&self, v: bool) {
        self.dormant.store(v, Ordering::SeqCst);
    }

    fn set_options(&self, opts: Option<ChangeLogOptions>) {
        *self
            .options
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = opts;
    }
}

fn corrupt(msg: &str) -> NookError {
    NookError::Corruption {
        msg: format!("change log: {msg}"),
    }
}

fn millis(clock: &Clock) -> u64 {
    clock
        .now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

fn put_bytes(out: &mut Vec<u8>, bytes: &[u8]) {
    let len = u32::try_from(bytes.len()).unwrap_or(u32::MAX);
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(bytes);
}

fn put_opt(out: &mut Vec<u8>, bytes: Option<&[u8]>) {
    match bytes {
        None => out.push(0),
        Some(b) => {
            out.push(1);
            put_bytes(out, b);
        }
    }
}

/// Encodes an entry (without its seq, which is the key).
///
/// Layout: version `u8`, `at_ms` `u64` BE, `tx` `u64` BE, op `u8`, then
/// length-prefixed (`u32` BE) collection and id, then before and after,
/// each a presence byte followed by a length-prefixed value.
///
/// With `crypto`, the version is [`SEALED_VERSION`] and everything after
/// `tx` is sealed, with `"seq | version | at_ms | tx"` as associated data.
#[allow(clippy::too_many_arguments)]
fn encode_entry(
    crypto: Option<&Keyring>,
    seq: u64,
    tx: u64,
    at_ms: u64,
    collection: &str,
    op: LogOp,
    id: &[u8],
    before: Option<&[u8]>,
    after: Option<&[u8]>,
) -> Result<Vec<u8>, NookError> {
    let len = 32
        + collection.len()
        + id.len()
        + before.map_or(0, <[u8]>::len)
        + after.map_or(0, <[u8]>::len);
    let mut body = Vec::with_capacity(len);
    body.push(op.tag());
    put_bytes(&mut body, collection.as_bytes());
    put_bytes(&mut body, id);
    put_opt(&mut body, before);
    put_opt(&mut body, after);
    let mut out = Vec::with_capacity(HEADER_LEN + len);
    out.push(if crypto.is_some() {
        SEALED_VERSION
    } else {
        ENTRY_VERSION
    });
    out.extend_from_slice(&at_ms.to_be_bytes());
    out.extend_from_slice(&tx.to_be_bytes());
    match crypto {
        None => out.extend_from_slice(&body),
        Some(k) => {
            let sealed = k.seal_log(&entry_aad(seq, &out), &body);
            zeroize::Zeroize::zeroize(&mut body);
            out.extend_from_slice(&sealed?);
        }
    }
    Ok(out)
}

/// Associated data of a sealed entry: its seq and readable header.
fn entry_aad(seq: u64, header: &[u8]) -> Vec<u8> {
    let mut aad = Vec::with_capacity(8 + header.len());
    aad.extend_from_slice(&seq.to_be_bytes());
    aad.extend_from_slice(header);
    aad
}

/// A cursor over encoded entry bytes.
struct Reader<'a>(&'a [u8]);

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], NookError> {
        if self.0.len() < n {
            return Err(corrupt("truncated entry"));
        }
        let (head, rest) = self.0.split_at(n);
        self.0 = rest;
        Ok(head)
    }

    fn u8(&mut self) -> Result<u8, NookError> {
        Ok(self.take(1)?[0])
    }

    fn u64(&mut self) -> Result<u64, NookError> {
        let mut b = [0u8; 8];
        b.copy_from_slice(self.take(8)?);
        Ok(u64::from_be_bytes(b))
    }

    fn bytes(&mut self) -> Result<&'a [u8], NookError> {
        let mut b = [0u8; 4];
        b.copy_from_slice(self.take(4)?);
        self.take(u32::from_be_bytes(b) as usize)
    }

    fn opt(&mut self) -> Result<Option<Vec<u8>>, NookError> {
        match self.u8()? {
            0 => Ok(None),
            1 => Ok(Some(self.bytes()?.to_vec())),
            _ => Err(corrupt("bad presence byte")),
        }
    }
}

fn decode_entry(crypto: Option<&Keyring>, seq: u64, bytes: &[u8]) -> Result<LogEntry, NookError> {
    let mut r = Reader(bytes);
    let version = r.u8()?;
    let at_ms = r.u64()?;
    let tx = r.u64()?;
    let opened;
    match version {
        // An encrypted database only ever writes sealed entries (the log
        // must be empty before a file becomes encrypted, and rekey reseals
        // every entry), so an unsealed one there was written by someone
        // without the key.
        ENTRY_VERSION if crypto.is_some() => {
            return Err(corrupt(
                "unencrypted entry in an encrypted change log: the database file was modified",
            ));
        }
        ENTRY_VERSION => {}
        SEALED_VERSION => {
            let Some(k) = crypto else {
                return Err(NookError::Encryption {
                    msg: "change log entry is encrypted, but the database was opened without a key"
                        .to_string(),
                });
            };
            opened = k.open_log(&entry_aad(seq, &bytes[..HEADER_LEN]), r.0)?;
            r = Reader(&opened);
        }
        _ => return Err(corrupt("unknown entry version")),
    }
    let op = LogOp::from_tag(r.u8()?)?;
    let collection = std::str::from_utf8(r.bytes()?)
        .map_err(|_| corrupt("collection name is not UTF-8"))?
        .to_string();
    let id = r.bytes()?.to_vec();
    let before = r.opt()?;
    let after = r.opt()?;
    Ok(LogEntry {
        seq,
        tx,
        at_ms,
        collection,
        op,
        id,
        before,
        after,
    })
}

/// The commit time of an encoded entry, read without decoding the rest.
fn entry_at(bytes: &[u8]) -> Result<u64, NookError> {
    let mut r = Reader(bytes);
    r.take(1)?;
    r.u64()
}

/// Turns a transaction's change records into net per-document diffs.
///
/// `wanted` decides which collections are captured at all; the reserved
/// internal collection never is. `before` reads come from `snapshot` (the
/// last committed state: the caller holds the writer slot), `after` reads
/// from `tx`.
pub(crate) fn capture(
    snapshot: &ReadTx,
    tx: &WriteTx<'_>,
    touched: &[DocChange],
    wanted: impl Fn(&str) -> bool,
) -> Result<Captured, NookError> {
    let mut out = Captured::default();
    let mut seen: HashSet<(&str, &[u8])> = HashSet::new();
    let mut reset: BTreeSet<&str> = BTreeSet::new();
    for c in touched {
        if is_reserved_collection(&c.collection) || !wanted(&c.collection) {
            continue;
        }
        if c.op == ChangeOp::Reset {
            // An index build also records a reset (queries may take another
            // path), but leaves every document as it was: only a wholesale
            // rewrite of the documents is a reset of the data.
            if tx.rewrote_entries() && reset.insert(&c.collection) {
                out.resets.push(c.collection.clone());
            }
            continue;
        }
        if !seen.insert((&c.collection, &c.doc_id)) {
            continue;
        }
        let before = snapshot.get(&c.collection, &c.doc_id)?;
        let after = tx.get(&c.collection, &c.doc_id)?;
        if before != after {
            out.diffs.push(DocDiff {
                collection: c.collection.clone(),
                id: c.doc_id.clone(),
                before,
                after,
            });
        }
    }
    // A document of a collection reset in the same commit is covered by the
    // reset entry.
    if !reset.is_empty() {
        out.diffs.retain(|d| !reset.contains(d.collection.as_str()));
    }
    Ok(out)
}

fn next_seq(meta: &Table<'_, &'static str, u64>) -> Result<u64, NookError> {
    Ok(meta
        .get(NEXT_SEQ)
        .map_err(map_redb_storage_error)?
        .map_or(1, |v| v.value()))
}

/// Appends `captured` to the log inside `txn` and trims it by `opts`.
pub(crate) fn append(
    txn: &redb::WriteTransaction,
    captured: &Captured,
    opts: &ChangeLogOptions,
    crypto: Option<&Keyring>,
) -> Result<(), NookError> {
    if captured.diffs.is_empty() && captured.resets.is_empty() {
        return Ok(());
    }
    let mut meta = txn.open_table(LOG_META).map_err(map_redb_table_error)?;
    let mut log = txn.open_table(LOG).map_err(map_redb_table_error)?;
    let mut seq = next_seq(&meta)?;
    let tx = seq;
    let at = millis(&opts.clock);
    for c in &captured.resets {
        let bytes = encode_entry(crypto, seq, tx, at, c, LogOp::Reset, &[], None, None)?;
        log.insert(seq, bytes.as_slice())
            .map_err(map_redb_storage_error)?;
        seq += 1;
    }
    for d in &captured.diffs {
        let bytes = encode_entry(
            crypto,
            seq,
            tx,
            at,
            &d.collection,
            d.op(),
            &d.id,
            d.before.as_deref(),
            d.after.as_deref(),
        )?;
        log.insert(seq, bytes.as_slice())
            .map_err(map_redb_storage_error)?;
        seq += 1;
    }
    meta.insert(NEXT_SEQ, seq).map_err(map_redb_storage_error)?;
    let appended = captured.diffs.len() + captured.resets.len();
    trim(&mut log, seq, opts, Some(appended + TRIM_SLACK))
}

/// Deletes the oldest entries `opts` no longer retains, at most `budget`.
fn trim(
    log: &mut Table<'_, u64, &'static [u8]>,
    next: u64,
    opts: &ChangeLogOptions,
    budget: Option<usize>,
) -> Result<(), NookError> {
    if opts.max_entries.is_none() && opts.max_age.is_none() {
        return Ok(());
    }
    let now = millis(&opts.clock);
    let max_age = opts
        .max_age
        .map(|a| u64::try_from(a.as_millis()).unwrap_or(u64::MAX));
    let mut removed = 0usize;
    while budget.map_or(true, |b| removed < b) {
        let (first, at) = {
            let Some((k, v)) = log.first().map_err(map_redb_storage_error)? else {
                break;
            };
            (k.value(), entry_at(v.value())?)
        };
        let over_count = opts
            .max_entries
            .is_some_and(|m| next.saturating_sub(first) > m.max(1));
        let too_old = max_age.is_some_and(|a| at.saturating_add(a) < now);
        if !(over_count || too_old) {
            break;
        }
        log.remove(first).map_err(map_redb_storage_error)?;
        removed += 1;
    }
    Ok(())
}

/// Re-encodes every retained entry inside `txn`: opened with `old`,
/// written with `new` (`None`: unencrypted). Used by a rekey.
pub(crate) fn reencode(
    txn: &redb::WriteTransaction,
    old: Option<&Keyring>,
    new: Option<&Keyring>,
) -> Result<(), NookError> {
    let mut log = match txn.open_table(LOG) {
        Ok(t) => t,
        Err(e) => return Err(map_redb_table_error(e)),
    };
    let mut rows = Vec::new();
    for row in log.iter().map_err(map_redb_storage_error)? {
        let (k, v) = row.map_err(map_redb_storage_error)?;
        rows.push((k.value(), decode_entry(old, k.value(), v.value())?));
    }
    for (seq, e) in rows {
        let bytes = encode_entry(
            new,
            seq,
            e.tx,
            e.at_ms,
            &e.collection,
            e.op,
            &e.id,
            e.before.as_deref(),
            e.after.as_deref(),
        )?;
        log.insert(seq, bytes.as_slice())
            .map_err(map_redb_storage_error)?;
    }
    Ok(())
}

/// Marks the log stale inside `txn` (a commit happened while it was off).
pub(crate) fn mark_stale(txn: &redb::WriteTransaction) -> Result<(), NookError> {
    let mut meta = txn.open_table(LOG_META).map_err(map_redb_table_error)?;
    meta.insert(STALE, 1).map_err(map_redb_storage_error)?;
    Ok(())
}

/// `true` when the database holds a change log (enabled now or before).
pub(crate) fn log_exists(db: &redb::Database) -> Result<bool, NookError> {
    let txn = db
        .begin_read()
        .map_err(|e| NookError::Transaction { msg: e.to_string() })?;
    match txn.open_table(LOG_META) {
        Ok(_) => Ok(true),
        Err(redb::TableError::TableDoesNotExist(_)) => Ok(false),
        Err(e) => Err(map_redb_table_error(e)),
    }
}

impl Database {
    /// Enables the change log with `opts` for this handle. From now on every
    /// commit that changes documents appends its changes to the log, in the
    /// same write transaction.
    ///
    /// Runs one write transaction that creates the log if needed, drops the
    /// retained entries if the log was marked stale (see the module docs),
    /// and trims it to `opts`.
    ///
    /// # Errors
    ///
    /// Storage errors from that write transaction.
    pub fn enable_change_log(&self, opts: ChangeLogOptions) -> Result<(), NookError> {
        let txn = self
            .inner
            .begin_write()
            .map_err(|e| NookError::Transaction { msg: e.to_string() })?;
        {
            let mut meta = txn.open_table(LOG_META).map_err(map_redb_table_error)?;
            let mut log = txn.open_table(LOG).map_err(map_redb_table_error)?;
            let next = next_seq(&meta)?;
            meta.insert(NEXT_SEQ, next)
                .map_err(map_redb_storage_error)?;
            let stale = meta
                .remove(STALE)
                .map_err(map_redb_storage_error)?
                .is_some();
            if stale {
                log.retain(|_, _| false).map_err(map_redb_storage_error)?;
            }
            trim(&mut log, next, &opts, None)?;
        }
        txn.commit()
            .map_err(|e| NookError::Transaction { msg: e.to_string() })?;
        self.log.set_dormant(false);
        self.log.set_options(Some(opts));
        Ok(())
    }

    /// `true` while the change log is enabled on this handle.
    #[must_use]
    pub fn change_log_enabled(&self) -> bool {
        self.log.options().is_some()
    }

    /// Reads up to `limit` entries with a seq above `since`, in seq order.
    /// With `collections`, only entries of those collections are returned
    /// (the page's `next` cursor still moves past the others).
    ///
    /// Works whether or not the log is enabled on this handle (an absent
    /// log reads as empty).
    ///
    /// # Errors
    ///
    /// Storage or corruption errors.
    pub fn change_log_read(
        &self,
        since: u64,
        limit: usize,
        collections: Option<&[String]>,
    ) -> Result<LogPage, NookError> {
        let (txn, crypto) = {
            let crypto = self.crypto_lock();
            let txn = self
                .inner
                .begin_read()
                .map_err(|e| NookError::Transaction { msg: e.to_string() })?;
            (txn, crypto.clone())
        };
        let head = match txn.open_table(LOG_META) {
            Ok(meta) => meta
                .get(NEXT_SEQ)
                .map_err(map_redb_storage_error)?
                .map_or(0, |v| v.value().saturating_sub(1)),
            Err(redb::TableError::TableDoesNotExist(_)) => 0,
            Err(e) => return Err(map_redb_table_error(e)),
        };
        let log = match txn.open_table(LOG) {
            Ok(t) => t,
            Err(redb::TableError::TableDoesNotExist(_)) => {
                return Ok(LogPage {
                    entries: Vec::new(),
                    head,
                    oldest: head + 1,
                    next: since.max(head),
                })
            }
            Err(e) => return Err(map_redb_table_error(e)),
        };
        let oldest = log
            .first()
            .map_err(map_redb_storage_error)?
            .map_or(head + 1, |(k, _)| k.value());
        let wanted: Option<HashSet<&str>> =
            collections.map(|cs| cs.iter().map(String::as_str).collect());
        let mut entries = Vec::new();
        let mut next = since.max(head);
        if limit > 0 && since < head {
            for row in log
                .range(since.saturating_add(1)..)
                .map_err(map_redb_storage_error)?
            {
                let (k, v) = row.map_err(map_redb_storage_error)?;
                let entry = decode_entry(crypto.as_deref(), k.value(), v.value())?;
                if wanted
                    .as_ref()
                    .map_or(true, |w| w.contains(entry.collection.as_str()))
                {
                    entries.push(entry);
                    if entries.len() >= limit {
                        next = k.value();
                        break;
                    }
                }
            }
        } else if limit == 0 {
            next = since;
        }
        Ok(LogPage {
            entries,
            head,
            oldest,
            next,
        })
    }

    /// The seq of the newest log entry ever written (`0` when none was).
    ///
    /// # Errors
    ///
    /// Storage errors.
    pub fn change_log_head(&self) -> Result<u64, NookError> {
        Ok(self.change_log_read(u64::MAX, 0, None)?.head)
    }
}
