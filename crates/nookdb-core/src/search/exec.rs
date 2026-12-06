//! Candidate selection and ranking.
//!
//! Every clause is evaluated per searched field as one pseudo-term: its
//! term frequency in a document is the number of times it occurs there (the
//! occurrences of every expansion of a prefix, or the matches of a phrase),
//! and its document frequency is the number of documents where it occurs.
//! A document matches a clause when the clause occurs in any searched
//! field; it is a candidate when it matches every clause that is not
//! excluded and none that is.
//!
//! Candidates are ranked by BM25 (`k1 = 1.2`, `b = 0.75`), computed per
//! field with that field's document count and average length and summed
//! over clauses and fields. Ties are broken by document id, so the order
//! is deterministic.
//!
//! No document is read here: postings, lengths and statistics come from the
//! search table. A prefix is a range scan over the sorted terms.
use std::collections::{BTreeSet, BinaryHeap};

use serde_json::Value;

use super::query::{Clause, Query, Slot};
use super::{
    base, decode_positions, prefix_range, read_doc, read_stats, split_posting, term_range,
    SearchSource, TAG_POSTING,
};
use crate::error::NookError;
use crate::schema::ir::CollectionIr;

const K1: f64 = 1.2;
const B: f64 = 0.75;

/// Options of a search.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchOptions {
    /// Most results to return.
    pub limit: Option<usize>,
    /// Results to skip first.
    pub offset: usize,
    /// A regular filter (see [`crate::filter`]) the documents must also
    /// match. `{}` matches every document.
    pub filter: Value,
    /// The searchable fields to search; `None` searches all of them.
    pub fields: Option<Vec<String>>,
}

impl Default for SearchOptions {
    fn default() -> Self {
        Self {
            limit: None,
            offset: 0,
            filter: Value::Object(serde_json::Map::new()),
            fields: None,
        }
    }
}

fn invalid(msg: impl Into<String>) -> NookError {
    NookError::InvalidArg { msg: msg.into() }
}

fn count_of(v: &Value, key: &str) -> Result<usize, NookError> {
    v.as_u64()
        .and_then(|n| usize::try_from(n).ok())
        .ok_or_else(|| {
            invalid(format!(
                "search option '{key}' must be a non-negative integer"
            ))
        })
}

impl SearchOptions {
    /// Parses `{ limit?, offset?, filter?, fields? }` (all optional).
    ///
    /// # Errors
    ///
    /// `NookError::InvalidArg` for malformed JSON, an unknown key or a
    /// value of the wrong type.
    pub fn parse(json: Option<&str>) -> Result<Self, NookError> {
        Ok(Self::parse_with_query(json, false)?.1)
    }

    /// Parses the options of a live search, which also carry the query
    /// text under `query`: `{ query, limit?, offset?, fields? }`. The
    /// filter of a live query travels separately.
    ///
    /// # Errors
    ///
    /// As [`Self::parse`]; also when `query` is missing or not a string.
    pub fn parse_live(json: Option<&str>) -> Result<(String, Self), NookError> {
        let (query, opts) = Self::parse_with_query(json, true)?;
        let query = query.ok_or_else(|| invalid("a live search needs a 'query' string"))?;
        Ok((query, opts))
    }

    fn parse_with_query(
        json: Option<&str>,
        with_query: bool,
    ) -> Result<(Option<String>, Self), NookError> {
        let mut out = Self::default();
        let Some(json) = json else {
            return Ok((None, out));
        };
        let v: Value = serde_json::from_str(json)
            .map_err(|e| invalid(format!("invalid search options JSON: {e}")))?;
        let Value::Object(map) = v else {
            return Err(invalid("search options must be a JSON object"));
        };
        let mut query = None;
        for (key, value) in map {
            match key.as_str() {
                "limit" => out.limit = Some(count_of(&value, "limit")?),
                "offset" => out.offset = count_of(&value, "offset")?,
                "filter" if value.is_object() => out.filter = value,
                "filter" => return Err(invalid("search option 'filter' must be an object")),
                "fields" => {
                    let names = value
                        .as_array()
                        .and_then(|a| {
                            a.iter()
                                .map(|f| f.as_str().map(str::to_string))
                                .collect::<Option<Vec<_>>>()
                        })
                        .ok_or_else(|| {
                            invalid("search option 'fields' must be an array of field names")
                        })?;
                    out.fields = Some(names);
                }
                "query" if with_query => {
                    query = Some(
                        value
                            .as_str()
                            .ok_or_else(|| invalid("search 'query' must be a string"))?
                            .to_string(),
                    );
                }
                "include" => return Err(invalid(INCLUDE_UNSUPPORTED)),
                other => {
                    return Err(invalid(format!(
                        "unknown search option '{other}' (expected limit, offset, filter or fields)"
                    )))
                }
            }
        }
        Ok((query, out))
    }
}

/// Why a search refuses `include`: its hits carry the documents alone.
const INCLUDE_UNSUPPORTED: &str = "search does not take 'include': read the related documents \
     with find or findOne on the ids of the hits";

