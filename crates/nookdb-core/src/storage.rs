//! Read and write transaction handles wrapping redb transactions.

use std::collections::{BTreeMap, BTreeSet};
use std::ops::Bound;
use std::sync::Arc;

use redb::{ReadableTable, Table, TableDefinition};

use crate::codec::{
    collection_of_composite, collection_prefix_lower, collection_prefix_upper, encode_key,
    strip_collection_prefix,
};
use crate::crypto::Keyring;
use crate::database::{map_redb_storage_error, map_redb_table_error};
use crate::error::NookError;
use crate::notify::{ChangeOp, DocChange};

/// All entries live in this single redb table. Collection routing is
/// done via composite keys (see `crate::codec`).
pub(crate) const ENTRIES: TableDefinition<&[u8], &[u8]> = TableDefinition::new("entries");

/// One (key, value) pair from a `list_collection` scan. Both byte vectors.
pub type Entry = (Vec<u8>, Vec<u8>);

/// The stored key of document `key` of `collection`: `{collection}\0{key}`
/// on an unencrypted database, `{collection}\0{token}` on an encrypted one
/// (see [`crate::crypto`]).
fn stored_key(
    crypto: Option<&Keyring>,
    collection: &str,
    key: &[u8],
) -> Result<Vec<u8>, NookError> {
    crypto.map_or_else(
        || encode_key(collection, key),
        |k| encode_key(collection, &k.doc_token(collection, key)),
    )
}

/// The stored value of document `key` of `collection` (sealed with its id
/// on an encrypted database).
fn stored_value(
    crypto: Option<&Keyring>,
    composite: &[u8],
    key: &[u8],
    value: &[u8],
) -> Result<Vec<u8>, NookError> {
    crypto.map_or_else(|| Ok(value.to_vec()), |k| k.seal_doc(composite, key, value))
}

/// Opens a stored value read under `composite` for the document `key`.
/// On an encrypted database the value must authenticate for exactly this
/// stored key and carry this id.
fn open_value(
    crypto: Option<&Keyring>,
    composite: &[u8],
    key: &[u8],
    stored: Vec<u8>,
) -> Result<Vec<u8>, NookError> {
    let Some(k) = crypto else {
        return Ok(stored);
    };
    let (id, value) = k.open_doc(composite, &stored)?;
    if id != key {
        return Err(NookError::Corruption {
            msg:
                "a stored document failed authentication: the database file was modified or damaged"
                    .to_string(),
        });
    }
    Ok(value)
}

/// Turns the raw `(stored key, stored value)` pairs of one collection into
/// `(id, value)` pairs in id order.
fn open_collection(
    crypto: Option<&Keyring>,
    collection: &str,
    raw: Vec<Entry>,
) -> Result<Vec<Entry>, NookError> {
    let missing_prefix = || NookError::Corruption {
        msg: format!("composite key missing expected prefix for collection {collection:?}"),
    };
    match crypto {
        None => raw
            .into_iter()
            .map(|(composite, v)| {
                let user_key = strip_collection_prefix(&composite, collection)
                    .ok_or_else(missing_prefix)?
                    .to_vec();
                Ok((user_key, v))
            })
            .collect(),
        Some(k) => {
            let mut out = raw
                .into_iter()
                .map(|(composite, v)| {
                    strip_collection_prefix(&composite, collection).ok_or_else(missing_prefix)?;
                    k.open_doc(&composite, &v)
                })
                .collect::<Result<Vec<_>, _>>()?;
            // Stored keys are tokens; return documents in id order, as an
            // unencrypted database does.
            out.sort_by(|a, b| a.0.cmp(&b.0));
            Ok(out)
        }
    }
}

/// Handle exposed to read transaction callbacks. MVCC snapshot.
///
/// No lifetime parameter: `redb::ReadOnlyTable` is `Arc<TransactionGuard>`-backed
/// and fully owns its data. The read-side table does not borrow the `ReadTransaction`.
pub struct ReadTx {
    /// `None` when the "entries" table has never been written to (fresh db).
    table: Option<redb::ReadOnlyTable<&'static [u8], &'static [u8]>>,
    /// `None` when the index table has never been written to (no index
    /// maintenance has occurred yet). Opened from the same MVCC snapshot
    /// as `table`; like `table`, the `Arc`-backed `ReadOnlyTable` fully
    /// owns its data and does not borrow the `ReadTransaction`.
    index_table: Option<redb::ReadOnlyTable<&'static [u8], &'static [u8]>>,
    /// `None` when the full-text search table has never been written to.
    /// Same snapshot and ownership as `index_table`.
    search_table: Option<redb::ReadOnlyTable<&'static [u8], &'static [u8]>>,
    /// `None` when the attachment table has never been written to. Same
    /// snapshot and ownership as `index_table`.
    attach_table: Option<redb::ReadOnlyTable<&'static [u8], &'static [u8]>>,
    /// The database's keys; `None` for an unencrypted database.
    crypto: Option<Arc<Keyring>>,
}

impl ReadTx {
    pub(crate) fn new(
        txn: &redb::ReadTransaction,
        crypto: Option<Arc<Keyring>>,
    ) -> Result<Self, NookError> {
        let table = match txn.open_table(ENTRIES) {
            Ok(table) => Some(table),
            Err(redb::TableError::TableDoesNotExist(_)) => None,
            Err(e) => return Err(map_redb_table_error(e)),
        };
        let index_table = match txn.open_table(crate::index::engine::INDEX_ENTRIES) {
            Ok(t) => Some(t),
            Err(redb::TableError::TableDoesNotExist(_)) => None,
            Err(e) => return Err(map_redb_table_error(e)),
        };
        let search_table = match txn.open_table(crate::search::SEARCH_ENTRIES) {
            Ok(t) => Some(t),
            Err(redb::TableError::TableDoesNotExist(_)) => None,
            Err(e) => return Err(map_redb_table_error(e)),
        };
        let attach_table = match txn.open_table(crate::attachments::ATTACHMENTS) {
            Ok(t) => Some(t),
            Err(redb::TableError::TableDoesNotExist(_)) => None,
            Err(e) => return Err(map_redb_table_error(e)),
        };
        Ok(Self {
            table,
            index_table,
            search_table,
            attach_table,
            crypto,
        })
    }

    /// The database's keys, or `None` for an unencrypted database.
    pub(crate) fn crypto(&self) -> Option<&Keyring> {
        self.crypto.as_deref()
    }

    /// Returns the value stored under `(collection, key)`, or `None`.
    ///
    /// # Errors
    ///
    /// Returns `NookError::InvalidArg` if `collection` is empty or contains
    /// a null byte. Returns `NookError::Storage` or `NookError::Corruption`
    /// on underlying storage failure.
    pub fn get(&self, collection: &str, key: &[u8]) -> Result<Option<Vec<u8>>, NookError> {
        let Some(ref table) = self.table else {
            // Validate the collection name BEFORE the empty-table early return, so a bad collection still yields InvalidArg (not Ok(None)/Ok(empty)) even on a fresh, never-written db.
            encode_key(collection, key)?;
            return Ok(None);
        };
        let composite = stored_key(self.crypto(), collection, key)?;
        let guard = table
            .get(composite.as_slice())
            .map_err(map_redb_storage_error)?;
        guard
            .map(|v| open_value(self.crypto(), &composite, key, v.value().to_vec()))
            .transpose()
    }

