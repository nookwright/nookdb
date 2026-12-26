//! Typed CRUD/query composing validate + doc codec + index + storage.
use std::borrow::Cow;

use serde_json::Value;

use crate::codec::doc::{encode_document, IdentityCodec, ValueCodec};
use crate::crypto::Keyring;
use crate::database::Database;
use crate::error::NookError;
use crate::filter::{matches, validate_filter};
use crate::index::engine::{
    component_len, delete_doc_entry, open_entry_id, prefix_successor, put_doc_entry,
    tuple_exists_writing, TAG_NULL,
};
use crate::planner::{self, Access, PlanKind};
use crate::query::{QueryOptions, SortDir};
use crate::schema::ir::{CollectionIr, SchemaIr};
use crate::schema::validate::validate_document;
use crate::storage::{Entry, ReadTx, Visit, WriteTx};
use crate::timestamps::Clock;

mod aggregate;
mod attachments;
mod refs;
mod replace;
mod search;
pub use aggregate::{AggregateExplain, AggregateSpec};
pub use attachments::AttachmentInfo;
pub use replace::UpsertOutcome;
pub use search::SearchResult;

/// The storage view a query reads from: a committed snapshot
/// ([`ReadTx`]) or the uncommitted state of a write transaction
/// ([`WriteTx`]). Lets one candidate-selection path serve both.
///
/// Index values and entries come back with document ids, opened from their
/// sealed form on an encrypted database.
trait DocSource {
    /// The keys the source reads with (`None`: unencrypted database). Plans
    /// are made with these, so they match the snapshot.
    fn crypto(&self) -> Option<&Keyring>;
    fn get_doc(&self, collection: &str, key: &[u8]) -> Result<Option<Vec<u8>>, NookError>;
    fn list_docs(&self, collection: &str) -> Result<Vec<Entry>, NookError>;
    fn index_values(&self, lo: &[u8], hi: &[u8]) -> Result<Vec<Vec<u8>>, NookError>;
    fn index_entries(&self, lo: &[u8], hi: &[u8]) -> Result<Vec<Entry>, NookError>;
    fn index_count(&self, lo: &[u8], hi: &[u8]) -> Result<usize, NookError>;
    fn count_docs(&self, collection: &str) -> Result<usize, NookError>;

    /// Skip exactly matching rows before decoding their values.
    fn visit_page(&self, collection: &str, mut skip: usize, f: Visit<'_>) -> Result<(), NookError> {
        self.visit_docs(collection, None, &mut |id, value| {
            if skip == 0 {
                return f(id, value);
            }
            skip -= 1;
            Ok(true)
        })
    }

    /// Calls `f` with every document of `collection` as `(id, stored
    /// bytes)`, in id order, until it returns `Ok(false)`. Like
    /// [`Self::list_docs`] without holding every document at once.
    fn visit_docs(
        &self,
        collection: &str,
        after: Option<&str>,
        f: Visit<'_>,
    ) -> Result<(), NookError> {
        for (id, v) in self.list_docs(collection)? {
            if after.is_none_or(|cursor| id.as_slice() > cursor.as_bytes()) && !f(&id, &v)? {
                break;
            }
        }
        Ok(())
    }

    /// Calls `f` with every index entry in `[lo, hi)` as `(key, document
    /// id)`, in key order, until it returns `Ok(false)`: the entries of
    /// [`Self::index_entries`] without collecting them first.
    fn visit_index(
        &self,
        lo: &[u8],
        hi: &[u8],
        reverse: bool,
        f: Visit<'_>,
    ) -> Result<(), NookError> {
        let mut entries = self.index_entries(lo, hi)?;
        if reverse {
            entries.reverse();
        }
        for (k, id) in entries {
            if !f(&k, &id)? {
                break;
            }
        }
        Ok(())
    }
}