/// The searchable fields `opts` asks for, checked against `ir`.
pub(crate) fn resolve_fields(
    collection: &str,
    ir: &CollectionIr,
    fields: Option<&[String]>,
) -> Result<Vec<String>, NookError> {
    let searchable: Vec<&str> = ir.searchable_fields().collect();
    if searchable.is_empty() {
        return Err(NookError::Schema {
            msg: format!(
                "collection {collection:?} has no searchable field; declare one with s.string().searchable()"
            ),
        });
    }
    let Some(fields) = fields else {
        return Ok(searchable.into_iter().map(str::to_string).collect());
    };
    if fields.is_empty() {
        return Err(invalid("search option 'fields' lists no field"));
    }
    let mut out: Vec<String> = Vec::new();
    for f in fields {
        if !searchable.contains(&f.as_str()) {
            return Err(invalid(format!(
                "field {f:?} of collection {collection:?} is not searchable (searchable: {})",
                searchable.join(", ")
            )));
        }
        if !out.contains(f) {
            out.push(f.clone());
        }
    }
    Ok(out)
}

/// One candidate and its score.
#[derive(Debug, Clone, PartialEq)]
pub struct RankedDoc {
    /// The document id.
    pub id: Vec<u8>,
    /// Its BM25 score (higher is better).
    pub score: f64,
}

/// What one clause read in one field.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FieldTerms {
    /// The field.
    pub field: String,
    /// The stored terms the clause read (a prefix's expansions), sorted.
    pub terms: Vec<String>,
    /// Documents in which the clause occurs in this field.
    pub docs: usize,
}

/// How one clause was evaluated.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClausePlan {
    /// The clause as normalized query text (`nook*`, `"local first"`).
    pub clause: String,
    /// `true` for an excluded clause.
    pub negated: bool,
    /// Per searched field.
    pub fields: Vec<FieldTerms>,
}

/// How a search was executed, as reported by
/// [`crate::collection::Collection::explain_search`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchPlan {
    /// The fields searched.
    pub fields: Vec<String>,
    /// Every clause of the query.
    pub clauses: Vec<ClausePlan>,
    /// `true` when the documents were checked against a filter.
    pub filtered: bool,
    /// Documents matching the query (before the filter and pagination).
    pub candidates: usize,
    /// Documents read (and checked against the filter).
    pub examined: usize,
    /// Results returned.
    pub returned: usize,
}

impl SearchPlan {
    /// The JSON form returned to JavaScript.
    #[must_use]
    pub fn to_json(&self) -> Value {
        serde_json::json!({
            "kind": "search",
            "fields": self.fields,
            "clauses": self.clauses.iter().map(|c| serde_json::json!({
                "clause": c.clause,
                "negated": c.negated,
                "fields": c.fields.iter().map(|f| serde_json::json!({
                    "field": f.field,
                    "terms": f.terms,
                    "docs": f.docs,
                })).collect::<Vec<_>>(),
            })).collect::<Vec<_>>(),
            "filtered": self.filtered,
            "candidates": self.candidates,
            "examined": self.examined,
            "returned": self.returned,
        })
    }
}

/// `(doc ref, value)` pairs sorted by doc ref, each doc ref once. A doc
/// ref is what postings end with: the document id, or its token on an
/// encrypted database.
type Postings<T> = Vec<(Vec<u8>, T)>;

/// Number of positions in a posting value, checked like
/// [`decode_positions`] does but without decoding them.
fn count_positions(bytes: &[u8]) -> Result<usize, NookError> {
    let corrupt = || NookError::Corruption {
        msg: "malformed full-text posting".to_string(),
    };
    let mut n = 0;
    let mut prev: u32 = 0;
    let mut cur: u32 = 0;
    let mut shift = 0;
    for &b in bytes {
        if shift > 28 {
            return Err(corrupt());
        }
        cur |= u32::from(b & 0x7F) << shift;
        if b & 0x80 == 0 {
            prev = prev.checked_add(cur).ok_or_else(corrupt)?;
            n += 1;
            cur = 0;
            shift = 0;
        } else {
            shift += 7;
        }
    }
    if shift != 0 {
        return Err(corrupt());
    }
    Ok(n)
}

/// A visitor over `(doc ref, posting value)` pairs.
type PostingVisit<'f> = &'f mut dyn FnMut(&[u8], &[u8]) -> Result<(), NookError>;

/// Calls `on(doc ref, posting value)` for every posting of `slot` in
/// `field`, in key order (term, then doc ref), and adds the stored terms
/// read to `terms`.
fn walk_slot<S: SearchSource + ?Sized>(
    src: &S,
    collection: &str,
    field: &str,
    slot: &Slot,
    terms: &mut BTreeSet<String>,
    on: PostingVisit<'_>,
) -> Result<(), NookError> {
    let (lo, hi) = if slot.prefix {
        prefix_range(collection, field, &slot.term)
    } else {
        term_range(collection, field, &slot.term)
    };
    let skip = base(TAG_POSTING, collection, field).len();
    let corrupt = || NookError::Corruption {
        msg: "malformed full-text posting key".to_string(),
    };
    let mut last_term: Vec<u8> = Vec::new();
    src.search_visit(&lo, &hi, &mut |k, v| {
        let (term, id) = k.get(skip..).and_then(split_posting).ok_or_else(corrupt)?;
        // Postings are grouped by term: a new term starts a new run.
        if term != last_term.as_slice() || terms.is_empty() {
            terms.insert(String::from_utf8(term.to_vec()).map_err(|_| corrupt())?);
            last_term.clear();
            last_term.extend_from_slice(term);
        }
        on(id, v)?;
        Ok(true)
    })
}