    /// Returns all `(key, value)` pairs in the named collection,
    /// in lexicographic key order. May be empty.
    ///
    /// # Errors
    ///
    /// Returns `NookError::InvalidArg` if `collection` is empty or contains
    /// a null byte. Returns `NookError::Storage` or `NookError::Corruption`
    /// on underlying storage failure.
    pub fn list_collection(&self, collection: &str) -> Result<Vec<Entry>, NookError> {
        let Some(ref table) = self.table else {
            // Validate the collection name BEFORE the empty-table early return, so a bad collection still yields InvalidArg (not Ok(None)/Ok(empty)) even on a fresh, never-written db.
            collection_prefix_lower(collection)?;
            return Ok(vec![]);
        };
        let lower = collection_prefix_lower(collection)?;
        let upper = collection_prefix_upper(collection)?;
        let raw = collect_visit(|f| visit_table(table, &lower, &upper, false, f))?;
        open_collection(self.crypto(), collection, raw)
    }

    /// Reads at most `limit` entries in key order, strictly after `after`.
    /// Encrypted collections must first recover the original key order.
    ///
    /// # Errors
    ///
    /// As [`Self::list_collection`].
    pub fn list_collection_page(
        &self,
        collection: &str,
        after: Option<&[u8]>,
        limit: usize,
    ) -> Result<Vec<Entry>, NookError> {
        let lower = collection_start(collection, after)?;
        if limit == 0 {
            return Ok(Vec::new());
        }
        if self.crypto().is_some() {
            return Ok(self
                .list_collection(collection)?
                .into_iter()
                .filter(|(key, _)| after.is_none_or(|cursor| key.as_slice() > cursor))
                .take(limit)
                .collect());
        }
        let upper = collection_prefix_upper(collection)?;
        let mut entries = Vec::new();
        visit_documents(
            None,
            collection,
            |f| self.raw_visit(TableSel::Entries, &lower, &upper, f),
            &mut |id, value| {
                entries.push((id.to_vec(), value.to_vec()));
                Ok(entries.len() < limit)
            },
        )?;
        Ok(entries)
    }

    /// Lists nonempty user collections without copying document values.
    ///
    /// # Errors
    ///
    /// Returns a storage error if a range seek fails.
    pub fn list_collection_names(&self) -> Result<Vec<String>, NookError> {
        let Some(table) = &self.table else {
            return Ok(Vec::new());
        };
        let mut lower = Vec::new();
        let mut names = Vec::new();
        loop {
            let mut range = table
                .range::<&[u8]>(lower.as_slice()..)
                .map_err(map_redb_storage_error)?;
            let Some(entry) = range.next() else { break };
            let (key, _) = entry.map_err(map_redb_storage_error)?;
            if let Some(name) = collection_of_composite(key.value()) {
                if !crate::migrate::is_reserved_collection(name) {
                    names.push(name.to_owned());
                }
                lower = collection_prefix_upper(name)?;
            } else {
                // Skip malformed keys just as the old full scan did.
                lower = key.value().to_vec();
                lower.push(0);
            }
        }
        Ok(names)
    }

    /// Calls `f` with every document of `collection` as `(id, stored
    /// value)`, in id order, like [`Self::list_collection`] but without
    /// collecting them first on an unencrypted database. `f` returns
    /// `Ok(false)` to stop.
    ///
    /// # Errors
    ///
    /// As [`Self::list_collection`], and any error of `f`.
    pub(crate) fn visit_collection(
        &self,
        collection: &str,
        after: Option<&str>,
        f: Visit<'_>,
    ) -> Result<(), NookError> {
        let lower = collection_start(collection, after.map(str::as_bytes))?;
        let upper = collection_prefix_upper(collection)?;
        visit_documents(
            self.crypto(),
            collection,
            |g| self.raw_visit(TableSel::Entries, &lower, &upper, g),
            f,
        )
    }

    /// Skip keys before opening values. redb has no seek by rank, but
    /// its table length lets a deep offset start from the nearer end.
    pub(crate) fn visit_collection_page(
        &self,
        collection: &str,
        mut skip: usize,
        f: Visit<'_>,
    ) -> Result<(), NookError> {
        use redb::ReadableTableMetadata;

        if skip == 0 || self.crypto().is_some() {
            return self.visit_collection(collection, None, &mut |id, value| {
                if skip == 0 {
                    return f(id, value);
                }
                skip -= 1;
                Ok(true)
            });
        }
        let mut lo = collection_prefix_lower(collection)?;
        let hi = collection_prefix_upper(collection)?;
        let Some(table) = &self.table else {
            return Ok(());
        };
        let total = table.len().map_err(map_redb_storage_error)?;
        let mut tail = total.saturating_sub(skip as u64);
        if tail == 0 {
            return Ok(());
        }
        if tail < skip as u64 {
            // Offset is relative to this collection. Subtract earlier
            // collections from the suffix length; later ones stay in it.
            for entry in table
                .range::<&[u8]>(..lo.as_slice())
                .map_err(map_redb_storage_error)?
            {
                entry.map_err(map_redb_storage_error)?;
                tail -= 1;
                if tail == 0 {
                    return Ok(());
                }
            }
            let mut end = table.iter().map_err(map_redb_storage_error)?.rev();
            for _ in 1..tail {
                end.next().transpose().map_err(map_redb_storage_error)?;
            }
            let Some((key, _)) = end.next().transpose().map_err(map_redb_storage_error)? else {
                return Ok(());
            };
            lo = key.value().to_vec();
            if lo >= hi {
                return Ok(());
            }
            skip = 0;
        }
        let mut range = table
            .range::<&[u8]>(lo.as_slice()..hi.as_slice())
            .map_err(map_redb_storage_error)?;
        for _ in 0..skip {
            if range
                .next()
                .transpose()
                .map_err(map_redb_storage_error)?
                .is_none()
            {
                return Ok(());
            }
        }
        for entry in range {
            let (key, value) = entry.map_err(map_redb_storage_error)?;
            let id = strip_collection_prefix(key.value(), collection).ok_or_else(|| {
                NookError::Corruption {
                    msg: format!("missing collection prefix for {collection:?}"),
                }
            })?;
            if !f(id, value.value())? {
                break;
            }
        }
        Ok(())
    }

    /// Calls `f` with every raw secondary-index `(key, value)` pair in
    /// `[lo, hi)`, in key order, without copying them. The value is the
    /// document id, sealed on an encrypted database.
    pub(crate) fn index_visit(
        &self,
        lo: &[u8],
        hi: &[u8],
        reverse: bool,
        f: Visit<'_>,
    ) -> Result<(), NookError> {
        self.index_table
            .as_ref()
            .map_or(Ok(()), |t| visit_table(t, lo, hi, reverse, f))
    }

    /// Returns every `(composite_key, value)` pair across the entire
    /// `entries` table, in key order. Used by `crate::backup::write_backup`
    /// to stream a full DB snapshot. The composite key encoding is opaque
    /// here — the backup format does not decompose it (restore writes the
    /// same composite keys back).
    ///
    /// # Errors
    ///
    /// Returns `NookError::Storage` or `NookError::Corruption` on
    /// underlying storage failure.
    pub fn list_entries_raw(&self) -> Result<Vec<Entry>, NookError> {
        let Some(ref table) = self.table else {
            return Ok(vec![]);
        };
        let iter = table.iter().map_err(map_redb_storage_error)?;
        let mut out = Vec::new();
        for entry in iter {
            let (k, v) = entry.map_err(map_redb_storage_error)?;
            out.push((k.value().to_vec(), v.value().to_vec()));
        }
        Ok(out)
    }