/// [`DocSource::visit_index`] over a raw index walk `raw`: entry values are
/// handed over as they are stored when unencrypted, and opened (and so
/// authenticated) one by one when encrypted.
fn visit_opened_index(
    crypto: Option<&Keyring>,
    raw: impl FnOnce(Visit<'_>) -> Result<(), NookError>,
    f: Visit<'_>,
) -> Result<(), NookError> {
    match crypto {
        None => raw(f),
        Some(_) => raw(&mut |k, v| {
            let id = open_entry_id(crypto, k, v.to_vec())?;
            f(k, &id)
        }),
    }
}

/// A visitor over documents' JSON text, borrowed from storage when
/// possible; returns `Ok(false)` to stop.
type JsonVisit<'f> = &'f mut dyn FnMut(&[u8], Cow<'_, [u8]>) -> Result<bool, NookError>;

/// Prefix through the final sort component, excluding the id suffix.
fn group_prefix(key: &[u8], offset: usize) -> Result<&[u8], NookError> {
    let len = key
        .get(offset..)
        .and_then(component_len)
        .ok_or_else(|| NookError::Corruption {
            msg: "malformed secondary index key".to_string(),
        })?;
    Ok(&key[..offset + len])
}

/// Unencrypted entries already have ascending id order. Encrypted ids
/// must be ordered within each group of equal sort values.
fn visit_ascending<S: DocSource + ?Sized>(
    src: &S,
    lo: &[u8],
    hi: &[u8],
    offset: Option<usize>,
    f: &mut impl FnMut(&[u8]) -> Result<bool, NookError>,
) -> Result<bool, NookError> {
    let mut more = true;
    if let Some(offset) = offset.filter(|_| src.crypto().is_some()) {
        let mut prefix = Vec::new();
        let mut group = Vec::new();
        let mut flush = |ids: &mut Vec<Vec<u8>>| -> Result<bool, NookError> {
            ids.sort_unstable();
            for id in ids.drain(..) {
                if !f(&id)? {
                    return Ok(false);
                }
            }
            Ok(true)
        };
        src.visit_index(lo, hi, false, &mut |key, id| {
            let next = group_prefix(key, offset)?;
            if prefix != next {
                more = flush(&mut group)?;
                if !more {
                    return Ok(false);
                }
                prefix.clear();
                prefix.extend_from_slice(next);
            }
            group.push(id.to_vec());
            Ok(true)
        })?;
        return Ok(more && flush(&mut group)?);
    }
    src.visit_index(lo, hi, false, &mut |_, id| {
        more = f(id)?;
        Ok(more)
    })?;
    Ok(more)
}

/// Walk values backwards. A singleton can be emitted directly once we
/// see the next group. On a tie, seek forward within that group once
/// to keep ascending id order without buffering an arbitrarily large run.
fn visit_descending<S: DocSource + ?Sized>(
    src: &S,
    ranges: &[(Vec<u8>, Vec<u8>)],
    offset: usize,
    f: &mut impl FnMut(&[u8]) -> Result<bool, NookError>,
) -> Result<(), NookError> {
    let mut nulls = None;
    let mut visit_group = |prefix: &[u8], pending: Option<&[u8]>| {
        if let Some(id) = pending {
            return f(id);
        }
        let hi = prefix_successor(prefix).ok_or_else(|| NookError::Corruption {
            msg: "malformed secondary index prefix".into(),
        })?;
        visit_ascending(src, prefix, &hi, Some(offset), f)
    };
    for (lo, hi) in ranges.iter().rev() {
        let mut prefix = Vec::new();
        let mut first = Vec::new();
        let mut pending = false;
        let mut more = true;
        src.visit_index(lo, hi, true, &mut |key, id| {
            let next = group_prefix(key, offset)?;
            if next[offset] == TAG_NULL {
                nulls.get_or_insert_with(|| next.to_vec());
                return Ok(true);
            }
            if next == prefix {
                if pending {
                    pending = false;
                    more = visit_group(&prefix, None)?;
                }
            } else {
                if pending && !visit_group(&prefix, Some(&first))? {
                    more = false;
                    return Ok(false);
                }
                prefix.clear();
                prefix.extend_from_slice(next);
                first.clear();
                first.extend_from_slice(id);
                pending = true;
            }
            Ok(more)
        })?;
        if !more || (pending && !visit_group(&prefix, Some(&first))?) {
            return Ok(());
        }
    }
    if let Some(prefix) = nulls {
        visit_group(&prefix, None)?;
    }
    Ok(())
}

/// Opens the ids stored as the values of index `entries`.
fn open_index_entries(
    crypto: Option<&Keyring>,
    entries: Vec<Entry>,
) -> Result<Vec<Entry>, NookError> {
    if crypto.is_none() {
        return Ok(entries);
    }
    entries
        .into_iter()
        .map(|(k, v)| {
            let id = open_entry_id(crypto, &k, v)?;
            Ok((k, id))
        })
        .collect()
}

impl DocSource for ReadTx {
    fn crypto(&self) -> Option<&Keyring> {
        Self::crypto(self)
    }
    fn get_doc(&self, collection: &str, key: &[u8]) -> Result<Option<Vec<u8>>, NookError> {
        self.get(collection, key)
    }
    fn list_docs(&self, collection: &str) -> Result<Vec<Entry>, NookError> {
        self.list_collection(collection)
    }
    fn index_values(&self, lo: &[u8], hi: &[u8]) -> Result<Vec<Vec<u8>>, NookError> {
        if lo >= hi {
            return Ok(Vec::new());
        }
        if Self::crypto(self).is_none() {
            return self.index_range_values(lo, hi);
        }
        Ok(self
            .index_entries(lo, hi)?
            .into_iter()
            .map(|(_, id)| id)
            .collect())
    }
    fn index_entries(&self, lo: &[u8], hi: &[u8]) -> Result<Vec<Entry>, NookError> {
        open_index_entries(Self::crypto(self), self.index_range_entries(lo, hi)?)
    }
    fn index_count(&self, lo: &[u8], hi: &[u8]) -> Result<usize, NookError> {
        self.index_range_count(lo, hi)
    }
    fn count_docs(&self, collection: &str) -> Result<usize, NookError> {
        self.count_collection(collection)
    }
    fn visit_page(&self, collection: &str, skip: usize, f: Visit<'_>) -> Result<(), NookError> {
        self.visit_collection_page(collection, skip, f)
    }
    fn visit_docs(
        &self,
        collection: &str,
        after: Option<&str>,
        f: Visit<'_>,
    ) -> Result<(), NookError> {
        self.visit_collection(collection, after, f)
    }
    fn visit_index(
        &self,
        lo: &[u8],
        hi: &[u8],
        reverse: bool,
        f: Visit<'_>,
    ) -> Result<(), NookError> {
        visit_opened_index(
            Self::crypto(self),
            |g| self.index_visit(lo, hi, reverse, g),
            f,
        )
    }
}

impl DocSource for WriteTx<'_> {
    fn crypto(&self) -> Option<&Keyring> {
        Self::crypto(self)
    }
    fn get_doc(&self, collection: &str, key: &[u8]) -> Result<Option<Vec<u8>>, NookError> {
        self.get(collection, key)
    }
    fn list_docs(&self, collection: &str) -> Result<Vec<Entry>, NookError> {
        self.list_collection(collection)
    }
    fn index_values(&self, lo: &[u8], hi: &[u8]) -> Result<Vec<Vec<u8>>, NookError> {
        if lo >= hi {
            return Ok(Vec::new());
        }
        if Self::crypto(self).is_none() {
            return self.index_range_values(lo, hi);
        }
        Ok(self
            .index_entries(lo, hi)?
            .into_iter()
            .map(|(_, id)| id)
            .collect())
    }
    fn index_entries(&self, lo: &[u8], hi: &[u8]) -> Result<Vec<Entry>, NookError> {
        open_index_entries(Self::crypto(self), self.index_range_entries(lo, hi)?)
    }
    fn index_count(&self, lo: &[u8], hi: &[u8]) -> Result<usize, NookError> {
        self.index_range_count(lo, hi)
    }
    fn count_docs(&self, collection: &str) -> Result<usize, NookError> {
        self.count_collection(collection)
    }
    fn visit_docs(
        &self,
        collection: &str,
        after: Option<&str>,
        f: Visit<'_>,
    ) -> Result<(), NookError> {
        self.visit_collection(collection, after, f)
    }
    fn visit_index(
        &self,
        lo: &[u8],
        hi: &[u8],
        reverse: bool,
        f: Visit<'_>,
    ) -> Result<(), NookError> {
        visit_opened_index(
            Self::crypto(self),
            |g| self.index_visit(lo, hi, reverse, g),
            f,
        )
    }
}

/// One query result: the document's JSON text, plus its parsed form when
/// the query had to parse it (to check a residual filter or to sort).
/// Documents the plan selects exactly are never parsed, so a read can hand
/// their stored JSON straight to the caller.
struct Hit {
    json: Vec<u8>,
    doc: Option<Value>,
}

impl Hit {
    fn into_value(self) -> Result<Value, NookError> {
        match self.doc {
            Some(doc) => Ok(doc),
            None => parse_json(&self.json),
        }
    }
}

/// Parses a document's JSON text.
fn parse_json(json: &[u8]) -> Result<Value, NookError> {
    serde_json::from_slice(json).map_err(|e| NookError::Corruption {
        msg: format!("corrupt document json: {e}"),
    })
}

/// Joins documents' JSON texts into one JSON array.
///
/// # Errors
///
/// `NookError::Corruption` if the result is not UTF-8 (a value codec
/// returned bytes that are not JSON text).
pub(crate) fn json_array(docs: Vec<Vec<u8>>) -> Result<String, NookError> {
    let len = docs.iter().map(|d| d.len() + 1).sum::<usize>() + 2;
    let mut out = Vec::with_capacity(len);
    out.push(b'[');
    for (i, doc) in docs.into_iter().enumerate() {
        if i > 0 {
            out.push(b',');
        }
        out.extend_from_slice(&doc);
    }
    out.push(b']');
    String::from_utf8(out).map_err(|_| NookError::Corruption {
        msg: "stored document is not UTF-8 JSON".to_string(),
    })
}

/// How a query was executed, as reported by [`Collection::explain_with`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Explain {
    /// Fields of the index read (one for a single-field index), or `None`
    /// when no index was read.
    pub index: Option<Vec<String>>,
    /// How candidates were read.
    pub kind: PlanKind,
    /// `true` when documents were read in the requested sort order, so no
    /// sort ran and the read stopped once `offset + limit` matched.
    pub sorted_by_index: bool,
    /// `true` when candidates were re-checked against parts of the filter
    /// the plan could not implement.
    pub residual: bool,
    /// Documents read and checked against the filter.
    pub examined: usize,
    /// Documents returned.
    pub returned: usize,
}

impl Explain {
    /// The JSON form returned to JavaScript:
    /// `{ index, kind, sortedByIndex, residual, examined, returned }`, with
    /// `index` a string for a single-field index, an array of field names
    /// for a composite one, or `null`.
    #[must_use]
    pub fn to_json(&self) -> Value {
        let index = match self.index.as_deref() {
            None => Value::Null,
            Some([one]) => Value::String(one.clone()),
            Some(many) => Value::Array(many.iter().cloned().map(Value::String).collect()),
        };
        serde_json::json!({
            "index": index,
            "kind": self.kind.as_str(),
            "sortedByIndex": self.sorted_by_index,
            "residual": self.residual,
            "examined": self.examined,
            "returned": self.returned,
        })
    }
}

/// A document ready to be stored by an insert: the document as stored
/// (timestamps filled in), its id bytes and its encoded bytes.
type PreparedInsert<'d> = (Cow<'d, Value>, Vec<u8>, Vec<u8>);

/// A typed handle to one collection.
///
/// Validates, stores, and maintains secondary indexes for documents,
/// composing the schema validator, the document codec seam, and the
/// index engine over a single [`Database`]. The Rust core is the sole
/// validation authority; the TS surface applies id/defaults
/// *before* a document reaches `insert`.
pub struct Collection<'a> {
    db: &'a Database,
    /// The whole schema: references reach into other collections.
    schema: &'a SchemaIr,
    ir: &'a CollectionIr,
    name: String,
    /// The storage value codec (identity by default). Boxed
    /// so an external crate can later inject an alternate codec without
    /// changing this type's shape.
    codec: Box<dyn ValueCodec>,
    /// Source of the current time for the collection's timestamps.
    clock: Clock,
}

impl<'a> Collection<'a> {
    /// Binds a collection name to its compiled schema IR.
    ///
    /// # Errors
    ///
    /// Returns `NookError::Schema` if `name` is not a collection in
    /// `schema`.
    pub fn new(db: &'a Database, schema: &'a SchemaIr, name: &str) -> Result<Self, NookError> {
        let ir = schema.collection(name).ok_or_else(|| NookError::Schema {
            msg: format!("unknown collection {name:?}"),
        })?;
        Ok(Self {
            db,
            schema,
            ir,
            name: name.to_string(),
            codec: Box::new(IdentityCodec),
            clock: Clock::system(),
        })
    }

    /// Uses `clock` instead of the system clock for the collection's
    /// timestamps (see [`crate::timestamps`]). Meant for tests that need
    /// predictable values.
    #[must_use]
    pub fn with_clock(mut self, clock: Clock) -> Self {
        self.clock = clock;
        self
    }

    /// The instant one write call stamps its documents with, or `None` when
    /// the collection keeps no timestamps.
    pub(crate) fn write_time(&self) -> Option<String> {
        self.ir
            .timestamps
            .is_enabled()
            .then(|| self.clock.now_iso8601())
    }