/// Sorts `docs` by doc ref and merges the entries of one doc ref (several
/// terms of a prefix) with `merge`. Postings of one term already come in
/// doc ref order, so the sort only runs for a prefix with several terms.
fn sort_and_merge<T>(docs: &mut Postings<T>, merge: impl Fn(&mut T, T)) {
    if docs.windows(2).all(|w| w[0].0 < w[1].0) {
        return;
    }
    docs.sort_by(|a, b| a.0.cmp(&b.0));
    let mut out: Postings<T> = Vec::with_capacity(docs.len());
    for (id, v) in docs.drain(..) {
        match out.last_mut() {
            Some((last, acc)) if *last == id => merge(acc, v),
            _ => out.push((id, v)),
        }
    }
    *docs = out;
}

/// `doc ref -> positions` of one slot.
fn slot_positions<S: SearchSource + ?Sized>(
    src: &S,
    collection: &str,
    field: &str,
    slot: &Slot,
    terms: &mut BTreeSet<String>,
) -> Result<Postings<Vec<u32>>, NookError> {
    let mut docs: Postings<Vec<u32>> = Vec::new();
    walk_slot(src, collection, field, slot, terms, &mut |id, v| {
        docs.push((id.to_vec(), decode_positions(v)?));
        Ok(())
    })?;
    // Several terms of one document: merge their positions.
    sort_and_merge(&mut docs, Extend::extend);
    if slot.prefix {
        for (_, positions) in &mut docs {
            positions.sort_unstable();
            positions.dedup();
        }
    }
    Ok(docs)
}

/// `doc ref -> occurrences` of `clause` in `field` (documents where it
/// occurs at least once), and the terms read.
fn clause_in_field<S: SearchSource + ?Sized>(
    src: &S,
    collection: &str,
    field: &str,
    clause: &Clause,
) -> Result<(Postings<u32>, BTreeSet<String>), NookError> {
    let count = |n: usize| u32::try_from(n).unwrap_or(u32::MAX);
    let mut terms = BTreeSet::new();
    if let [slot] = clause.slots.as_slice() {
        // A term or a prefix: only the number of positions matters. The
        // terms of a prefix never share a position in one document, so
        // their counts add up.
        let mut docs: Postings<usize> = Vec::new();
        walk_slot(src, collection, field, slot, &mut terms, &mut |id, v| {
            docs.push((id.to_vec(), count_positions(v)?));
            Ok(())
        })?;
        sort_and_merge(&mut docs, |acc, more| *acc = acc.saturating_add(more));
        let out = docs
            .into_iter()
            .filter(|(_, n)| *n > 0)
            .map(|(id, n)| (id, count(n)))
            .collect();
        return Ok((out, terms));
    }
    let mut slots = Vec::with_capacity(clause.slots.len());
    for slot in &clause.slots {
        slots.push(slot_positions(src, collection, field, slot, &mut terms)?);
    }
    let Some((first, rest)) = slots.split_first() else {
        return Ok((Vec::new(), terms));
    };
    let mut out = Vec::new();
    for (id, starts) in first {
        let others: Option<Vec<&Vec<u32>>> = rest
            .iter()
            .map(|s| {
                s.binary_search_by(|(i, _)| i.as_slice().cmp(id))
                    .ok()
                    .map(|j| &s[j].1)
            })
            .collect();
        let Some(others) = others else { continue };
        let tf = starts
            .iter()
            .filter(|&&p| {
                others.iter().zip(1u32..).all(|(ps, i)| {
                    p.checked_add(i)
                        .is_some_and(|want| ps.binary_search(&want).is_ok())
                })
            })
            .count();
        if tf > 0 {
            out.push((id.clone(), count(tf)));
        }
    }
    Ok((out, terms))
}

/// The inverse document frequency part of BM25.
#[allow(clippy::cast_precision_loss)]
fn idf(df: usize, n: u64) -> f64 {
    let n = (n as f64).max(df as f64);
    let df = df as f64;
    ((n - df + 0.5) / (df + 0.5)).ln_1p()
}

/// Okapi BM25 weight of one term occurrence count, given its `idf`.
fn bm25_idf(idf: f64, tf: u32, dl: u32, avgdl: f64) -> f64 {
    let tf = f64::from(tf);
    let norm = 1.0 - B + B * f64::from(dl) / avgdl;
    idf * tf * (K1 + 1.0) / K1.mul_add(norm, tf)
}

/// Okapi BM25 weight of one term occurrence count.
#[cfg(test)]
fn bm25(tf: u32, df: usize, n: u64, dl: u32, avgdl: f64) -> f64 {
    bm25_idf(idf(df, n), tf, dl, avgdl)
}

/// Sorted union of the doc refs of `a` and `b`.
fn union<'a>(a: &[&'a [u8]], b: &'a Postings<u32>) -> Vec<&'a [u8]> {
    let mut out = Vec::with_capacity(a.len().max(b.len()));
    let (mut i, mut j) = (0, 0);
    while i < a.len() && j < b.len() {
        match a[i].cmp(b[j].0.as_slice()) {
            std::cmp::Ordering::Less => {
                out.push(a[i]);
                i += 1;
            }
            std::cmp::Ordering::Greater => {
                out.push(b[j].0.as_slice());
                j += 1;
            }
            std::cmp::Ordering::Equal => {
                out.push(a[i]);
                i += 1;
                j += 1;
            }
        }
    }
    out.extend_from_slice(&a[i..]);
    out.extend(b[j..].iter().map(|(id, _)| id.as_slice()));
    out
}