    /// Returns every value stored under index keys in the half-open
    /// range `[lo, hi)` of the secondary-index table, in key order.
    ///
    /// Returns an empty vector when the index table has never been
    /// written (no index maintenance has occurred yet). Used by the
    /// index engine for equality lookups; collection/key routing is
    /// encoded into `lo`/`hi` by `crate::index::engine`.
    ///
    /// # Errors
    ///
    /// Returns `NookError::Storage` or `NookError::Corruption` on
    /// underlying storage failure.
    pub fn index_range_values(&self, lo: &[u8], hi: &[u8]) -> Result<Vec<Vec<u8>>, NookError> {
        Ok(self
            .raw_range(TableSel::Index, lo, hi)?
            .into_iter()
            .map(|(_, v)| v)
            .collect())
    }

    /// Returns the value stored under the raw secondary-index key `k`, or
    /// `None`. Used for the index bookkeeping records (see
    /// `crate::index::sync`).
    pub(crate) fn index_get(&self, k: &[u8]) -> Result<Option<Vec<u8>>, NookError> {
        self.raw_get(TableSel::Index, k)
    }

    /// Number of secondary-index entries in `[lo, hi)`, without copying
    /// them. An empty or inverted range counts zero.
    pub(crate) fn index_range_count(&self, lo: &[u8], hi: &[u8]) -> Result<usize, NookError> {
        self.raw_count(TableSel::Index, lo, hi)
    }

    /// Like [`Self::index_range_values`], but returns `(key, value)` pairs.
    pub(crate) fn index_range_entries(
        &self,
        lo: &[u8],
        hi: &[u8],
    ) -> Result<Vec<Entry>, NookError> {
        self.raw_range(TableSel::Index, lo, hi)
    }
}

/// A visitor over `(key, value)` pairs, borrowed from storage for the
/// duration of the call. Returns `Ok(false)` to stop the walk early.
pub(crate) type Visit<'f> = &'f mut dyn FnMut(&[u8], &[u8]) -> Result<bool, NookError>;

/// Drive the snapshot and the overlay in the same direction.
fn walk<I: DoubleEndedIterator>(mut iter: I, reverse: bool) -> impl Iterator<Item = I::Item> {
    std::iter::from_fn(move || {
        if reverse {
            iter.next_back()
        } else {
            iter.next()
        }
    })
}

/// Calls `f` with every `(key, value)` pair of the redb table `t` in
/// `[lo, hi)`, in key order, without copying them, until `f` returns
/// `Ok(false)`.
fn visit_table<T: ReadableTable<&'static [u8], &'static [u8]>>(
    t: &T,
    lo: &[u8],
    hi: &[u8],
    reverse: bool,
    f: Visit<'_>,
) -> Result<(), NookError> {
    if lo >= hi {
        return Ok(());
    }
    let range = t.range::<&[u8]>(lo..hi).map_err(map_redb_storage_error)?;
    for r in walk(range, reverse) {
        let (k, v) = r.map_err(map_redb_storage_error)?;
        if !f(k.value(), v.value())? {
            break;
        }
    }
    Ok(())
}