    /// Extracts the id-field value as a string slice.
    ///
    /// # Errors
    ///
    /// Returns `NookError::Schema` if the id field is absent or not a
    /// string.
    fn doc_id<'v>(&self, doc: &'v Value) -> Result<&'v str, NookError> {
        doc.get(&self.ir.id_field)
            .and_then(Value::as_str)
            .ok_or_else(|| NookError::Schema {
                msg: format!("missing id field {:?}", self.ir.id_field),
            })
    }

    /// The JSON text of one stored document (the value codec undone).
    fn stored_json(&self, bytes: &[u8]) -> Result<Vec<u8>, NookError> {
        self.codec.decode(bytes)
    }

    /// [`Self::stored_json`] borrowing `bytes` when they already are the
    /// JSON text (the identity codec).
    fn stored_json_ref<'b>(&self, bytes: &'b [u8]) -> Result<Cow<'b, [u8]>, NookError> {
        self.codec.decode_borrowed(bytes)
    }

    /// [`Self::stored_json`] of bytes the caller owns: returns them as they
    /// are when they already are the JSON text, without a copy.
    fn owned_json(&self, bytes: Vec<u8>) -> Result<Vec<u8>, NookError> {
        let decoded = match self.codec.decode_borrowed(&bytes)? {
            Cow::Owned(v) => Some(v),
            Cow::Borrowed(b) if b.as_ptr() == bytes.as_ptr() && b.len() == bytes.len() => None,
            Cow::Borrowed(b) => Some(b.to_vec()),
        };
        Ok(decoded.unwrap_or(bytes))
    }

    /// Decodes one stored document.
    fn decode(&self, bytes: &[u8]) -> Result<Value, NookError> {
        parse_json(&self.stored_json(bytes)?)
    }

    /// Visits candidate JSON in plan order until `f` returns `Ok(false)`.
    /// Borrow from storage when the codec permits, so skipped documents
    /// do not need an owned copy.
    fn for_each_candidate<S: DocSource + ?Sized>(
        &self,
        src: &S,
        access: &Access<'_>,
        f: JsonVisit<'_>,
    ) -> Result<(), NookError> {
        self.for_each_candidate_skipping(src, access, 0, f)
    }

    /// When no filter remains to evaluate, offset counts keys. Do not
    /// retrieve or decode the corresponding documents just to discard them.
    fn for_each_candidate_skipping<S: DocSource + ?Sized>(
        &self,
        src: &S,
        access: &Access<'_>,
        mut skip: usize,
        f: JsonVisit<'_>,
    ) -> Result<(), NookError> {
        match access {
            Access::Id(id) => {
                if let Some(bytes) = src.get_doc(&self.name, id.as_bytes())? {
                    f(id.as_bytes(), Cow::Owned(self.owned_json(bytes)?))?;
                }
                Ok(())
            }
            Access::Index { ranges, order, .. } => {
                let mut visit = |id: &[u8]| {
                    if skip != 0 {
                        skip -= 1;
                        return Ok(true);
                    }
                    match src.get_doc(&self.name, id)? {
                        Some(bytes) => f(id, Cow::Owned(self.owned_json(bytes)?)),
                        None => Ok(true),
                    }
                };
                if src.crypto().is_some() && order.is_none() {
                    // Encrypted entries end with id tokens. Restore id order
                    // so results do not depend on the encryption key.
                    let mut ids = Vec::new();
                    for (lo, hi) in ranges {
                        ids.extend(src.index_values(lo, hi)?);
                    }
                    ids.sort();
                    for id in ids {
                        if !visit(&id)? {
                            break;
                        }
                    }
                } else if let Some((SortDir::Desc, offset)) = order {
                    visit_descending(src, ranges, *offset, &mut visit)?;
                } else {
                    for (lo, hi) in ranges {
                        if !visit_ascending(
                            src,
                            lo,
                            hi,
                            order.map(|(_, offset)| offset),
                            &mut visit,
                        )? {
                            break;
                        }
                    }
                }
                Ok(())
            }
            Access::Scan(None) if skip != 0 => src.visit_page(&self.name, skip, &mut |id, v| {
                f(id, self.stored_json_ref(v)?)
            }),
            Access::Scan(after) => src.visit_docs(&self.name, *after, &mut |id, v| {
                f(id, self.stored_json_ref(v)?)
            }),
        }
    }

    /// Plans and runs a read: the documents `find_with` returns and how the
    /// read went.
    ///
    /// A document is parsed only when the plan needs its value: to check a
    /// residual filter, or to sort in memory. Otherwise its stored JSON is
    /// returned as it is.
    fn execute<S: DocSource + ?Sized>(
        &self,
        src: &S,
        filter: &Value,
        opts: &QueryOptions,
    ) -> Result<(Vec<Hit>, Explain), NookError> {
        validate_filter(filter)?;
        let field_ty = |f: &str| self.ir.field(f).map(|fi| &fi.ty);
        opts.validate_sort_fields(field_ty)?;
        let plan = planner::plan(&self.name, self.ir, filter, opts, src.crypto());
        let mut examined = 0;
        let docs = if opts.limit == Some(0) {
            Vec::new()
        } else if opts.has_sort() && !plan.sorted_by_index() {
            let mut page = opts
                .limit
                .map(|limit| crate::query::SortedPage::new(opts, &self.ir.id_field, limit));
            let mut matched = Vec::new();
            self.for_each_candidate(src, &plan.access, &mut |key, json| {
                examined += 1;
                let doc = parse_json(&json)?;
                if !plan.residual || matches(&doc, filter) {
                    if let Some(page) = &mut page {
                        page.push(key, doc);
                    } else {
                        matched.push((doc, json.into_owned()));
                    }
                }
                Ok(true)
            })?;
            if let Some(page) = page {
                // Re-read only the winners, using the same snapshot or transaction.
                let mut hits = Vec::new();
                for key in page.finish() {
                    let bytes =
                        src.get_doc(&self.name, &key)?
                            .ok_or_else(|| NookError::Corruption {
                                msg: "missing document in sorted page".into(),
                            })?;
                    hits.push(Hit {
                        json: self.owned_json(bytes)?,
                        doc: None,
                    });
                }
                hits
            } else {
                opts.apply_by(matched, |(doc, _)| doc, &self.ir.id_field, field_ty)?
                    .into_iter()
                    .map(|(doc, json)| Hit {
                        json,
                        doc: Some(doc),
                    })
                    .collect()
            }
        } else {
            let mut out = Vec::new();
            // An exact plan can skip keys before fetching or decoding documents.
            // With a residual predicate the offset counts only matching rows.
            let early = !plan.residual && !matches!(plan.access, Access::Id(_));
            let mut skip = if early { 0 } else { opts.offset };
            let key_skip = if early { opts.offset } else { 0 };
            self.for_each_candidate_skipping(src, &plan.access, key_skip, &mut |_, json| {
                examined += 1;
                let doc = if plan.residual {
                    let doc = parse_json(&json)?;
                    if !matches(&doc, filter) {
                        return Ok(true);
                    }
                    Some(doc)
                } else {
                    None
                };
                if skip > 0 {
                    skip -= 1;
                    return Ok(true);
                }
                out.push(Hit {
                    json: json.into_owned(),
                    doc,
                });
                Ok(opts.limit.is_none_or(|limit| out.len() < limit))
            })?;
            out
        };
        let explain = Explain {
            index: plan.index().map(|i| i.fields.clone()),
            kind: plan.kind,
            sorted_by_index: plan.sorted_by_index(),
            residual: plan.residual,
            examined,
            returned: docs.len(),
        };
        Ok((docs, explain))
    }

    /// Runs a read and adds the documents of the relations `opts`
    /// includes (see [`crate::relations`]), read from the same `src`.
    fn read_hits<S: DocSource + ?Sized>(
        &self,
        src: &S,
        filter: &Value,
        opts: &QueryOptions,
    ) -> Result<Vec<Hit>, NookError> {
        let hits = self.execute(src, filter, opts)?.0;
        self.attach_includes(src, hits, &opts.include)
    }

    /// Shared body of every `find*` variant over any [`DocSource`].
    fn find_from<S: DocSource + ?Sized>(
        &self,
        src: &S,
        filter: &Value,
        opts: &QueryOptions,
    ) -> Result<Vec<Value>, NookError> {
        self.read_hits(src, filter, opts)?
            .into_iter()
            .map(Hit::into_value)
            .collect()
    }

    /// Shared body of every `find_json*` variant over any [`DocSource`].
    fn find_json_from<S: DocSource + ?Sized>(
        &self,
        src: &S,
        filter: &Value,
        opts: &QueryOptions,
    ) -> Result<String, NookError> {
        let hits = self.read_hits(src, filter, opts)?;
        json_array(hits.into_iter().map(|h| h.json).collect())
    }

    /// Shared body of every `find_one*` variant over any [`DocSource`].
    fn find_one_from<S: DocSource + ?Sized>(
        &self,
        src: &S,
        filter: &Value,
        opts: &QueryOptions,
    ) -> Result<Option<Value>, NookError> {
        let mut one = opts.clone();
        one.limit = Some(1);
        Ok(self.find_from(src, filter, &one)?.into_iter().next())
    }

    /// Shared body of every `find_one_json*` variant over any [`DocSource`].
    fn find_one_json_from<S: DocSource + ?Sized>(
        &self,
        src: &S,
        filter: &Value,
        opts: &QueryOptions,
    ) -> Result<Option<String>, NookError> {
        let mut one = opts.clone();
        one.limit = Some(1);
        let hit = self.read_hits(src, filter, &one)?.into_iter().next();
        hit.map(|h| {
            String::from_utf8(h.json).map_err(|_| NookError::Corruption {
                msg: "stored document is not UTF-8 JSON".to_string(),
            })
        })
        .transpose()
    }

    /// Shared body of every `count*` variant over any [`DocSource`]. When
    /// the plan implements the whole filter, counts index entries (or the
    /// stored rows) without decoding any document.
    fn count_from<S: DocSource + ?Sized>(
        &self,
        src: &S,
        filter: &Value,
        opts: &QueryOptions,
    ) -> Result<usize, NookError> {
        validate_filter(filter)?;
        opts.validate_sort_fields(|f| self.ir.field(f).map(|fi| &fi.ty))?;
        let plan = planner::plan(
            &self.name,
            self.ir,
            filter,
            &QueryOptions::default(),
            src.crypto(),
        );
        let total = if plan.residual {
            let mut n = 0;
            self.for_each_candidate(src, &plan.access, &mut |_, json| {
                if matches(&parse_json(&json)?, filter) {
                    n += 1;
                }
                Ok(true)
            })?;
            n
        } else {
            match &plan.access {
                Access::Id(id) => usize::from(src.get_doc(&self.name, id.as_bytes())?.is_some()),
                Access::Index { ranges, .. } => {
                    let mut n = 0;
                    for (lo, hi) in ranges {
                        n += src.index_count(lo, hi)?;
                    }
                    n
                }
                Access::Scan(_) => src.count_docs(&self.name)?,
            }
        };
        let after_offset = total.saturating_sub(opts.offset);
        Ok(opts.limit.map_or(after_offset, |l| after_offset.min(l)))
    }

    /// Returns every document in the collection that matches `filter`.
    /// Equivalent to `find_with(filter, &QueryOptions::default())`; without
    /// a sort the order is the order the plan read them in.
    ///
    /// Filter grammar and operators: see [`crate::filter`]. An empty
    /// filter (`{}`) returns all documents.
    ///
    /// # Errors
    ///
    /// Storage/corruption errors; `NookError::InvalidArg` if `filter` uses
    /// an unsupported operator or a malformed operand.
    pub fn find(&self, filter: &Value) -> Result<Vec<Value>, NookError> {
        self.find_with(filter, &QueryOptions::default())
    }

    /// Returns documents matching `filter`, then applies `opts`
    /// (schema-typed sort → offset → limit). null/missing sort last;
    /// ties break by id.
    ///
    /// Operator support for `filter` matches [`find`](Self::find).
    ///
    /// # Errors
    ///
    /// Storage/corruption errors; `NookError::InvalidArg` for an invalid
    /// filter; `NookError::Schema` if a sort field is unknown or
    /// non-orderable.
    pub fn find_with(&self, filter: &Value, opts: &QueryOptions) -> Result<Vec<Value>, NookError> {
        self.db.read(|tx| self.find_from(tx, filter, opts))
    }

    /// Returns the first document matching `filter`, or `None`.
    ///
    /// # Errors
    ///
    /// As [`find`](Self::find).
    pub fn find_one(&self, filter: &Value) -> Result<Option<Value>, NookError> {
        self.find_one_with(filter, &QueryOptions::default())
    }

    /// `find_one` honoring `opts`: sorts, then returns the first row.
    /// `limit` is forced to 1 internally.
    ///
    /// # Errors
    ///
    /// As [`find_with`](Self::find_with).
    pub fn find_one_with(
        &self,
        filter: &Value,
        opts: &QueryOptions,
    ) -> Result<Option<Value>, NookError> {
        self.db.read(|tx| self.find_one_from(tx, filter, opts))
    }

    /// [`find_with`](Self::find_with) returning the matches as one JSON
    /// array (text). Documents the query does not need to parse are copied
    /// from storage as they are, so this is cheaper than serializing the
    /// result of `find_with`.
    ///
    /// # Errors
    ///
    /// As [`find_with`](Self::find_with); `NookError::Corruption` if a
    /// stored document is not UTF-8 text.
    pub fn find_json_with(&self, filter: &Value, opts: &QueryOptions) -> Result<String, NookError> {
        self.db.read(|tx| self.find_json_from(tx, filter, opts))
    }

    /// [`find_one_with`](Self::find_one_with) returning the document as
    /// JSON text, or `None`.
    ///
    /// # Errors
    ///
    /// As [`find_json_with`](Self::find_json_with).
    pub fn find_one_json_with(
        &self,
        filter: &Value,
        opts: &QueryOptions,
    ) -> Result<Option<String>, NookError> {
        self.db.read(|tx| self.find_one_json_from(tx, filter, opts))
    }

    /// Returns the number of documents matching `filter`.
    ///
    /// # Errors
    ///
    /// As [`find`](Self::find).
    pub fn count(&self, filter: &Value) -> Result<usize, NookError> {
        self.count_with(filter, &QueryOptions::default())
    }

    /// `count` honoring `opts`: `sort` does not change a count so it is not
    /// applied, but an INVALID `sort` field is still rejected so `count` and
    /// `find` accept/reject identical options identically; `offset`/`limit`
    /// cap the returned count ("are there at most N?").
    ///
    /// # Errors
    ///
    /// As [`find_with`](Self::find_with).
    pub fn count_with(&self, filter: &Value, opts: &QueryOptions) -> Result<usize, NookError> {
        self.db.read(|tx| self.count_from(tx, filter, opts))
    }

    /// [`find_with`](Self::find_with) evaluated against the uncommitted
    /// state of the write transaction `tx`, so it sees every write made
    /// earlier in that transaction.
    ///
    /// # Errors
    ///
    /// As [`find_with`](Self::find_with).
    pub fn find_in_tx(
        &self,
        tx: &WriteTx<'_>,
        filter: &Value,
        opts: &QueryOptions,
    ) -> Result<Vec<Value>, NookError> {
        self.find_from(tx, filter, opts)
    }

    /// [`find_one_with`](Self::find_one_with) evaluated against the
    /// uncommitted state of the write transaction `tx`.
    ///
    /// # Errors
    ///
    /// As [`find_with`](Self::find_with).
    pub fn find_one_in_tx(
        &self,
        tx: &WriteTx<'_>,
        filter: &Value,
        opts: &QueryOptions,
    ) -> Result<Option<Value>, NookError> {
        self.find_one_from(tx, filter, opts)
    }

    /// [`find_json_with`](Self::find_json_with) evaluated against the
    /// uncommitted state of the write transaction `tx`.
    ///
    /// # Errors
    ///
    /// As [`find_json_with`](Self::find_json_with).
    pub fn find_json_in_tx(
        &self,
        tx: &WriteTx<'_>,
        filter: &Value,
        opts: &QueryOptions,
    ) -> Result<String, NookError> {
        self.find_json_from(tx, filter, opts)
    }

    /// [`find_one_json_with`](Self::find_one_json_with) evaluated against
    /// the uncommitted state of the write transaction `tx`.
    ///
    /// # Errors
    ///
    /// As [`find_json_with`](Self::find_json_with).
    pub fn find_one_json_in_tx(
        &self,
        tx: &WriteTx<'_>,
        filter: &Value,
        opts: &QueryOptions,
    ) -> Result<Option<String>, NookError> {
        self.find_one_json_from(tx, filter, opts)
    }

    /// [`count_with`](Self::count_with) evaluated against the uncommitted
    /// state of the write transaction `tx`.
    ///
    /// # Errors
    ///
    /// As [`find_with`](Self::find_with).
    pub fn count_in_tx(
        &self,
        tx: &WriteTx<'_>,
        filter: &Value,
        opts: &QueryOptions,
    ) -> Result<usize, NookError> {
        self.count_from(tx, filter, opts)
    }

    /// Runs `find_with(filter, opts)` and reports how it was executed:
    /// which index was read and how, whether the sort was served by the
    /// index, whether a residual filter ran, and how many documents were
    /// read.
    ///
    /// # Errors
    ///
    /// As [`find_with`](Self::find_with).
    pub fn explain_with(&self, filter: &Value, opts: &QueryOptions) -> Result<Explain, NookError> {
        self.db.read(|tx| Ok(self.execute(tx, filter, opts)?.1))
    }

    /// [`explain_with`](Self::explain_with) evaluated against the
    /// uncommitted state of the write transaction `tx`.
    ///
    /// # Errors
    ///
    /// As [`find_with`](Self::find_with).
    pub fn explain_in_tx(
        &self,
        tx: &WriteTx<'_>,
        filter: &Value,
        opts: &QueryOptions,
    ) -> Result<Explain, NookError> {
        Ok(self.execute(tx, filter, opts)?.1)
    }

    /// Reads accept non-objects as match-all for compatibility. Writes
    /// require an explicit object, including `{}` to target every document.
    fn mutation_matches(&self, tx: &WriteTx<'_>, filter: &Value) -> Result<Vec<Value>, NookError> {
        if !filter.is_object() {
            return Err(NookError::InvalidArg {
                msg: "mutation filter must be an object; use {} to match all documents".into(),
            });
        }
        self.find_from(tx, filter, &QueryOptions::default())
    }

    /// Deletes every document matching `filter`, removing each document and
    /// all of its index entries atomically. Matches are resolved inside the
    /// same write transaction that removes them. The filter must be an
    /// object. Use `{}` to delete all documents.
    ///
    /// Returns the number of documents removed.
    ///
    /// # Errors
    ///
    /// As [`delete_in_tx`](Self::delete_in_tx).
    pub fn delete(&self, filter: &Value) -> Result<usize, NookError> {
        validate_filter(filter)?;
        self.db.write(|tx| self.delete_in_tx(tx, filter))
    }

    /// Removes a resolved set of `victims` (documents read from `tx`) and
    /// their index entries from the write transaction `tx`. Returns how
    /// many document rows were actually removed.
    ///
    /// # Errors
    ///
    /// Storage/corruption errors, or `NookError::Schema` if any victim
    /// document lacks the id field.
    fn delete_victims_in_tx(
        &self,
        tx: &mut WriteTx<'_>,
        victims: &[Value],
    ) -> Result<usize, NookError> {
        let mut removed = 0;
        for d in victims {
            let id = self.doc_id(d)?.as_bytes().to_vec();
            for idx in &self.ir.indexes {
                delete_doc_entry(tx, &self.name, idx, d, &id)?;
            }
            crate::search::unindex_doc(tx, &self.name, self.ir, d, &id)?;
            crate::attachments::release_doc(tx, self.ir, d, self.db.attachment_mark())?;
            if tx.delete(&self.name, &id)? {
                removed += 1;
            }
        }
        Ok(removed)
    }

    /// Variant of [`Self::delete`] that runs inside the caller-supplied
    /// [`WriteTx`], so several ops can share one transaction.
    ///
    /// Matches are resolved against `tx`'s own uncommitted view, so a
    /// document inserted earlier in the same transaction can be deleted,
    /// and one already deleted is not counted again.
    ///
    /// Returns the number of documents removed.
    ///
    /// # Errors
    ///
    /// Storage/corruption errors; `NookError::InvalidArg` for an invalid
    /// filter; `NookError::Schema` if any victim document lacks the id
    /// field.
    pub fn delete_in_tx(&self, tx: &mut WriteTx<'_>, filter: &Value) -> Result<usize, NookError> {
        let victims = self.mutation_matches(tx, filter)?;
        if victims.is_empty() {
            return Ok(0);
        }
        if self.schema.inbound_refs(&self.name).is_empty() {
            return self.delete_victims_in_tx(tx, &victims);
        }
        self.delete_referenced_in_tx(tx, victims)
    }

    /// The id of `doc` as bytes, rejecting a NUL byte.
    ///
    /// The `\0`-delimited, non-length-prefixed index key (and `lookup_eq`'s
    /// range-exactness) depend on a NUL-free `doc_id`; in release builds the
    /// engine's `debug_assert!` is absent, so a `\0` id would otherwise
    /// silently collide. Mirrors the collection-name NUL rejection in
    /// `crate::codec::encode_key`.
    fn checked_id(&self, doc: &Value) -> Result<Vec<u8>, NookError> {
        let id = self.doc_id(doc)?;
        if id.contains('\0') {
            return Err(NookError::InvalidArg {
                msg: format!(
                    "id field {:?} must not contain a NUL byte",
                    self.ir.id_field
                ),
            });
        }
        Ok(id.as_bytes().to_vec())
    }

    /// `doc` with the timestamps an insert at `now` gives it (see
    /// [`crate::timestamps`]); `doc` itself when `now` is `None`.
    pub(crate) fn stamp_insert<'d>(&self, doc: &'d Value, now: Option<&str>) -> Cow<'d, Value> {
        now.map_or(Cow::Borrowed(doc), |now| {
            self.ir.timestamps.stamp_insert(doc, now)
        })
    }

    /// Stamps `doc` for an insert at `now`, validates it and encodes it for
    /// storage, returning the stored document, its id bytes and its stored
    /// bytes.
    fn prepare_insert<'d>(
        &self,
        doc: &'d Value,
        now: Option<&str>,
    ) -> Result<PreparedInsert<'d>, NookError> {
        let doc = self.stamp_insert(doc, now);
        validate_document(self.ir, &doc)?;
        let id = self.checked_id(&doc)?;
        let bytes = encode_document(self.ir, &doc, self.codec.as_ref())?;
        Ok((doc, id, bytes))
    }

    /// Validates `doc`, stores it, and maintains every secondary index
    /// atomically. Unique indexes are pre-checked against the in-flight
    /// write transaction so two colliding inserts (even within one txn)
    /// conflict and roll back.
    ///
    /// # Errors
    ///
    /// - `NookError::Schema` — `doc` fails schema validation, or the id
    ///   field is missing/not a string.
    /// - `NookError::InvalidArg` — the id contains a `\0` byte (the
    ///   `\0`-delimited index key requires a NUL-free `doc_id`; see
    ///   [`crate::index::engine`]).
    /// - `NookError::Conflict` — a document with the same id already
    ///   exists, or a unique-index value already exists; nothing is
    ///   written.
    /// - storage errors propagated from the write transaction.
    pub fn insert(&self, doc: &Value) -> Result<(), NookError> {
        let (doc, id, bytes) = self.prepare_insert(doc, self.write_time().as_deref())?;
        self.db.write(|tx| {
            self.insert_validated_in_tx(tx, &doc, &id, &bytes)?;
            self.check_references(tx, &doc, None)
        })
    }

    /// Performs the in-txn write portion of [`Self::insert`] against the
    /// caller-supplied [`WriteTx`]. Validation, id extraction, and
    /// document encoding have already run; this method only does the
    /// existing-id and unique pre-checks + `tx.put` + index maintenance
    /// against `tx`.
    fn insert_validated_in_tx(
        &self,
        tx: &mut WriteTx<'_>,
        doc: &Value,
        id: &[u8],
        bytes: &[u8],
    ) -> Result<(), NookError> {
        // `tx.put` overwrites; an insert must never replace an existing
        // document (that would also strand the old document's index
        // entries). Checked against this write txn's own view, so a
        // delete earlier in the same txn frees the id.
        if tx.get(&self.name, id)?.is_some() {
            return Err(NookError::Conflict {
                msg: format!(
                    "document with id {:?} already exists in collection {:?}",
                    String::from_utf8_lossy(id),
                    self.name
                ),
            });
        }
        // Reading the in-flight write txn here also guarantees that two
        // unique-colliding inserts within ONE `db.write` conflict.
        for idx in &self.ir.indexes {
            if idx.unique && tuple_exists_writing(tx, &self.name, idx, doc)? {
                let field = idx.display_name();
                let value = |f: &String| doc.get(f).cloned().unwrap_or(Value::Null);
                let mut shown = match idx.fields.as_slice() {
                    [one] => value(one).to_string(),
                    many => Value::Array(many.iter().map(value).collect()).to_string(),
                };
                if shown.len() > 80 {
                    let mut cut = 77;
                    while !shown.is_char_boundary(cut) {
                        cut -= 1;
                    }
                    shown.truncate(cut);
                    shown.push_str("...");
                }
                return Err(NookError::Conflict {
                    msg: format!(
                        "{}.{field} duplicate: another document already has {field} = {shown}",
                        self.name
                    ),
                });
            }
        }
        tx.put(&self.name, id, bytes)?;
        for idx in &self.ir.indexes {
            put_doc_entry(tx, &self.name, idx, doc, id)?;
        }
        crate::search::index_doc(tx, &self.name, self.ir, doc, id)?;
        crate::attachments::acquire_doc(tx, self.ir, doc)?;
        Ok(())
    }

    /// Variant of [`Self::insert`] that runs the validation + index
    /// maintenance + storage write inside the caller-supplied
    /// [`WriteTx`], so multiple ops can share one transaction. Same
    /// semantics as `insert`, including the in-transaction existing-id
    /// and unique pre-checks that catch two colliding inserts in one
    /// transaction.
    ///
    /// # Errors
    ///
    /// Same as [`Self::insert`].
    pub fn insert_in_tx(&self, tx: &mut WriteTx<'_>, doc: &Value) -> Result<(), NookError> {
        let (doc, id, bytes) = self.prepare_insert(doc, self.write_time().as_deref())?;
        self.insert_validated_in_tx(tx, &doc, &id, &bytes)?;
        self.check_references(tx, &doc, None)
    }

    /// Inserts every document of `docs` in one write transaction (one
    /// durable commit): all of them or none. Each document is validated and
    /// indexed like [`Self::insert`]; a document whose id is already stored,
    /// or used by an earlier document of the batch, is a conflict.
    ///
    /// Returns the number of documents inserted (`docs.len()`). An empty
    /// batch writes nothing. Timestamps are the same for the whole batch.
    ///
    /// # Errors
    ///
    /// The error of the first document, in order, that cannot be inserted,
    /// with its message prefixed by `document {index}: ` (the document's
    /// zero-based position in `docs`). Error kinds are those of
    /// [`Self::insert`]. Nothing is written.
    pub fn insert_many(&self, docs: &[Value]) -> Result<usize, NookError> {
        if docs.is_empty() {
            return Ok(0);
        }
        self.db.write(|tx| self.insert_many_in_tx(tx, docs))
    }

    /// Variant of [`Self::insert_many`] that runs inside the caller-supplied
    /// [`WriteTx`].
    ///
    /// On error the caller must roll `tx` back: documents before the
    /// failing one have already been written to `tx`.
    ///
    /// # Errors
    ///
    /// As [`Self::insert_many`].
    pub fn insert_many_in_tx(
        &self,
        tx: &mut WriteTx<'_>,
        docs: &[Value],
    ) -> Result<usize, NookError> {
        let now = self.write_time();
        let check_refs = self.ir.references().next().is_some();
        let mut stored = Vec::with_capacity(if check_refs { docs.len() } else { 0 });
        for (i, doc) in docs.iter().enumerate() {
            let doc = self
                .prepare_insert(doc, now.as_deref())
                .and_then(|(doc, id, bytes)| {
                    self.insert_validated_in_tx(tx, &doc, &id, &bytes)?;
                    Ok(doc)
                })
                .map_err(|e| e.in_document(i))?;
            if check_refs {
                stored.push(doc);
            }
        }
        // References are checked once the whole batch is stored, so a
        // document may reference one that comes later in the batch.
        for (i, doc) in stored.iter().enumerate() {
            self.check_references(tx, doc, None)
                .map_err(|e| e.in_document(i))?;
        }
        Ok(docs.len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::Database;
    use crate::schema::ir::SchemaIr;
    use serde_json::json;

    fn setup() -> (Database, SchemaIr) {
        let db = Database::open_in_memory().unwrap();
        let ir = SchemaIr::compile(
            r#"{"u":{"idField":"id","fields":[
          {"name":"id","type":"id"},{"name":"email","type":"string"},
          {"name":"role","type":"enum","variants":["admin","user"]}],
          "indexes":[{"field":"email","unique":true},{"field":"role","unique":false}]}}"#,
        )
        .unwrap();
        (db, ir)
    }

    #[test]
    fn insert_validates_stores_and_indexes() {
        let (db, ir) = setup();
        let c = Collection::new(&db, &ir, "u").unwrap();
        c.insert(&json!({"id":"1","email":"a@b","role":"admin"}))
            .unwrap();
        let stored = db.read(|tx| tx.get("u", b"1")).unwrap().unwrap();
        assert!(serde_json::from_slice::<serde_json::Value>(&stored).is_ok());
    }

    #[test]
    fn insert_rejects_invalid_document_with_schema_error() {
        let (db, ir) = setup();
        let c = Collection::new(&db, &ir, "u").unwrap();
        let e = c
            .insert(&json!({"id":"1","email":"a@b","role":"ghost"}))
            .unwrap_err();
        assert_eq!(e.kind(), crate::error::NookErrorKind::Schema);
    }

    #[test]
    fn unique_index_violation_is_conflict_and_rolls_back() {
        let (db, ir) = setup();
        let c = Collection::new(&db, &ir, "u").unwrap();
        c.insert(&json!({"id":"1","email":"a@b","role":"admin"}))
            .unwrap();
        let e = c
            .insert(&json!({"id":"2","email":"a@b","role":"user"}))
            .unwrap_err();
        assert_eq!(e.kind(), crate::error::NookErrorKind::Conflict);
        assert!(
            db.read(|tx| tx.get("u", b"2")).unwrap().is_none(),
            "rolled back"
        );
    }

    #[test]
    fn insert_rejects_nul_in_id_with_invalid_arg_and_persists_nothing() {
        let (db, ir) = setup();
        let c = Collection::new(&db, &ir, "u").unwrap();
        let e = c
            .insert(&json!({"id": "a\u{0}b", "email": "a@b", "role": "admin"}))
            .unwrap_err();
        assert_eq!(e.kind(), crate::error::NookErrorKind::InvalidArg);
        // The NUL-free doc_id invariant (engine::key debug_assert is compiled
        // out in release) is enforced ONLY by this insert-boundary guard, so
        // a rejected insert must persist nothing.
        assert!(
            db.read(|tx| tx.get("u", b"a\x00b")).unwrap().is_none(),
            "rejected NUL-id insert must not persist an entries row"
        );
    }

    #[test]
    fn find_by_id_index_and_scan_paths() {
        let (db, ir) = setup();
        let c = Collection::new(&db, &ir, "u").unwrap();
        c.insert(&json!({"id":"1","email":"a@b","role":"admin"}))
            .unwrap();
        c.insert(&json!({"id":"2","email":"c@d","role":"user"}))
            .unwrap();
        c.insert(&json!({"id":"3","email":"e@f","role":"admin"}))
            .unwrap();

        let one = c.find_one(&json!({"id":"2"})).unwrap().unwrap();
        assert_eq!(one["email"], json!("c@d"));
        let mut admins = c.find(&json!({"role":"admin"})).unwrap();
        admins.sort_by_key(|d| d["id"].as_str().unwrap().to_string());
        assert_eq!(admins.len(), 2);
        let ne = c.find(&json!({"role":{"$ne":"admin"}})).unwrap();
        assert_eq!(ne.len(), 1);
        assert_eq!(c.count(&json!({"role":"admin"})).unwrap(), 2);
        assert_eq!(c.count(&json!({})).unwrap(), 3);
    }

    proptest::proptest! {
        #[test]
        fn index_lookup_matches_full_scan(ids in proptest::collection::vec(0u32..50, 0..20)) {
            let (db, ir) = setup();
            let c = Collection::new(&db, &ir, "u").unwrap();
            for (i, n) in ids.iter().enumerate() {
                let role = if n % 2 == 0 { "admin" } else { "user" };
                let _ = c.insert(&json!({"id":format!("{i}"),
                    "email":format!("e{i}@x"),"role":role}));
            }
            let via_index = c.find(&json!({"role":"admin"})).unwrap().len();
            let via_scan = c.find(&json!({})).unwrap().into_iter()
                .filter(|d| d["role"] == json!("admin")).count();
            proptest::prop_assert_eq!(via_index, via_scan);
        }
    }

    #[test]
    fn delete_removes_docs_and_their_index_entries() {
        let (db, ir) = setup();
        let c = Collection::new(&db, &ir, "u").unwrap();
        c.insert(&json!({"id":"1","email":"a@b","role":"admin"}))
            .unwrap();
        c.insert(&json!({"id":"2","email":"c@d","role":"admin"}))
            .unwrap();
        let n = c.delete(&json!({"id":"1"})).unwrap();
        assert_eq!(n, 1);
        assert!(c.find_one(&json!({"id":"1"})).unwrap().is_none());
        let admins = c.find(&json!({"role":"admin"})).unwrap();
        assert_eq!(admins.len(), 1);
        assert_eq!(admins[0]["id"], json!("2"));
        c.insert(&json!({"id":"9","email":"a@b","role":"user"}))
            .unwrap();
    }

    #[test]
    fn delete_by_filter_removes_all_matching_victims_atomically() {
        let (db, ir) = setup();
        let c = Collection::new(&db, &ir, "u").unwrap();
        c.insert(&json!({"id":"1","email":"a@b","role":"admin"}))
            .unwrap();
        c.insert(&json!({"id":"2","email":"c@d","role":"admin"}))
            .unwrap();
        c.insert(&json!({"id":"3","email":"e@f","role":"user"}))
            .unwrap();
        let n = c.delete(&json!({"role":"admin"})).unwrap();
        assert_eq!(n, 2);
        assert!(c.find_one(&json!({"id":"1"})).unwrap().is_none());
        assert!(c.find_one(&json!({"id":"2"})).unwrap().is_none());
        // non-matching doc untouched
        assert!(c.find_one(&json!({"id":"3"})).unwrap().is_some());
        assert_eq!(c.count(&json!({})).unwrap(), 1);
        // both deleted docs' unique emails are freed (index entries removed
        // for every victim, not just the first)
        c.insert(&json!({"id":"10","email":"a@b","role":"user"}))
            .unwrap();
        c.insert(&json!({"id":"11","email":"c@d","role":"user"}))
            .unwrap();
    }

    proptest::proptest! {
        #[test]
        fn delete_keeps_index_consistent_with_live_docs(
            // up to 12 docs; `keep[i]` decides whether doc i survives the delete pass
            roles in proptest::collection::vec(0u8..2, 1..12),
            keep  in proptest::collection::vec(proptest::bool::ANY, 1..12),
        ) {
            let (db, ir) = setup();
            let c = Collection::new(&db, &ir, "u").unwrap();
            let n = roles.len().min(keep.len());
            // insert n docs with distinct ids + distinct unique emails
            for (i, &role_idx) in roles.iter().enumerate().take(n) {
                let role = if role_idx == 0 { "admin" } else { "user" };
                c.insert(&json!({"id": format!("{i}"),
                    "email": format!("e{i}@x"), "role": role})).unwrap();
            }
            // delete the docs where !keep[i]
            for (i, &kept) in keep.iter().enumerate().take(n) {
                if !kept {
                    let removed = c.delete(&json!({"id": format!("{i}")})).unwrap();
                    proptest::prop_assert_eq!(removed, 1);
                }
            }
            // invariant 1: index-path find == scan-path filter for each role (no stale
            // index entry surfaces a deleted doc; no live doc is missed)
            for role in ["admin", "user"] {
                let via_index = c.find(&json!({"role": role})).unwrap().len();
                let via_scan = c.find(&json!({})).unwrap().into_iter()
                    .filter(|d| d["role"] == json!(role)).count();
                proptest::prop_assert_eq!(via_index, via_scan);
                // and equals the actual live count
                let live = roles.iter().zip(keep.iter()).take(n)
                    .filter(|(&r, &k)| k && (if r == 0 { "admin" } else { "user" }) == role)
                    .count();
                proptest::prop_assert_eq!(via_index, live);
            }
            // Invariant 2 is the GENUINE lock on unique-index cleanup (what
            // this proptest exists to enforce): re-inserting a deleted
            // doc's unique email succeeds ONLY if delete physically removed the
            // `index_entries` key (insert's unique pre-check reads it independently
            // of the doc row). Invariant 1 above is a find/scan-equivalence + live-
            // count check and is VACUOUS for detecting a stale entry in isolation
            // (find re-fetches by id; a deleted doc's gone row hides a stale
            // non-unique index entry). Do NOT weaken/remove invariant 2.
            for (i, &kept) in keep.iter().enumerate().take(n) {
                if !kept {
                    c.insert(&json!({"id": format!("r{i}"),
                        "email": format!("e{i}@x"), "role": "user"})).unwrap();
                }
            }
        }
    }

    /// Opens a temp DB with a collection `"u"` that has a numeric field `n`,
    /// for exercising sort/limit/offset query options.
    fn setup_numeric() -> (Database, SchemaIr) {
        let db = Database::open_in_memory().unwrap();
        let ir = SchemaIr::compile(
            r#"{"u":{"idField":"id","fields":[
          {"name":"id","type":"id"},{"name":"n","type":"number"}]}}"#,
        )
        .unwrap();
        (db, ir)
    }

    #[test]
    fn find_with_sorts_limits_offsets() {
        let (db, ir) = setup_numeric();
        let c = Collection::new(&db, &ir, "u").unwrap();
        for (id, n) in [("a", 4), ("b", 1), ("c", 3), ("d", 2)] {
            c.insert(&serde_json::json!({"id": id, "n": n})).unwrap();
        }
        let opts = crate::query::QueryOptions::parse(Some(
            r#"{"sort":[["n","asc"]],"offset":1,"limit":2}"#,
        ))
        .unwrap();
        let got = c.find_with(&serde_json::json!({}), &opts).unwrap();
        let ns: Vec<_> = got.iter().map(|d| d["n"].as_i64().unwrap()).collect();
        assert_eq!(ns, vec![2, 3]);
    }

    #[test]
    fn count_with_applies_offset_and_limit_cap() {
        let (db, ir) = setup_numeric();
        let c = Collection::new(&db, &ir, "u").unwrap();
        for (id, n) in [("a", 1), ("b", 2), ("c", 3), ("d", 4)] {
            c.insert(&serde_json::json!({"id": id, "n": n})).unwrap();
        }
        let parse = |s: &str| crate::query::QueryOptions::parse(Some(s)).unwrap();
        let f = serde_json::json!({});
        assert_eq!(
            c.count_with(&f, &crate::query::QueryOptions::default())
                .unwrap(),
            4
        );
        assert_eq!(c.count_with(&f, &parse(r#"{"limit":2}"#)).unwrap(), 2);
        assert_eq!(c.count_with(&f, &parse(r#"{"offset":9}"#)).unwrap(), 0);
        assert_eq!(
            c.count_with(&f, &parse(r#"{"offset":1,"limit":2}"#))
                .unwrap(),
            2
        );
        assert_eq!(c.count_with(&f, &parse(r#"{"limit":0}"#)).unwrap(), 0);
    }

    #[test]
    fn count_with_rejects_invalid_sort_field() {
        // count ignores sort for the tally, but must still reject an invalid
        // sort spec so count and find accept/reject identical options alike.
        let (db, ir) = setup_numeric();
        let c = Collection::new(&db, &ir, "u").unwrap();
        c.insert(&serde_json::json!({"id": "a", "n": 1})).unwrap();
        let opts =
            crate::query::QueryOptions::parse(Some(r#"{"sort":[["bogus","asc"]]}"#)).unwrap();
        let err = c.count_with(&serde_json::json!({}), &opts).unwrap_err();
        assert!(matches!(err, NookError::Schema { .. }));
    }

    // ---- insert never overwrites an existing id ----

    #[test]
    fn insert_of_existing_id_is_conflict_and_keeps_first_doc() {
        let (db, ir) = setup();
        let c = Collection::new(&db, &ir, "u").unwrap();
        c.insert(&json!({"id":"1","email":"a@b","role":"admin"}))
            .unwrap();
        let e = c
            .insert(&json!({"id":"1","email":"x@y","role":"user"}))
            .unwrap_err();
        assert_eq!(e.kind(), crate::error::NookErrorKind::Conflict);
        assert!(e.to_string().contains("\"1\""), "names the id: {e}");
        assert!(e.to_string().contains("\"u\""), "names the collection: {e}");
        let doc = c.find_one(&json!({"id":"1"})).unwrap().unwrap();
        assert_eq!(doc, json!({"id":"1","email":"a@b","role":"admin"}));
        assert_eq!(c.count(&json!({})).unwrap(), 1);
    }

    #[test]
    fn failed_duplicate_insert_leaves_indexes_untouched() {
        let (db, ir) = setup();
        let c = Collection::new(&db, &ir, "u").unwrap();
        c.insert(&json!({"id":"1","email":"a@b","role":"admin"}))
            .unwrap();
        c.insert(&json!({"id":"1","email":"x@y","role":"user"}))
            .unwrap_err();
        // The rejected document's unique value was never indexed.
        c.insert(&json!({"id":"2","email":"x@y","role":"user"}))
            .unwrap();
        // The original document's index entries are still live.
        let by_email = c.find(&json!({"email":"a@b"})).unwrap();
        assert_eq!(by_email.len(), 1);
        assert_eq!(by_email[0]["id"], json!("1"));
        assert_eq!(c.find(&json!({"role":"admin"})).unwrap().len(), 1);
        let e = c
            .insert(&json!({"id":"3","email":"a@b","role":"user"}))
            .unwrap_err();
        assert_eq!(e.kind(), crate::error::NookErrorKind::Conflict);
    }

    #[test]
    fn insert_after_delete_of_same_id_in_one_tx_succeeds() {
        let (db, ir) = setup();
        let c = Collection::new(&db, &ir, "u").unwrap();
        c.insert(&json!({"id":"1","email":"a@b","role":"admin"}))
            .unwrap();
        db.write(|tx| {
            assert_eq!(c.delete_in_tx(tx, &json!({"id":"1"}))?, 1);
            c.insert_in_tx(tx, &json!({"id":"1","email":"a@b","role":"user"}))
        })
        .unwrap();
        let doc = c.find_one(&json!({"id":"1"})).unwrap().unwrap();
        assert_eq!(doc["role"], json!("user"));
    }

    // ---- reads inside a write transaction see its own writes ----

    #[test]
    fn find_in_tx_sees_insert_from_same_tx() {
        let (db, ir) = setup();
        let c = Collection::new(&db, &ir, "u").unwrap();
        let opts = crate::query::QueryOptions::default();
        let (all, by_index, one, n) = db
            .write(|tx| {
                c.insert_in_tx(tx, &json!({"id":"1","email":"a@b","role":"admin"}))?;
                Ok((
                    c.find_in_tx(tx, &json!({}), &opts)?,
                    c.find_in_tx(tx, &json!({"role":"admin"}), &opts)?,
                    c.find_one_in_tx(tx, &json!({"id":"1"}), &opts)?,
                    c.count_in_tx(tx, &json!({"email":"a@b"}), &opts)?,
                ))
            })
            .unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(by_index.len(), 1);
        assert_eq!(one.unwrap()["email"], json!("a@b"));
        assert_eq!(n, 1);
    }

    #[test]
    fn delete_in_tx_removes_doc_inserted_in_same_tx() {
        let (db, ir) = setup();
        let c = Collection::new(&db, &ir, "u").unwrap();
        let removed = db
            .write(|tx| {
                c.insert_in_tx(tx, &json!({"id":"x","email":"a@b","role":"admin"}))?;
                c.delete_in_tx(tx, &json!({"id":"x"}))
            })
            .unwrap();
        assert_eq!(removed, 1);
        assert!(c.find_one(&json!({"id":"x"})).unwrap().is_none());
        // Its unique value was released too.
        c.insert(&json!({"id":"y","email":"a@b","role":"user"}))
            .unwrap();
    }

    #[test]
    fn two_replacements_of_one_doc_in_one_tx_keep_index_consistent() {
        let (db, ir) = setup();
        let c = Collection::new(&db, &ir, "u").unwrap();
        c.insert(&json!({"id":"1","email":"a@b","role":"admin"}))
            .unwrap();
        db.write(|tx| {
            assert_eq!(c.delete_in_tx(tx, &json!({"id":"1"}))?, 1);
            c.insert_in_tx(tx, &json!({"id":"1","email":"c@d","role":"admin"}))?;
            assert_eq!(c.delete_in_tx(tx, &json!({"id":"1"}))?, 1);
            c.insert_in_tx(tx, &json!({"id":"1","email":"c@d","role":"user"}))
        })
        .unwrap();
        let all = c.find(&json!({})).unwrap();
        assert_eq!(all, vec![json!({"id":"1","email":"c@d","role":"user"})]);
        let by_email = c.find(&json!({"email":"c@d"})).unwrap();
        assert_eq!(by_email.len(), 1);
        assert_eq!(by_email[0]["role"], json!("user"));
        assert_eq!(c.find(&json!({"email":"a@b"})).unwrap().len(), 0);
        assert_eq!(c.find(&json!({"role":"admin"})).unwrap().len(), 0);
        assert_eq!(c.find(&json!({"role":"user"})).unwrap().len(), 1);
        // No stale unique entry for either earlier email.
        c.insert(&json!({"id":"2","email":"a@b","role":"user"}))
            .unwrap();
        let e = c
            .insert(&json!({"id":"3","email":"c@d","role":"user"}))
            .unwrap_err();
        assert_eq!(e.kind(), crate::error::NookErrorKind::Conflict);
    }

    #[test]
    fn delete_in_tx_counts_only_rows_actually_removed() {
        let (db, ir) = setup();
        let c = Collection::new(&db, &ir, "u").unwrap();
        c.insert(&json!({"id":"1","email":"a@b","role":"admin"}))
            .unwrap();
        let (first, second) = db
            .write(|tx| {
                let a = c.delete_in_tx(tx, &json!({"role":"admin"}))?;
                let b = c.delete_in_tx(tx, &json!({"role":"admin"}))?;
                Ok((a, b))
            })
            .unwrap();
        assert_eq!((first, second), (1, 0));
    }

    // ---- filter validation ----

    fn assert_invalid_arg(r: Result<impl std::fmt::Debug, NookError>, needle: &str) {
        let e = r.unwrap_err();
        assert_eq!(e.kind(), crate::error::NookErrorKind::InvalidArg, "{e}");
        assert!(
            e.to_string().contains(needle),
            "{e} should mention {needle}"
        );
    }

    #[test]
    fn non_object_filters_are_rejected_for_mutations_but_still_match_reads() {
        let (db, ir) = setup();
        let c = Collection::new(&db, &ir, "u").unwrap();
        let docs = [
            json!({"id":"1","email":"a@b","role":"admin"}),
            json!({"id":"2","email":"b@c","role":"admin"}),
        ];
        for doc in &docs {
            c.insert(doc).unwrap();
        }
        let update = json!({"role":"user"});
        let opts = crate::query::QueryOptions::default();

        for f in [json!(null), json!(false), json!(0), json!("1"), json!([])] {
            assert_invalid_arg(c.delete(&f), "object");
            assert_invalid_arg(c.update(&f, &update), "object");
            assert_eq!(c.find(&f).unwrap(), docs);
            db.write(|tx| {
                assert_invalid_arg(c.delete_in_tx(tx, &f), "object");
                assert_invalid_arg(c.update_in_tx(tx, &f, &update), "object");
                assert_eq!(c.find_in_tx(tx, &f, &opts)?, docs);
                Ok(())
            })
            .unwrap();
        }

        assert_eq!(c.update(&json!({}), &update).unwrap(), 2);
        assert_eq!(c.delete(&json!({})).unwrap(), 2);
    }

    #[test]
    fn unknown_filter_operator_is_invalid_arg_on_every_read_path() {
        let (db, ir) = setup();
        let c = Collection::new(&db, &ir, "u").unwrap();
        c.insert(&json!({"id":"1","email":"a@b","role":"admin"}))
            .unwrap();
        let f = json!({"email":{"$regex":"a"}});
        let opts = crate::query::QueryOptions::default();
        assert_invalid_arg(c.find(&f), "$regex");
        assert_invalid_arg(c.find_one(&f), "$regex");
        assert_invalid_arg(c.count(&f), "$regex");
        assert_invalid_arg(c.delete(&f), "$regex");
        assert_invalid_arg(db.write(|tx| c.find_in_tx(tx, &f, &opts)), "$regex");
        assert_invalid_arg(db.write(|tx| c.find_one_in_tx(tx, &f, &opts)), "$regex");
        assert_invalid_arg(db.write(|tx| c.count_in_tx(tx, &f, &opts)), "$regex");
        assert_invalid_arg(db.write(|tx| c.delete_in_tx(tx, &f)), "$regex");
        // The message lists the supported operators.
        assert_invalid_arg(c.find(&f), "$exists");
        // Nothing was deleted.
        assert_eq!(c.count(&json!({})).unwrap(), 1);
    }

    #[test]
    fn unknown_operator_is_rejected_even_on_the_id_fast_path() {
        let (db, ir) = setup();
        let c = Collection::new(&db, &ir, "u").unwrap();
        assert_invalid_arg(c.find(&json!({"id":"1","role":{"$like":"a"}})), "$like");
    }

    #[test]
    fn unknown_top_level_operator_key_is_invalid_arg() {
        let (db, ir) = setup();
        let c = Collection::new(&db, &ir, "u").unwrap();
        assert_invalid_arg(
            c.find(&json!({"$nor":[{"role":"admin"},{"role":"user"}]})),
            "$nor",
        );
        assert_invalid_arg(c.find(&json!({"$or":[]})), "$or");
    }

    #[test]
    fn operator_object_mixing_plain_keys_is_invalid_arg() {
        let (db, ir) = setup();
        let c = Collection::new(&db, &ir, "u").unwrap();
        assert_invalid_arg(c.find(&json!({"role":{"$ne":"admin","x":1}})), "\"x\"");
    }

    #[test]
    fn malformed_operator_operands_are_invalid_arg() {
        let (db, ir) = setup();
        let c = Collection::new(&db, &ir, "u").unwrap();
        assert_invalid_arg(c.find(&json!({"role":{"$in":"admin"}})), "$in");
        assert_invalid_arg(c.find(&json!({"role":{"$nin":"admin"}})), "$nin");
        assert_invalid_arg(c.find(&json!({"role":{"$exists":1}})), "$exists");
        assert_invalid_arg(c.find(&json!({"role":{"$gt":true}})), "$gt");
        assert_invalid_arg(c.count(&json!({"role":{"$lte":null}})), "$lte");
        assert_invalid_arg(c.find(&json!({"role":{"$startsWith":1}})), "$startsWith");
        assert_invalid_arg(c.find(&json!({"role":{"$all":[]}})), "$all");
    }

    #[test]
    fn supported_operators_still_validate_cleanly() {
        let (db, ir) = setup();
        let c = Collection::new(&db, &ir, "u").unwrap();
        c.insert(&json!({"id":"1","email":"a@b","role":"admin"}))
            .unwrap();
        let f = json!({
            "role": {"$ne":"user","$in":["admin"],"$nin":["user"],"$exists":true},
            "email": "a@b",
        });
        assert_eq!(c.find(&f).unwrap().len(), 1);
        let n = json!({"id":{"$exists":true}, "email":{"$exists":true}});
        assert_eq!(c.count(&n).unwrap(), 1);
        // A plain object value without `$` keys is still bare equality.
        assert_eq!(c.find(&json!({"role":{"a":1}})).unwrap().len(), 0);
    }
}