/// The elements of sorted `a` that are (`keep == true`) or are not in
/// sorted `b`.
fn filter_sorted<'a>(a: Vec<&'a [u8]>, b: &[&[u8]], keep: bool) -> Vec<&'a [u8]> {
    let mut j = 0;
    a.into_iter()
        .filter(|x| {
            while j < b.len() && b[j] < *x {
                j += 1;
            }
            (j < b.len() && b[j] == *x) == keep
        })
        .collect()
}

/// A score with a total order (scores are finite).
#[derive(Debug, Clone, Copy, PartialEq)]
struct Score(f64);

impl Eq for Score {}

impl PartialOrd for Score {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for Score {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.0.total_cmp(&other.0)
    }
}

/// A scored candidate in the result heap: the greatest is the best (the
/// highest score, then the smallest id).
#[derive(Debug, PartialEq, Eq)]
struct Scored {
    score: Score,
    id: Vec<u8>,
}

impl PartialOrd for Scored {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for Scored {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.score
            .cmp(&other.score)
            .then_with(|| other.id.cmp(&self.id))
    }
}

/// The candidates of a search, handed out best first by [`Self::next`].
///
/// Every candidate gets an upper bound of its score from the postings
/// alone: BM25 only falls as the document grows, and a document holds at
/// least as many terms as a clause occurs in it, so the score computed
/// with that length is at least the real one. The real score needs the
/// document's length, one read per field. Candidates are scored in order
/// of their bounds, and a scored candidate is handed out once no unscored
/// candidate could beat it. A search that wants the 20 best documents
/// thus reads the lengths of the few candidates that could be among them,
/// not of every match.
pub(crate) struct Ranking {
    collection: String,
    fields: Vec<String>,
    /// Per positive clause and field: its idf.
    idf: Vec<f64>,
    /// Per field: the average length.
    avgdl: Vec<f64>,
    /// Positive clauses (stride of `tfs` per field).
    clauses: usize,
    /// Candidate doc refs, sorted.
    refs: Vec<Vec<u8>>,
    /// Per candidate, per field, per positive clause: the occurrence count
    /// (0 when the clause does not occur in that field).
    tfs: Vec<u32>,
    /// Unscored candidates by upper bound (index into `refs`).
    pending: BinaryHeap<(Score, std::cmp::Reverse<usize>)>,
    /// Scored candidates not handed out yet.
    ready: BinaryHeap<Scored>,
    /// Set once a real score exceeded its bound (lengths that disagree with
    /// the postings): every remaining candidate is then scored before the
    /// next one is handed out, so the order stays exact.
    exhaustive: bool,
}

impl Ranking {
    /// Number of candidates (documents matching the query).
    pub(crate) fn candidates(&self) -> usize {
        self.refs.len()
    }

    fn tf(&self, cand: usize, field: usize, clause: usize) -> u32 {
        self.tfs[(cand * self.fields.len() + field) * self.clauses + clause]
    }

    /// The score of candidate `cand` with the length of each field given by
    /// `dl(field)`. Summed in a fixed order (field, then clause), so a
    /// bound and a real score add up their terms alike.
    fn score_with(
        &self,
        cand: usize,
        mut dl: impl FnMut(usize) -> Result<u32, NookError>,
    ) -> Result<f64, NookError> {
        let mut score = 0.0;
        for fi in 0..self.fields.len() {
            let mut len = None;
            for ci in 0..self.clauses {
                let tf = self.tf(cand, fi, ci);
                if tf == 0 {
                    continue;
                }
                let len = match len {
                    Some(l) => l,
                    None => *len.insert(dl(fi)?),
                };
                score += bm25_idf(
                    self.idf[ci * self.fields.len() + fi],
                    tf,
                    len,
                    self.avgdl[fi],
                );
            }
        }
        Ok(score)
    }

    /// Scores candidate `cand` with its real document lengths and moves it
    /// to the ready heap.
    fn score<S: SearchSource + ?Sized>(
        &mut self,
        src: &S,
        cand: usize,
        bound: f64,
    ) -> Result<(), NookError> {
        let doc_ref = &self.refs[cand];
        let mut doc_id: Option<Vec<u8>> = None;
        let score = self.score_with(cand, |fi| {
            let (len, id) = read_doc(src, &self.collection, &self.fields[fi], doc_ref)?
                .unwrap_or_else(|| (0, doc_ref.clone()));
            doc_id.get_or_insert(id);
            Ok(len)
        })?;
        let id = doc_id.unwrap_or_else(|| doc_ref.clone());
        if score > bound {
            self.exhaustive = true;
        }
        self.ready.push(Scored {
            score: Score(score),
            id,
        });
        Ok(())
    }