/// Collects what a visit over `[lo, hi)` yields into owned pairs.
fn collect_visit(
    visit: impl FnOnce(Visit<'_>) -> Result<(), NookError>,
) -> Result<Vec<Entry>, NookError> {
    let mut out = Vec::new();
    visit(&mut |k, v| {
        out.push((k.to_vec(), v.to_vec()));
        Ok(true)
    })?;
    Ok(out)
}

fn collection_start(collection: &str, after: Option<&[u8]>) -> Result<Vec<u8>, NookError> {
    let mut lower = collection_prefix_lower(collection)?;
    if let Some(cursor) = after {
        // Appending zero gives the smallest byte string greater than cursor.
        lower.extend_from_slice(cursor);
        lower.push(0);
    }
    Ok(lower)
}

/// Visits the documents of `collection` as `(id, stored value)` pairs in id
/// order, given `raw`, a visit over the collection's stored key range.
///
/// Unencrypted, the stored keys are the ids and the walk streams straight
/// from storage. Encrypted, the stored keys are tokens: every document is
/// opened and the pairs are sorted by id first, as [`open_collection`]
/// does for a list.
fn visit_documents(
    crypto: Option<&Keyring>,
    collection: &str,
    raw: impl FnOnce(Visit<'_>) -> Result<(), NookError>,
    f: Visit<'_>,
) -> Result<(), NookError> {
    if crypto.is_none() {
        return raw(&mut |composite, v| {
            let id = strip_collection_prefix(composite, collection).ok_or_else(|| {
                NookError::Corruption {
                    msg: format!(
                        "composite key missing expected prefix for collection {collection:?}"
                    ),
                }
            })?;
            f(id, v)
        });
    }
    for (id, v) in open_collection(crypto, collection, collect_visit(raw)?)? {
        if !f(&id, &v)? {
            break;
        }
    }
    Ok(())
}

/// Which of the two tables a raw key belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TableSel {
    /// The document table ([`ENTRIES`]).
    Entries,
    /// The secondary-index table.
    Index,
    /// The full-text search table (see [`crate::search`]).
    Search,
    /// The attachment content table (see [`crate::attachments`]).
    Attach,
}

impl ReadTx {
    const fn table_for(
        &self,
        sel: TableSel,
    ) -> Option<&redb::ReadOnlyTable<&'static [u8], &'static [u8]>> {
        match sel {
            TableSel::Entries => self.table.as_ref(),
            TableSel::Index => self.index_table.as_ref(),
            TableSel::Search => self.search_table.as_ref(),
            TableSel::Attach => self.attach_table.as_ref(),
        }
    }

    /// The value under the raw attachment-table key `k`, or `None`.
    pub(crate) fn attach_get(&self, k: &[u8]) -> Result<Option<Vec<u8>>, NookError> {
        self.raw_get(TableSel::Attach, k)
    }

    /// Every raw attachment-table `(key, value)` pair in `[lo, hi)`.
    pub(crate) fn attach_range(&self, lo: &[u8], hi: &[u8]) -> Result<Vec<Entry>, NookError> {
        self.raw_range(TableSel::Attach, lo, hi)
    }

    /// Every raw attachment-table `(key, value)` pair, in key order. Used by
    /// `crate::backup::write_backup`.
    pub(crate) fn attach_all(&self) -> Result<Vec<Entry>, NookError> {
        let Some(t) = self.attach_table.as_ref() else {
            return Ok(vec![]);
        };
        let mut out = Vec::new();
        for r in t.iter().map_err(map_redb_storage_error)? {
            let (k, v) = r.map_err(map_redb_storage_error)?;
            out.push((k.value().to_vec(), v.value().to_vec()));
        }
        Ok(out)
    }

    /// The value under the raw search-table key `k`, or `None`.
    pub(crate) fn search_get(&self, k: &[u8]) -> Result<Option<Vec<u8>>, NookError> {
        self.raw_get(TableSel::Search, k)
    }

    /// Every raw search-table `(key, value)` pair in `[lo, hi)`.
    pub(crate) fn search_range(&self, lo: &[u8], hi: &[u8]) -> Result<Vec<Entry>, NookError> {
        self.raw_range(TableSel::Search, lo, hi)
    }

    /// The value under the raw key `k` of table `sel`, or `None`.
    fn raw_get(&self, sel: TableSel, k: &[u8]) -> Result<Option<Vec<u8>>, NookError> {
        let Some(t) = self.table_for(sel) else {
            return Ok(None);
        };
        let guard = t.get(k).map_err(map_redb_storage_error)?;
        Ok(guard.map(|v| v.value().to_vec()))
    }

    /// Every raw `(key, value)` pair of table `sel` in `[lo, hi)`.
    fn raw_range(&self, sel: TableSel, lo: &[u8], hi: &[u8]) -> Result<Vec<Entry>, NookError> {
        collect_visit(|f| self.raw_visit(sel, lo, hi, f))
    }

    /// Calls `f` with every raw `(key, value)` pair of table `sel` in
    /// `[lo, hi)`, in key order, until it returns `Ok(false)`.
    fn raw_visit(
        &self,
        sel: TableSel,
        lo: &[u8],
        hi: &[u8],
        f: Visit<'_>,
    ) -> Result<(), NookError> {
        self.table_for(sel)
            .map_or(Ok(()), |t| visit_table(t, lo, hi, false, f))
    }

    /// Calls `f` with every raw search-table `(key, value)` pair in
    /// `[lo, hi)`, in key order, until it returns `Ok(false)`.
    pub(crate) fn search_visit(&self, lo: &[u8], hi: &[u8], f: Visit<'_>) -> Result<(), NookError> {
        self.raw_visit(TableSel::Search, lo, hi, f)
    }

    /// Number of keys of table `sel` in `[lo, hi)`, without copying them.
    fn raw_count(&self, sel: TableSel, lo: &[u8], hi: &[u8]) -> Result<usize, NookError> {
        let Some(t) = self.table_for(sel) else {
            return Ok(0);
        };
        if lo >= hi {
            return Ok(0);
        }
        let mut n = 0;
        for r in t.range::<&[u8]>(lo..hi).map_err(map_redb_storage_error)? {
            r.map_err(map_redb_storage_error)?;
            n += 1;
        }
        Ok(n)
    }

    /// Number of documents stored in `collection`, without copying them.
    ///
    /// # Errors
    ///
    /// As [`Self::list_collection`].
    pub fn count_collection(&self, collection: &str) -> Result<usize, NookError> {
        let lower = collection_prefix_lower(collection)?;
        let upper = collection_prefix_upper(collection)?;
        self.raw_count(TableSel::Entries, &lower, &upper)
    }
}

/// Writes buffered in memory on top of a committed snapshot: the storage
/// behind a [`WriteTx`] that runs inside an [`Overlay`].
pub(crate) struct OverlayData {
    /// The committed state the buffered writes apply to.
    base: ReadTx,
    /// Buffered document-table writes: `Some(value)` for a put, `None` for
    /// a removal.
    entries: BTreeMap<Vec<u8>, Option<Vec<u8>>>,
    /// Buffered index-table writes, same encoding as `entries`.
    index: BTreeMap<Vec<u8>, Option<Vec<u8>>>,
    /// Buffered search-table writes, same encoding as `entries`.
    search: BTreeMap<Vec<u8>, Option<Vec<u8>>>,
    /// Buffered attachment-table writes, same encoding as `entries`.
    attach: BTreeMap<Vec<u8>, Option<Vec<u8>>>,
    /// What each write of the current [`Overlay::apply`] call replaced in
    /// the buffer, in write order, so a failing call can be undone.
    undo: Vec<Undo>,
}

/// One buffered write of the current [`Overlay::apply`] call: the key and
/// what the buffer held for it before.
struct Undo {
    sel: TableSel,
    key: Vec<u8>,
    prev: Prev,
}

/// What the buffer held for a key before a write.
enum Prev {
    Unbuffered,
    Buffered(Option<Vec<u8>>),
}

impl OverlayData {
    const fn map(&self, sel: TableSel) -> &BTreeMap<Vec<u8>, Option<Vec<u8>>> {
        match sel {
            TableSel::Entries => &self.entries,
            TableSel::Index => &self.index,
            TableSel::Search => &self.search,
            TableSel::Attach => &self.attach,
        }
    }

    const fn map_mut(&mut self, sel: TableSel) -> &mut BTreeMap<Vec<u8>, Option<Vec<u8>>> {
        match sel {
            TableSel::Entries => &mut self.entries,
            TableSel::Index => &mut self.index,
            TableSel::Search => &mut self.search,
            TableSel::Attach => &mut self.attach,
        }
    }

    fn get(&self, sel: TableSel, k: &[u8]) -> Result<Option<Vec<u8>>, NookError> {
        self.map(sel).get(k).map_or_else(
            || self.base.raw_get(sel, k),
            |buffered| Ok(buffered.clone()),
        )
    }

    /// Buffers `value` (`None` removes) under `k`, remembering what it
    /// replaced for [`Self::rollback`].
    fn set(&mut self, sel: TableSel, k: &[u8], value: Option<Vec<u8>>) {
        let prev = self.map_mut(sel).insert(k.to_vec(), value);
        self.undo.push(Undo {
            sel,
            key: k.to_vec(),
            prev: prev.map_or(Prev::Unbuffered, Prev::Buffered),
        });
    }

    fn buffered_range(
        &self,
        sel: TableSel,
        lo: &[u8],
        hi: &[u8],
    ) -> std::collections::btree_map::Range<'_, Vec<u8>, Option<Vec<u8>>> {
        self.map(sel)
            .range::<[u8], _>((Bound::Included(lo), Bound::Excluded(hi)))
    }

    /// Calls `f` with the snapshot's entries in `[lo, hi)` with the
    /// buffered writes applied, in key order, until it returns `Ok(false)`.
    /// The snapshot is streamed and merged with the buffer as it goes.
    fn visit(
        &self,
        sel: TableSel,
        lo: &[u8],
        hi: &[u8],
        reverse: bool,
        f: Visit<'_>,
    ) -> Result<(), NookError> {
        if lo >= hi {
            return Ok(());
        }
        let mut buffered = walk(self.buffered_range(sel, lo, hi), reverse).peekable();
        let mut stopped = false;
        let mut merge = |bk: &[u8], bv: &[u8]| -> Result<bool, NookError> {
            // Buffered keys before this snapshot key come first.
            while let Some((k, v)) = buffered.next_if(|(k, _)| {
                if reverse {
                    k.as_slice() > bk
                } else {
                    k.as_slice() < bk
                }
            }) {
                if let Some(v) = v {
                    if !f(k, v)? {
                        stopped = true;
                        return Ok(false);
                    }
                }
            }
            // A buffered write shadows the snapshot's value for its key.
            let go = match buffered.next_if(|(k, _)| k.as_slice() == bk) {
                Some((k, Some(v))) => f(k, v)?,
                Some((_, None)) => true,
                None => f(bk, bv)?,
            };
            stopped = !go;
            Ok(go)
        };
        if let Some(t) = self.base.table_for(sel) {
            visit_table(t, lo, hi, reverse, &mut merge)?;
        }
        if stopped {
            return Ok(());
        }
        for (k, v) in buffered {
            if let Some(v) = v {
                if !f(k, v)? {
                    break;
                }
            }
        }
        Ok(())
    }

    /// Number of keys in `[lo, hi)` once the buffered writes are applied.
    fn count(&self, sel: TableSel, lo: &[u8], hi: &[u8]) -> Result<usize, NookError> {
        if lo >= hi {
            return Ok(0);
        }
        let mut n = self.base.raw_count(sel, lo, hi)?;
        for (k, v) in self.buffered_range(sel, lo, hi) {
            match (self.base.raw_get(sel, k)?.is_some(), v.is_some()) {
                (false, true) => n += 1,
                (true, false) => n -= 1,
                _ => {}
            }
        }
        Ok(n)
    }

    /// Restores the buffer to its state before the current
    /// [`Overlay::apply`] call.
    fn rollback(&mut self) {
        while let Some(Undo { sel, key, prev }) = self.undo.pop() {
            match prev {
                Prev::Buffered(prev) => {
                    self.map_mut(sel).insert(key, prev);
                }
                Prev::Unbuffered => {
                    self.map_mut(sel).remove(&key);
                }
            }
        }
    }
}