    /// The next best candidate, or `None` when every one was handed out.
    ///
    /// # Errors
    ///
    /// Storage or corruption errors.
    pub(crate) fn next<S: SearchSource + ?Sized>(
        &mut self,
        src: &S,
    ) -> Result<Option<RankedDoc>, NookError> {
        loop {
            let bound = self.pending.peek().map(|(b, _)| b.0);
            let emit = match (self.ready.peek(), bound) {
                (None, None) => return Ok(None),
                (Some(_), None) => true,
                // Strictly better than any bound: a tie could still go to
                // an unscored candidate with a smaller id.
                (Some(top), Some(b)) => !self.exhaustive && top.score.0 > b,
                (None, Some(_)) => false,
            };
            if emit {
                return Ok(self.ready.pop().map(|s| RankedDoc {
                    id: s.id,
                    score: s.score.0,
                }));
            }
            if let Some((b, std::cmp::Reverse(cand))) = self.pending.pop() {
                self.score(src, cand, b.0)?;
            }
        }
    }
}

/// The candidates of `query` given its `hits` (per clause, per field):
/// documents in some field for every positive clause and in no field for
/// any excluded one, sorted.
fn candidates<'h>(query: &Query, hits: &'h [Vec<Postings<u32>>]) -> Vec<&'h [u8]> {
    let in_any_field = |per_field: &'h Vec<Postings<u32>>| {
        per_field.iter().fold(Vec::new(), |acc, m| union(&acc, m))
    };
    let mut candidates: Option<Vec<&[u8]>> = None;
    for (clause, per_field) in query.clauses.iter().zip(hits) {
        if !clause.negated {
            let docs = in_any_field(per_field);
            candidates = Some(match candidates {
                None => docs,
                Some(c) => filter_sorted(c, &docs, true),
            });
        }
    }
    let mut candidates = candidates.unwrap_or_default();
    for (clause, per_field) in query.clauses.iter().zip(hits) {
        if clause.negated {
            candidates = filter_sorted(candidates, &in_any_field(per_field), false);
        }
    }
    candidates
}

/// The occurrence counts of every candidate, per field and positive
/// clause (the layout of [`Ranking::tfs`]), read by walking each sorted
/// posting list alongside the sorted candidates.
fn occurrences(
    candidates: &[&[u8]],
    positive: &[&Vec<Postings<u32>>],
    n_fields: usize,
) -> Vec<u32> {
    let n_clauses = positive.len();
    let mut tfs = vec![0u32; candidates.len() * n_fields * n_clauses];
    for (ci, per_field) in positive.iter().enumerate() {
        for (fi, docs) in per_field.iter().enumerate() {
            let mut j = 0;
            for (cand, doc_ref) in candidates.iter().enumerate() {
                while j < docs.len() && docs[j].0.as_slice() < *doc_ref {
                    j += 1;
                }
                if j < docs.len() && docs[j].0.as_slice() == *doc_ref {
                    tfs[(cand * n_fields + fi) * n_clauses + ci] = docs[j].1;
                }
            }
        }
    }
    tfs
}

/// Every document matching `query` in `fields`, ready to be handed out best
/// first ([`Ranking::next`]), with how each clause was evaluated.
///
/// # Errors
///
/// Storage or corruption errors.
pub(crate) fn rank_lazily<S: SearchSource + ?Sized>(
    src: &S,
    collection: &str,
    query: &Query,
    fields: &[String],
) -> Result<(Ranking, Vec<ClausePlan>), NookError> {
    // Per clause, per field: doc ref -> tf, sorted by doc ref.
    let mut hits: Vec<Vec<Postings<u32>>> = Vec::with_capacity(query.clauses.len());
    let mut plans = Vec::with_capacity(query.clauses.len());
    for clause in &query.clauses {
        let mut per_field = Vec::with_capacity(fields.len());
        let mut plan = ClausePlan {
            clause: clause.display(),
            negated: clause.negated,
            fields: Vec::with_capacity(fields.len()),
        };
        for field in fields {
            let (docs, terms) = clause_in_field(src, collection, field, clause)?;
            plan.fields.push(FieldTerms {
                field: field.clone(),
                terms: terms.into_iter().collect(),
                docs: docs.len(),
            });
            per_field.push(docs);
        }
        hits.push(per_field);
        plans.push(plan);
    }

    let candidates = candidates(query, &hits);
    let positive: Vec<&Vec<Postings<u32>>> = query
        .clauses
        .iter()
        .zip(&hits)
        .filter(|(c, _)| !c.negated)
        .map(|(_, h)| h)
        .collect();
    let stats = fields
        .iter()
        .map(|f| read_stats(src, collection, f))
        .collect::<Result<Vec<_>, _>>()?;
    let avgdl = stats
        .iter()
        .map(|st| {
            #[allow(clippy::cast_precision_loss)]
            if st.docs == 0 || st.total_len == 0 {
                1.0
            } else {
                st.total_len as f64 / st.docs as f64
            }
        })
        .collect();
    let mut idfs = Vec::with_capacity(positive.len() * fields.len());
    for per_field in &positive {
        for (fi, docs) in per_field.iter().enumerate() {
            idfs.push(idf(docs.len(), stats[fi].docs));
        }
    }

    let (n_fields, n_clauses) = (fields.len(), positive.len());
    let tfs = occurrences(&candidates, &positive, n_fields);
    let mut ranking = Ranking {
        collection: collection.to_string(),
        fields: fields.to_vec(),
        idf: idfs,
        avgdl,
        clauses: n_clauses,
        refs: candidates.iter().map(|r| r.to_vec()).collect(),
        tfs,
        pending: BinaryHeap::new(),
        ready: BinaryHeap::new(),
        exhaustive: false,
    };
    let mut pending = Vec::with_capacity(ranking.refs.len());
    for cand in 0..ranking.refs.len() {
        // A field holds at least as many terms as any clause occurs in it.
        let bound = ranking.score_with(cand, |fi| {
            Ok((0..n_clauses)
                .map(|ci| ranking.tf(cand, fi, ci))
                .max()
                .unwrap_or(0))
        })?;
        pending.push((Score(bound), std::cmp::Reverse(cand)));
    }
    ranking.pending = BinaryHeap::from(pending);
    Ok((ranking, plans))
}

#[cfg(test)]
mod tests {
    use super::*;
    /// The ranking as it was before candidates were scored lazily: every
    /// candidate scored, then all of them sorted. The oracle of the
    /// properties below.
    mod reference {
        use std::collections::{BTreeMap, BTreeSet};

        use super::super::*;
        use crate::search::read_doc;

        /// `doc id -> positions` of one slot, and the stored terms read.
        type SlotPostings = (BTreeMap<Vec<u8>, Vec<u32>>, BTreeSet<String>);

        fn slot_postings<S: SearchSource + ?Sized>(
            src: &S,
            collection: &str,
            field: &str,
            slot: &Slot,
        ) -> Result<SlotPostings, NookError> {
            let (lo, hi) = if slot.prefix {
                prefix_range(collection, field, &slot.term)
            } else {
                term_range(collection, field, &slot.term)
            };
            let skip = base(TAG_POSTING, collection, field).len();
            let corrupt = || NookError::Corruption {
                msg: "malformed full-text posting key".to_string(),
            };
            let mut docs: BTreeMap<Vec<u8>, Vec<u32>> = BTreeMap::new();
            let mut terms = BTreeSet::new();
            let mut entries = Vec::new();
            src.search_visit(&lo, &hi, &mut |k, v| {
                entries.push((k.to_vec(), v.to_vec()));
                Ok(true)
            })?;
            for (k, v) in entries {
                let (term, id) = k.get(skip..).and_then(split_posting).ok_or_else(corrupt)?;
                let positions = decode_positions(&v)?;
                docs.entry(id.to_vec()).or_default().extend(positions);
                if !terms.iter().any(|t: &String| t.as_bytes() == term) {
                    terms.insert(String::from_utf8(term.to_vec()).map_err(|_| corrupt())?);
                }
            }
            if slot.prefix {
                // Several terms of one document: merge their positions.
                for positions in docs.values_mut() {
                    positions.sort_unstable();
                    positions.dedup();
                }
            }
            Ok((docs, terms))
        }

        /// `doc id -> occurrences` of a clause in one field, and the terms read.
        type ClauseHits = (BTreeMap<Vec<u8>, u32>, BTreeSet<String>);

        /// `doc id -> occurrences` of `clause` in `field`, and the terms read.
        fn clause_in_field<S: SearchSource + ?Sized>(
            src: &S,
            collection: &str,
            field: &str,
            clause: &Clause,
        ) -> Result<ClauseHits, NookError> {
            let mut slots = Vec::with_capacity(clause.slots.len());
            let mut terms = BTreeSet::new();
            for slot in &clause.slots {
                let (docs, t) = slot_postings(src, collection, field, slot)?;
                terms.extend(t);
                slots.push(docs);
            }
            let count = |n: usize| u32::try_from(n).unwrap_or(u32::MAX);
            let Some((first, rest)) = slots.split_first() else {
                return Ok((BTreeMap::new(), terms));
            };
            let mut out = BTreeMap::new();
            for (id, starts) in first {
                let others: Option<Vec<&Vec<u32>>> = rest.iter().map(|s| s.get(id)).collect();
                let Some(others) = others else { continue };
                let tf = if others.is_empty() {
                    starts.len()
                } else {
                    starts
                        .iter()
                        .filter(|&&p| {
                            others.iter().zip(1u32..).all(|(ps, i)| {
                                p.checked_add(i)
                                    .is_some_and(|want| ps.binary_search(&want).is_ok())
                            })
                        })
                        .count()
                };
                if tf > 0 {
                    out.insert(id.clone(), count(tf));
                }
            }
            Ok((out, terms))
        }

        /// Okapi BM25 weight of one term occurrence count.
        #[allow(clippy::cast_precision_loss)]
        fn bm25(tf: u32, df: usize, n: u64, dl: u32, avgdl: f64) -> f64 {
            let n = (n as f64).max(df as f64);
            let df = df as f64;
            let idf = ((n - df + 0.5) / (df + 0.5)).ln_1p();
            let tf = f64::from(tf);
            let norm = 1.0 - B + B * f64::from(dl) / avgdl;
            idf * tf * (K1 + 1.0) / K1.mul_add(norm, tf)
        }