/// The writes of a long-running transaction, kept in memory on top of a
/// committed snapshot until they are committed.
///
/// Created by [`crate::Database::begin_overlay`]. [`Self::apply`] runs a
/// closure against a [`WriteTx`] whose reads see the snapshot plus every
/// write applied so far, at the cost of that closure alone (nothing is
/// replayed). [`crate::Database::commit_overlay`] writes the buffered
/// changes in one durable write transaction.
///
/// An overlay does not hold the database's writer slot, so other writers
/// keep committing while it is open. A commit made after the snapshot was
/// taken makes the overlay stale ([`crate::Database::overlay_is_current`]);
/// the caller then rebuilds it, or replays its operations at commit time.
pub struct Overlay {
    data: OverlayData,
    touched: Vec<DocChange>,
    /// The database's commit sequence number when the snapshot was taken.
    seq: u64,
}

impl Overlay {
    pub(crate) const fn new(base: ReadTx, seq: u64) -> Self {
        Self {
            data: OverlayData {
                base,
                entries: BTreeMap::new(),
                index: BTreeMap::new(),
                search: BTreeMap::new(),
                attach: BTreeMap::new(),
                undo: Vec::new(),
            },
            touched: Vec::new(),
            seq,
        }
    }

    pub(crate) const fn seq(&self) -> u64 {
        self.seq
    }

    /// Runs `f` against the overlay. Its writes are kept when it returns
    /// `Ok`; when it returns `Err` every write it made is undone, so a
    /// failed call leaves the overlay as it was.
    ///
    /// # Errors
    ///
    /// Propagates the error returned by `f`.
    pub fn apply<R>(
        &mut self,
        f: impl FnOnce(&mut WriteTx<'_>) -> Result<R, NookError>,
    ) -> Result<R, NookError> {
        self.data.undo.clear();
        let mark = self.touched.len();
        let crypto = self.data.base.crypto.clone();
        let mut tx = WriteTx {
            store: Store::Overlay(&mut self.data),
            touched: std::mem::take(&mut self.touched),
            rewrote: false,
            crypto,
        };
        let result = f(&mut tx);
        let mut touched = tx.take_touched();
        drop(tx);
        if result.is_err() {
            touched.truncate(mark);
            self.data.rollback();
        }
        self.data.undo.clear();
        self.touched = touched;
        result
    }

    /// Splits the overlay into its buffered writes and change records.
    pub(crate) fn into_parts(self) -> (OverlayData, Vec<DocChange>) {
        (self.data, self.touched)
    }
}

/// The storage a [`WriteTx`] reads and writes.
// A `WriteTx` lives on the stack for one transaction; boxing the redb
// tables would only add an allocation per transaction.
#[allow(clippy::large_enum_variant)]
enum Store<'tx> {
    /// A redb write transaction.
    Redb {
        table: Table<'tx, &'static [u8], &'static [u8]>,
        /// Secondary-index table, opened from the SAME write transaction
        /// as `table` so index maintenance and document writes commit (or
        /// roll back) atomically together.
        index_table: Table<'tx, &'static [u8], &'static [u8]>,
        /// Full-text search table, from the same write transaction.
        search_table: Table<'tx, &'static [u8], &'static [u8]>,
        /// Attachment content table, from the same write transaction.
        attach_table: Table<'tx, &'static [u8], &'static [u8]>,
    },
    /// Writes buffered in memory over a snapshot (see [`Overlay`]).
    Overlay(&'tx mut OverlayData),
}

/// Handle exposed to write transaction callbacks. Serializable.
pub struct WriteTx<'tx> {
    store: Store<'tx>,
    /// Accumulates document-level changes made within this transaction.
    /// Drained by `take_touched` after a successful commit; rollback drops
    /// `WriteTx` without ever calling `take_touched`, so the vec is simply
    /// discarded.
    touched: Vec<DocChange>,
    /// Set once documents were written or removed wholesale, bypassing the
    /// per-document change records (a restore).
    rewrote: bool,
    /// The keys documents are read and written with; `None` for an
    /// unencrypted database.
    crypto: Option<Arc<Keyring>>,
}

/// The error for an operation a buffered transaction cannot perform.
fn not_in_overlay(what: &str) -> NookError {
    NookError::Transaction {
        msg: format!("{what} is not available inside a buffered transaction"),
    }
}

impl<'tx> WriteTx<'tx> {
    pub(crate) fn new(
        txn: &'tx redb::WriteTransaction,
        crypto: Option<Arc<Keyring>>,
    ) -> Result<Self, NookError> {
        let table = txn.open_table(ENTRIES).map_err(map_redb_table_error)?;
        let index_table = txn
            .open_table(crate::index::engine::INDEX_ENTRIES)
            .map_err(map_redb_table_error)?;
        let search_table = txn
            .open_table(crate::search::SEARCH_ENTRIES)
            .map_err(map_redb_table_error)?;
        let attach_table = txn
            .open_table(crate::attachments::ATTACHMENTS)
            .map_err(map_redb_table_error)?;
        Ok(Self {
            store: Store::Redb {
                table,
                index_table,
                search_table,
                attach_table,
            },
            touched: Vec::new(),
            rewrote: false,
            crypto,
        })
    }

    /// The keys documents are read and written with, or `None` for an
    /// unencrypted database.
    pub(crate) fn crypto(&self) -> Option<&Keyring> {
        self.crypto.as_deref()
    }

    /// A shared handle on the keys (see [`Self::crypto`]).
    pub(crate) fn crypto_arc(&self) -> Option<Arc<Keyring>> {
        self.crypto.clone()
    }

    /// Switches the keys later reads and writes use. Only a rekey does
    /// this, after reading every document with the old keys.
    pub(crate) fn set_crypto(&mut self, crypto: Option<Arc<Keyring>>) {
        self.crypto = crypto;
    }

    /// Every raw `(stored key, stored value)` pair of the document table.
    ///
    /// # Errors
    ///
    /// Storage errors, or `NookError::Transaction` inside a buffered
    /// transaction.
    pub(crate) fn entries_raw(&self) -> Result<Vec<Entry>, NookError> {
        let Store::Redb { table, .. } = &self.store else {
            return Err(not_in_overlay("reading every document"));
        };
        let mut out = Vec::new();
        for r in table.iter().map_err(map_redb_storage_error)? {
            let (k, v) = r.map_err(map_redb_storage_error)?;
            out.push((k.value().to_vec(), v.value().to_vec()));
        }
        Ok(out)
    }

    /// Stores document `key` of `collection` like [`Self::put`], but as part
    /// of a wholesale rewrite (restore, rekey): no change record is kept,
    /// the caller records a reset instead.
    pub(crate) fn put_rewritten(
        &mut self,
        collection: &str,
        key: &[u8],
        value: &[u8],
    ) -> Result<(), NookError> {
        self.rewrote = true;
        let composite = stored_key(self.crypto(), collection, key)?;
        let stored = stored_value(self.crypto(), &composite, key, value)?;
        self.raw_insert(TableSel::Entries, &composite, &stored)
    }