        /// Every document matching `query` in `fields`, best first, with how each
        /// clause was evaluated.
        ///
        /// # Errors
        ///
        /// Storage or corruption errors.
        pub(super) fn rank<S: SearchSource + ?Sized>(
            src: &S,
            collection: &str,
            query: &Query,
            fields: &[String],
        ) -> Result<(Vec<RankedDoc>, Vec<ClausePlan>), NookError> {
            // Per clause, per field: doc -> tf.
            let mut hits: Vec<Vec<BTreeMap<Vec<u8>, u32>>> =
                Vec::with_capacity(query.clauses.len());
            let mut plans = Vec::with_capacity(query.clauses.len());
            for clause in &query.clauses {
                let mut per_field = Vec::with_capacity(fields.len());
                let mut plan = ClausePlan {
                    clause: clause.display(),
                    negated: clause.negated,
                    fields: Vec::with_capacity(fields.len()),
                };
                for field in fields {
                    let (docs, terms) = clause_in_field(src, collection, field, clause)?;
                    plan.fields.push(FieldTerms {
                        field: field.clone(),
                        terms: terms.into_iter().collect(),
                        docs: docs.len(),
                    });
                    per_field.push(docs);
                }
                hits.push(per_field);
                plans.push(plan);
            }

            // Candidates: in some field for every positive clause, in no field for
            // any excluded one.
            let mut candidates: Option<BTreeSet<Vec<u8>>> = None;
            for (clause, per_field) in query.clauses.iter().zip(&hits) {
                if clause.negated {
                    continue;
                }
                let docs: BTreeSet<Vec<u8>> =
                    per_field.iter().flat_map(|m| m.keys().cloned()).collect();
                candidates = Some(match candidates {
                    None => docs,
                    Some(c) => c.intersection(&docs).cloned().collect(),
                });
            }
            let mut candidates = candidates.unwrap_or_default();
            for (clause, per_field) in query.clauses.iter().zip(&hits) {
                if clause.negated {
                    for m in per_field {
                        for id in m.keys() {
                            candidates.remove(id);
                        }
                    }
                }
            }

            let mut ranked = Vec::with_capacity(candidates.len());
            let stats = fields
                .iter()
                .map(|f| read_stats(src, collection, f))
                .collect::<Result<Vec<_>, _>>()?;
            // Candidates are keyed by the bytes postings end with: the id, or the
            // token on an encrypted database. The document length record gives the
            // id back.
            for doc_ref in candidates {
                let mut score = 0.0;
                let mut doc_id: Option<Vec<u8>> = None;
                for (fi, field) in fields.iter().enumerate() {
                    let st = stats[fi];
                    let mut dl = None;
                    for (clause, per_field) in query.clauses.iter().zip(&hits) {
                        if clause.negated {
                            continue;
                        }
                        let Some(&tf) = per_field[fi].get(&doc_ref) else {
                            continue;
                        };
                        let dl = if let Some(dl) = dl {
                            dl
                        } else {
                            let (len, id) = read_doc(src, collection, field, &doc_ref)?
                                .unwrap_or_else(|| (0, doc_ref.clone()));
                            doc_id.get_or_insert(id);
                            *dl.insert(len)
                        };
                        #[allow(clippy::cast_precision_loss)]
                        let avgdl = if st.docs == 0 || st.total_len == 0 {
                            1.0
                        } else {
                            st.total_len as f64 / st.docs as f64
                        };
                        score += bm25(tf, per_field[fi].len(), st.docs, dl, avgdl);
                    }
                }
                let id = doc_id.unwrap_or(doc_ref);
                ranked.push(RankedDoc { id, score });
            }
            ranked.sort_by(|a, b| b.score.total_cmp(&a.score).then_with(|| a.id.cmp(&b.id)));
            Ok((ranked, plans))
        }
    }

    use crate::collection::Collection;
    use crate::database::Database;
    use crate::schema::ir::SchemaIr;
    use proptest::prelude::*;
    use serde_json::json;

    const VOCAB: [&str; 7] = ["alpha", "alps", "al", "beta", "gamma", "delta", "bet"];

    fn words() -> impl Strategy<Value = String> {
        proptest::collection::vec(0..VOCAB.len(), 0..8)
            .prop_map(|ws| ws.iter().map(|&w| VOCAB[w]).collect::<Vec<_>>().join(" "))
    }