    /// The redb table behind `sel`.
    const fn redb_table<'s>(
        store: &'s mut Store<'tx>,
        sel: TableSel,
    ) -> Option<&'s mut Table<'tx, &'static [u8], &'static [u8]>> {
        match store {
            Store::Redb {
                table,
                index_table,
                search_table,
                attach_table,
            } => Some(match sel {
                TableSel::Entries => table,
                TableSel::Index => index_table,
                TableSel::Search => search_table,
                TableSel::Attach => attach_table,
            }),
            Store::Overlay(_) => None,
        }
    }

    fn raw_get(&self, sel: TableSel, k: &[u8]) -> Result<Option<Vec<u8>>, NookError> {
        match &self.store {
            Store::Redb {
                table,
                index_table,
                search_table,
                attach_table,
            } => {
                let t = match sel {
                    TableSel::Entries => table,
                    TableSel::Index => index_table,
                    TableSel::Search => search_table,
                    TableSel::Attach => attach_table,
                };
                let guard = t.get(k).map_err(map_redb_storage_error)?;
                Ok(guard.map(|v| v.value().to_vec()))
            }
            Store::Overlay(o) => o.get(sel, k),
        }
    }

    fn raw_insert(&mut self, sel: TableSel, k: &[u8], v: &[u8]) -> Result<(), NookError> {
        match Self::redb_table(&mut self.store, sel) {
            Some(t) => {
                t.insert(k, v).map_err(map_redb_storage_error)?;
            }
            None => {
                if let Store::Overlay(o) = &mut self.store {
                    o.set(sel, k, Some(v.to_vec()));
                }
            }
        }
        Ok(())
    }

    /// Removes the raw key `k`; `true` if it was present.
    fn raw_remove(&mut self, sel: TableSel, k: &[u8]) -> Result<bool, NookError> {
        if let Some(t) = Self::redb_table(&mut self.store, sel) {
            let removed = t.remove(k).map_err(map_redb_storage_error)?;
            return Ok(removed.is_some());
        }
        match &mut self.store {
            Store::Redb { .. } => Ok(false),
            Store::Overlay(o) => {
                let existed = o.get(sel, k)?.is_some();
                if existed {
                    o.set(sel, k, None);
                }
                Ok(existed)
            }
        }
    }

    fn raw_range(&self, sel: TableSel, lo: &[u8], hi: &[u8]) -> Result<Vec<Entry>, NookError> {
        collect_visit(|f| self.raw_visit(sel, lo, hi, f))
    }

    /// Calls `f` with every raw `(key, value)` pair of table `sel` in
    /// `[lo, hi)` in the uncommitted state of this transaction, in key
    /// order, until it returns `Ok(false)`.
    fn raw_visit(
        &self,
        sel: TableSel,
        lo: &[u8],
        hi: &[u8],
        f: Visit<'_>,
    ) -> Result<(), NookError> {
        match &self.store {
            Store::Redb {
                table,
                index_table,
                search_table,
                attach_table,
            } => {
                let t = match sel {
                    TableSel::Entries => table,
                    TableSel::Index => index_table,
                    TableSel::Search => search_table,
                    TableSel::Attach => attach_table,
                };
                visit_table(t, lo, hi, false, f)
            }
            Store::Overlay(o) => o.visit(sel, lo, hi, false, f),
        }
    }

    /// Calls `f` with every raw secondary-index `(key, value)` pair in
    /// `[lo, hi)` in the uncommitted state of this transaction (see
    /// [`ReadTx::index_visit`]).
    pub(crate) fn index_visit(
        &self,
        lo: &[u8],
        hi: &[u8],
        reverse: bool,
        f: Visit<'_>,
    ) -> Result<(), NookError> {
        match &self.store {
            Store::Redb { index_table, .. } => visit_table(index_table, lo, hi, reverse, f),
            Store::Overlay(o) => o.visit(TableSel::Index, lo, hi, reverse, f),
        }
    }

    /// Calls `f` with every raw search-table `(key, value)` pair in
    /// `[lo, hi)` in the uncommitted state of this transaction.
    pub(crate) fn search_visit(&self, lo: &[u8], hi: &[u8], f: Visit<'_>) -> Result<(), NookError> {
        self.raw_visit(TableSel::Search, lo, hi, f)
    }

    fn raw_count(&self, sel: TableSel, lo: &[u8], hi: &[u8]) -> Result<usize, NookError> {
        match &self.store {
            Store::Redb {
                table,
                index_table,
                search_table,
                attach_table,
            } => {
                if lo >= hi {
                    return Ok(0);
                }
                let t = match sel {
                    TableSel::Entries => table,
                    TableSel::Index => index_table,
                    TableSel::Search => search_table,
                    TableSel::Attach => attach_table,
                };
                let mut n = 0;
                for r in t.range::<&[u8]>(lo..hi).map_err(map_redb_storage_error)? {
                    r.map_err(map_redb_storage_error)?;
                    n += 1;
                }
                Ok(n)
            }
            Store::Overlay(o) => o.count(sel, lo, hi),
        }
    }

    /// Writes the buffered changes of an overlay into this (redb-backed)
    /// transaction.
    pub(crate) fn apply_overlay(&mut self, data: OverlayData) -> Result<(), NookError> {
        let Store::Redb {
            table,
            index_table,
            search_table,
            attach_table,
        } = &mut self.store
        else {
            return Err(not_in_overlay("committing an overlay"));
        };
        for (t, writes) in [
            (table, data.entries),
            (index_table, data.index),
            (search_table, data.search),
            (attach_table, data.attach),
        ] {
            for (k, v) in writes {
                match v {
                    Some(v) => {
                        t.insert(k.as_slice(), v.as_slice())
                            .map_err(map_redb_storage_error)?;
                    }
                    None => {
                        t.remove(k.as_slice()).map_err(map_redb_storage_error)?;
                    }
                }
            }
        }
        Ok(())
    }

    /// `true` once documents were written or removed wholesale in this
    /// transaction ([`Self::clear_entries`], [`Self::put_raw`]), so a
    /// [`ChangeOp::Reset`] record means the data itself may have changed
    /// (and not only how it is indexed).
    pub(crate) const fn rewrote_entries(&self) -> bool {
        self.rewrote
    }

    /// Replaces the change records of this transaction with `touched`.
    pub(crate) fn set_touched(&mut self, touched: Vec<DocChange>) {
        self.touched = touched;
    }

    /// Drains and returns every document change accumulated so far in this
    /// transaction. A second call on the same transaction returns an empty
    /// `Vec`. Intended to be called by `Database::write` immediately after
    /// a successful commit to build a [`crate::notify::CommitEvent`];
    /// rollback simply drops `WriteTx` without calling this method.
    pub fn take_touched(&mut self) -> Vec<DocChange> {
        std::mem::take(&mut self.touched)
    }

    /// Records that every document of `collection` may have changed in this
    /// transaction, so observers recompute anything derived from it.
    pub(crate) fn record_reset(&mut self, collection: &str) {
        self.touched.push(DocChange {
            collection: collection.to_string(),
            op: ChangeOp::Reset,
            doc_id: Vec::new(),
        });
    }

    /// Records that the document `key` of `collection` was rewritten in
    /// place. A rewrite is stored as a delete followed by an insert of the
    /// same key; when those two records are the most recent ones they are
    /// folded into a single [`ChangeOp::Update`].
    pub(crate) fn record_update(&mut self, collection: &str, key: &[u8]) {
        let is_rewrite = |c: &DocChange, op: ChangeOp| {
            c.op == op && c.collection == collection && c.doc_id == key
        };
        if let [.., del, ins] = self.touched.as_slice() {
            if is_rewrite(del, ChangeOp::Delete) && is_rewrite(ins, ChangeOp::Insert) {
                self.touched.truncate(self.touched.len() - 2);
            }
        }
        self.touched.push(DocChange {
            collection: collection.to_string(),
            op: ChangeOp::Update,
            doc_id: key.to_vec(),
        });
    }

    /// Inserts or overwrites `(collection, key) -> value`.
    ///
    /// # Errors
    ///
    /// Returns `NookError::InvalidArg` if `collection` is empty or contains
    /// a null byte. Returns `NookError::Storage` on underlying storage failure.
    pub fn put(&mut self, collection: &str, key: &[u8], value: &[u8]) -> Result<(), NookError> {
        let composite = stored_key(self.crypto(), collection, key)?;
        let stored = stored_value(self.crypto(), &composite, key, value)?;
        self.raw_insert(TableSel::Entries, &composite, &stored)?;
        self.touched.push(DocChange {
            collection: collection.to_string(),
            op: ChangeOp::Insert,
            doc_id: key.to_vec(),
        });
        Ok(())
    }

    /// Same semantics as `ReadTx::get`, but reads from the current
    /// uncommitted state of this write transaction.
    ///
    /// # Errors
    ///
    /// Returns `NookError::InvalidArg` if `collection` is empty or contains
    /// a null byte. Returns `NookError::Storage` or `NookError::Corruption`
    /// on underlying storage failure.
    pub fn get(&self, collection: &str, key: &[u8]) -> Result<Option<Vec<u8>>, NookError> {
        let composite = stored_key(self.crypto(), collection, key)?;
        self.raw_get(TableSel::Entries, &composite)?
            .map(|v| open_value(self.crypto(), &composite, key, v))
            .transpose()
    }

    /// Removes `(collection, key)`. Returns `true` if the key was
    /// present, `false` otherwise.
    ///
    /// # Errors
    ///
    /// Returns `NookError::InvalidArg` if `collection` is empty or contains
    /// a null byte. Returns `NookError::Storage` on underlying storage failure.
    pub fn delete(&mut self, collection: &str, key: &[u8]) -> Result<bool, NookError> {
        let composite = stored_key(self.crypto(), collection, key)?;
        let existed = self.raw_remove(TableSel::Entries, &composite)?;
        if existed {
            self.touched.push(DocChange {
                collection: collection.to_string(),
                op: ChangeOp::Delete,
                doc_id: key.to_vec(),
            });
        }
        Ok(existed)
    }

    /// Inserts (or overwrites) a raw `key -> value` pair into the
    /// secondary-index table within this write transaction. The
    /// composite index key layout is owned by `crate::index::engine`;
    /// this method is layout-agnostic.
    ///
    /// # Errors
    ///
    /// Returns `NookError::Storage` on underlying storage failure.
    pub(crate) fn index_put(&mut self, k: &[u8], v: &[u8]) -> Result<(), NookError> {
        self.raw_insert(TableSel::Index, k, v)
    }

    /// Removes a raw key from the secondary-index table within this
    /// write transaction. A missing key is not an error.
    ///
    /// # Errors
    ///
    /// Returns `NookError::Storage` on underlying storage failure.
    pub(crate) fn index_delete(&mut self, k: &[u8]) -> Result<(), NookError> {
        self.raw_remove(TableSel::Index, k)?;
        Ok(())
    }

    /// Same semantics as `ReadTx::index_range_values`, but reads from the
    /// current uncommitted state of this write transaction. Lets the
    /// index engine perform a unique-constraint pre-check that observes
    /// the in-flight write (a separate read snapshot would miss prior
    /// inserts made within the same transaction).
    ///
    /// The composite index key layout is owned by `crate::index::engine`;
    /// this method is layout-agnostic.
    ///
    /// # Errors
    ///
    /// Returns `NookError::Storage` or `NookError::Corruption` on
    /// underlying storage failure.
    pub fn index_range_values(&self, lo: &[u8], hi: &[u8]) -> Result<Vec<Vec<u8>>, NookError> {
        Ok(self
            .raw_range(TableSel::Index, lo, hi)?
            .into_iter()
            .map(|(_, v)| v)
            .collect())
    }

    /// Returns true iff the `entries` table has at least one row.
    ///
    /// Used by backup restore to enforce the `allow_overwrite` gate.
    ///
    /// # Errors
    ///
    /// Returns `NookError::Storage` on underlying storage failure, or
    /// `NookError::Transaction` inside a buffered transaction.
    pub(crate) fn has_any_entry(&self) -> Result<bool, NookError> {
        let Store::Redb { table, .. } = &self.store else {
            return Err(not_in_overlay("checking for any entry"));
        };
        let mut iter = table.iter().map_err(map_redb_storage_error)?;
        Ok(iter.next().is_some())
    }

    /// Removes every row from the `entries` table, the index table, the
    /// search table and the attachment table.
    ///
    /// Used by backup restore when `allow_overwrite=true`. Every collection
    /// that held a document is recorded as reset, so observers see the
    /// removal.
    ///
    /// # Errors
    ///
    /// Returns `NookError::Storage` on underlying storage failure, or
    /// `NookError::Transaction` inside a buffered transaction.
    pub(crate) fn clear_entries(&mut self) -> Result<(), NookError> {
        self.clear_documents()?;
        self.clear_attachment_table()
    }

    /// [`Self::clear_entries`] without the attachment table: removes every
    /// document and every index and search row. A rekey uses it and moves
    /// the attachment content to the new keys itself.
    ///
    /// # Errors
    ///
    /// As [`Self::clear_entries`].
    pub(crate) fn clear_documents(&mut self) -> Result<(), NookError> {
        let Store::Redb { table, .. } = &mut self.store else {
            return Err(not_in_overlay("clearing the database"));
        };
        self.rewrote = true;
        let mut cleared: BTreeSet<String> = BTreeSet::new();
        table
            .retain(|k, _| {
                if let Some(c) = collection_of_composite(k) {
                    if !cleared.contains(c) {
                        cleared.insert(c.to_string());
                    }
                }
                false
            })
            .map_err(map_redb_storage_error)?;
        for c in &cleared {
            self.record_reset(c);
        }
        self.clear_index_table()?;
        self.clear_search_table()
    }

    /// Removes every row from the attachment table: content, reference
    /// counts and orphan markers.
    pub(crate) fn clear_attachment_table(&mut self) -> Result<(), NookError> {
        let Store::Redb { attach_table, .. } = &mut self.store else {
            return Err(not_in_overlay("clearing the attachment table"));
        };
        attach_table
            .retain(|_, _| false)
            .map_err(map_redb_storage_error)?;
        Ok(())
    }

    /// The value under the raw attachment-table key `k` in the uncommitted
    /// state of this transaction, or `None`.
    pub(crate) fn attach_get(&self, k: &[u8]) -> Result<Option<Vec<u8>>, NookError> {
        self.raw_get(TableSel::Attach, k)
    }

    /// Inserts or overwrites a raw attachment-table pair.
    pub(crate) fn attach_put(&mut self, k: &[u8], v: &[u8]) -> Result<(), NookError> {
        self.raw_insert(TableSel::Attach, k, v)
    }

    /// Removes a raw attachment-table key; a missing key is not an error.
    pub(crate) fn attach_delete(&mut self, k: &[u8]) -> Result<(), NookError> {
        self.raw_remove(TableSel::Attach, k)?;
        Ok(())
    }

    /// Every raw attachment-table `(key, value)` pair in `[lo, hi)`, in the
    /// uncommitted state of this transaction.
    pub(crate) fn attach_range(&self, lo: &[u8], hi: &[u8]) -> Result<Vec<Entry>, NookError> {
        self.raw_range(TableSel::Attach, lo, hi)
    }

    /// Removes every row from the full-text search table, postings and
    /// bookkeeping alike. The next `crate::index::sync_indexes` rebuilds
    /// every searchable field from the stored documents.
    pub(crate) fn clear_search_table(&mut self) -> Result<(), NookError> {
        let Store::Redb { search_table, .. } = &mut self.store else {
            return Err(not_in_overlay("clearing the search table"));
        };
        search_table
            .retain(|_, _| false)
            .map_err(map_redb_storage_error)?;
        Ok(())
    }

    /// The value under the raw search-table key `k` in the uncommitted
    /// state of this transaction, or `None`.
    pub(crate) fn search_get(&self, k: &[u8]) -> Result<Option<Vec<u8>>, NookError> {
        self.raw_get(TableSel::Search, k)
    }

    /// Inserts or overwrites a raw search-table pair.
    pub(crate) fn search_put(&mut self, k: &[u8], v: &[u8]) -> Result<(), NookError> {
        self.raw_insert(TableSel::Search, k, v)
    }

    /// Removes a raw search-table key; a missing key is not an error.
    pub(crate) fn search_delete(&mut self, k: &[u8]) -> Result<(), NookError> {
        self.raw_remove(TableSel::Search, k)?;
        Ok(())
    }

    /// Every raw search-table `(key, value)` pair in `[lo, hi)`, in the
    /// uncommitted state of this transaction.
    pub(crate) fn search_range(&self, lo: &[u8], hi: &[u8]) -> Result<Vec<Entry>, NookError> {
        self.raw_range(TableSel::Search, lo, hi)
    }

    /// Removes every row from the index table, entries and bookkeeping
    /// records alike. The next `crate::index::sync_indexes` then rebuilds
    /// every declared index from the stored documents.
    pub(crate) fn clear_index_table(&mut self) -> Result<(), NookError> {
        let Store::Redb { index_table, .. } = &mut self.store else {
            return Err(not_in_overlay("clearing the index table"));
        };
        index_table
            .retain(|_, _| false)
            .map_err(map_redb_storage_error)?;
        Ok(())
    }

    /// Returns the value stored under the raw secondary-index key `k` in
    /// the current uncommitted state of this write transaction, or `None`.
    pub(crate) fn index_get(&self, k: &[u8]) -> Result<Option<Vec<u8>>, NookError> {
        self.raw_get(TableSel::Index, k)
    }

    /// Number of secondary-index entries in `[lo, hi)` in the uncommitted
    /// state of this transaction, without copying them. An empty or
    /// inverted range counts zero.
    pub(crate) fn index_range_count(&self, lo: &[u8], hi: &[u8]) -> Result<usize, NookError> {
        self.raw_count(TableSel::Index, lo, hi)
    }

    /// Like [`Self::index_range_values`], but returns `(key, value)` pairs.
    pub(crate) fn index_range_entries(
        &self,
        lo: &[u8],
        hi: &[u8],
    ) -> Result<Vec<Entry>, NookError> {
        self.raw_range(TableSel::Index, lo, hi)
    }

    /// Inserts a raw `(composite_key, value)` pair into the `entries` table.
    ///
    /// Used by backup restore to replay a `.nbkp` snapshot. Does NOT touch
    /// the index table: restore empties it first, and the next
    /// `crate::index::sync_indexes` rebuilds every declared index from the
    /// restored documents.
    ///
    /// # Errors
    ///
    /// Returns `NookError::Storage` on underlying storage failure.
    pub(crate) fn put_raw(&mut self, composite_key: &[u8], value: &[u8]) -> Result<(), NookError> {
        self.rewrote = true;
        self.raw_insert(TableSel::Entries, composite_key, value)
    }

    /// Same semantics as `ReadTx::list_collection`, but reads from the
    /// current uncommitted state of this write transaction.
    ///
    /// # Errors
    ///
    /// Returns `NookError::InvalidArg` if `collection` is empty or contains
    /// a null byte. Returns `NookError::Storage` or `NookError::Corruption`
    /// on underlying storage failure.
    pub fn list_collection(&self, collection: &str) -> Result<Vec<Entry>, NookError> {
        let lower = collection_prefix_lower(collection)?;
        let upper = collection_prefix_upper(collection)?;
        let raw = self.raw_range(TableSel::Entries, &lower, &upper)?;
        open_collection(self.crypto(), collection, raw)
    }

    /// Same semantics as `ReadTx::visit_collection`, but reads from the
    /// current uncommitted state of this write transaction.
    ///
    /// # Errors
    ///
    /// As [`Self::list_collection`], and any error of `f`.
    pub(crate) fn visit_collection(
        &self,
        collection: &str,
        after: Option<&str>,
        f: Visit<'_>,
    ) -> Result<(), NookError> {
        let lower = collection_start(collection, after.map(str::as_bytes))?;
        let upper = collection_prefix_upper(collection)?;
        visit_documents(
            self.crypto(),
            collection,
            |g| self.raw_visit(TableSel::Entries, &lower, &upper, g),
            f,
        )
    }

    /// Same semantics as `ReadTx::count_collection`, but counts the
    /// current uncommitted state of this write transaction.
    ///
    /// # Errors
    ///
    /// As [`Self::list_collection`].
    pub fn count_collection(&self, collection: &str) -> Result<usize, NookError> {
        let lower = collection_prefix_lower(collection)?;
        let upper = collection_prefix_upper(collection)?;
        self.raw_count(TableSel::Entries, &lower, &upper)
    }
}

#[cfg(test)]
mod tests {
    use crate::database::Database;
    use crate::notify::ChangeOp;

    fn fresh_db() -> Database {
        Database::open_in_memory().unwrap()
    }

    #[test]
    fn offset_walk_stays_inside_the_collection_from_either_end() {
        let db = fresh_db();
        db.write(|tx| {
            tx.put("a", b"first", b"")?;
            tx.put("z", b"last", b"")?;
            for i in 0..16u8 {
                tx.put("items", &[i], b"")?;
            }
            Ok(())
        })
        .unwrap();
        db.read(|tx| {
            for skip in (0..=19).chain([usize::MAX]) {
                let mut got = Vec::new();
                tx.visit_collection_page("items", skip, &mut |k, _| {
                    got.push(k[0]);
                    Ok(got.len() < 2)
                })?;
                assert_eq!(got, (0..16u8).skip(skip).take(2).collect::<Vec<_>>());
            }
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn write_tx_records_put_as_insert_and_real_delete_as_delete() {
        let db = fresh_db();
        let touched = db
            .write(|tx| {
                tx.put("users", b"u1", b"Ali")?;
                tx.put("users", b"u2", b"Veli")?;
                let _ = tx.delete("users", b"u2")?; // existed → recorded
                let _ = tx.delete("users", b"ghost")?; // absent → NOT recorded
                Ok(tx.take_touched())
            })
            .unwrap();
        let summary: Vec<(&str, ChangeOp, &[u8])> = touched
            .iter()
            .map(|c| (c.collection.as_str(), c.op, c.doc_id.as_slice()))
            .collect();
        assert_eq!(
            summary,
            vec![
                ("users", ChangeOp::Insert, &b"u1"[..]),
                ("users", ChangeOp::Insert, &b"u2"[..]),
                ("users", ChangeOp::Delete, &b"u2"[..]),
            ]
        );
    }

    #[test]
    // Method paths do not infer the higher-ranked `WriteTx` lifetime here.
    #[allow(clippy::redundant_closure_for_method_calls)]
    fn whole_table_operations_are_refused_inside_an_overlay() {
        let db = fresh_db();
        db.write(|tx| tx.put("c", b"k", b"v")).unwrap();
        let mut o = db.begin_overlay().unwrap();
        for result in [
            o.apply(|tx| tx.has_any_entry().map(|_| ())),
            o.apply(|tx| tx.clear_entries()),
            o.apply(|tx| tx.clear_index_table()),
        ] {
            assert_eq!(
                result.unwrap_err().kind(),
                crate::error::NookErrorKind::Transaction
            );
        }
        assert_eq!(o.apply(|tx| tx.count_collection("c")).unwrap(), 1);
    }

    #[test]
    fn take_touched_drains_so_a_second_call_is_empty() {
        let db = fresh_db();
        let (first, second) = db
            .write(|tx| {
                tx.put("c", b"k", b"v")?;
                let a = tx.take_touched();
                let b = tx.take_touched();
                Ok((a.len(), b.len()))
            })
            .unwrap();
        assert_eq!((first, second), (1, 0));
    }
}