    /// One clause of a query: a term, a prefix or a two-word phrase,
    /// possibly excluded.
    fn clause() -> impl Strategy<Value = String> {
        (
            0..VOCAB.len(),
            0..VOCAB.len(),
            0..4u8,
            proptest::bool::weighted(0.2),
        )
            .prop_map(|(a, b, kind, neg)| {
                let body = match kind {
                    0 | 1 => VOCAB[a].to_string(),
                    2 => format!("{}*", &VOCAB[a][..2]),
                    _ => format!("\"{} {}\"", VOCAB[a], VOCAB[b]),
                };
                if neg {
                    format!("-{body}")
                } else {
                    body
                }
            })
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(64))]

        /// Handing candidates out lazily, best bound first, gives exactly
        /// the scores and order of scoring every candidate and sorting.
        #[test]
        fn lazy_ranking_equals_full_scoring(
            docs in proptest::collection::vec((words(), words()), 0..40),
            deleted in proptest::collection::vec(proptest::bool::weighted(0.2), 40),
            clauses in proptest::collection::vec(clause(), 1..4),
            encrypted in proptest::bool::weighted(0.3),
        ) {
            let schema = SchemaIr::compile(r#"{"n":{"idField":"id","fields":[
                {"name":"id","type":"id"},
                {"name":"title","type":"string","searchable":true,"plaintext":true},
                {"name":"body","type":"string","searchable":true,"plaintext":true,"optional":true}]}}"#)
                .unwrap();
            let key = crate::EncryptionKey::from_bytes(&[3; 32]).unwrap();
            let db = Database::open_in_memory_with_key(encrypted.then_some(&key)).unwrap();
            crate::index::sync_indexes(&db, &schema).unwrap();
            let c = Collection::new(&db, &schema, "n").unwrap();
            for (i, (title, body)) in docs.iter().enumerate() {
                let doc = if body.is_empty() {
                    json!({"id": format!("d{i:02}"), "title": title})
                } else {
                    json!({"id": format!("d{i:02}"), "title": title, "body": body})
                };
                c.insert(&doc).unwrap();
            }
            for (i, _) in docs.iter().enumerate().filter(|(i, _)| deleted[*i]) {
                c.delete(&json!({"id": format!("d{i:02}")})).unwrap();
            }
            let query = Query::parse(&clauses.join(" "));
            for fields in [vec!["title".to_string(), "body".to_string()], vec!["body".to_string()]] {
                let (want, want_plans) = db
                    .read(|tx| reference::rank(tx, "n", &query, &fields))
                    .unwrap();
                let (got, got_plans, candidates) = db
                    .read(|tx| {
                        let (mut ranking, plans) = rank_lazily(tx, "n", &query, &fields)?;
                        let mut out = Vec::new();
                        while let Some(r) = ranking.next(tx)? {
                            out.push(r);
                        }
                        Ok((out, plans, ranking.candidates()))
                    })
                    .unwrap();
                prop_assert_eq!(candidates, want.len());
                prop_assert_eq!(&got_plans, &want_plans);
                prop_assert_eq!(got.len(), want.len());
                for (g, w) in got.iter().zip(&want) {
                    prop_assert_eq!(&g.id, &w.id);
                    prop_assert_eq!(g.score.to_bits(), w.score.to_bits());
                }
                // The first k handed out are the k best, for every k.
                for k in [1, 3, 10] {
                    let first = db
                        .read(|tx| {
                            let (mut ranking, _) = rank_lazily(tx, "n", &query, &fields)?;
                            let mut out = Vec::new();
                            while out.len() < k {
                                match ranking.next(tx)? {
                                    Some(r) => out.push(r.id),
                                    None => break,
                                }
                            }
                            Ok(out)
                        })
                        .unwrap();
                    let best: Vec<Vec<u8>> = want.iter().take(k).map(|r| r.id.clone()).collect();
                    prop_assert_eq!(first, best);
                }
            }
        }
    }

    #[test]
    fn counting_positions_agrees_with_decoding_them() {
        for bytes in [
            &[][..],
            &[0],
            &[0, 1, 2],
            &[0x85, 0x01, 0x03],
            &[0x80],
            &[0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0x01],
            &[0xFF, 0xFF, 0xFF, 0xFF, 0x0F, 0xFF, 0xFF, 0xFF, 0xFF, 0x0F],
        ] {
            match (decode_positions(bytes), count_positions(bytes)) {
                (Ok(ps), Ok(n)) => assert_eq!(ps.len(), n, "{bytes:?}"),
                (Err(_), Err(_)) => {}
                (a, b) => panic!("{bytes:?}: {a:?} vs {b:?}"),
            }
        }
    }

    #[test]
    fn options_parse_and_reject_typos() {
        let o = SearchOptions::parse(Some(
            r#"{"limit":5,"offset":2,"filter":{"done":false},"fields":["body"]}"#,
        ))
        .unwrap();
        assert_eq!(o.limit, Some(5));
        assert_eq!(o.offset, 2);
        assert_eq!(o.fields.as_deref(), Some(&["body".to_string()][..]));
        assert_eq!(
            SearchOptions::parse(None).unwrap(),
            SearchOptions::default()
        );
        for bad in [
            r#"{"limt":5}"#,
            r#"{"limit":-1}"#,
            r#"{"filter":[]}"#,
            r#"{"fields":"body"}"#,
            r#"{"query":"x"}"#,
            "[]",
            "{",
        ] {
            let e = SearchOptions::parse(Some(bad)).unwrap_err();
            assert_eq!(e.kind(), crate::error::NookErrorKind::InvalidArg, "{bad}");
        }
        let (q, o) = SearchOptions::parse_live(Some(r#"{"query":"nook*","limit":3}"#)).unwrap();
        assert_eq!((q.as_str(), o.limit), ("nook*", Some(3)));
        assert!(SearchOptions::parse_live(Some("{}")).is_err());
    }

    #[test]
    fn bm25_prefers_rarer_terms_more_occurrences_and_shorter_documents() {
        let base = bm25(1, 10, 100, 10, 10.0);
        assert!(bm25(1, 2, 100, 10, 10.0) > base, "rarer term");
        assert!(bm25(3, 10, 100, 10, 10.0) > base, "more occurrences");
        assert!(bm25(1, 10, 100, 5, 10.0) > base, "shorter document");
        assert!(bm25(1, 100, 100, 10, 10.0) > 0.0, "never negative");
        assert!(
            bm25(1, 5, 2, 10, 10.0).is_finite(),
            "stale statistics stay finite"
        );
    }
}
