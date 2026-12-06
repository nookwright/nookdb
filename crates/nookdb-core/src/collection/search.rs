//! Full-text search on a collection: [`Collection::search`] and friends.
//!
//! The ranking runs on the search table alone (see [`crate::search`]);
//! documents are read only for the results, in score order, and checked
//! against the optional filter there, so a search stops reading once
//! `offset + limit` results passed the filter.

use serde_json::Value;

use super::{json_array, parse_json, Collection, DocSource};
use crate::error::NookError;
use crate::filter::{matches, validate_filter};
use crate::search::exec::{rank_lazily, resolve_fields};
use crate::search::{Query, SearchOptions, SearchPlan, SearchSource};
use crate::storage::WriteTx;

/// One search result.
#[derive(Debug, Clone, PartialEq)]
pub struct SearchResult {
    /// The document.
    pub doc: Value,
    /// Its BM25 score: higher is a better match. Scores compare results of
    /// one search; they are not meaningful across searches.
    pub score: f64,
}

/// One result before it is handed out: the stored JSON text and the score.
struct RawHit {
    json: Vec<u8>,
    score: f64,
}

/// The JSON text of a score (always finite).
fn score_json(score: f64) -> String {
    serde_json::Number::from_f64(score).map_or_else(|| "0".to_string(), |n| n.to_string())
}

/// `[{"doc":…,"score":…},…]`.
fn hits_json(hits: &[RawHit]) -> Result<String, NookError> {
    let mut out = Vec::with_capacity(hits.iter().map(|h| h.json.len() + 32).sum::<usize>() + 2);
    out.push(b'[');
    for (i, h) in hits.iter().enumerate() {
        if i > 0 {
            out.push(b',');
        }
        out.extend_from_slice(b"{\"doc\":");
        out.extend_from_slice(&h.json);
        out.extend_from_slice(b",\"score\":");
        out.extend_from_slice(score_json(h.score).as_bytes());
        out.push(b'}');
    }
    out.push(b']');
    String::from_utf8(out).map_err(|_| NookError::Corruption {
        msg: "stored document is not UTF-8 JSON".to_string(),
    })
}

impl Collection<'_> {
    /// Runs a search against `src`.
    fn run_search<S: DocSource + SearchSource + ?Sized>(
        &self,
        src: &S,
        query: &str,
        opts: &SearchOptions,
    ) -> Result<(Vec<RawHit>, SearchPlan), NookError> {
        validate_filter(&opts.filter)?;
        let fields = resolve_fields(&self.name, self.ir, opts.fields.as_deref())?;
        let query = Query::parse(query);
        // Candidates are handed out best first, scored as they are needed:
        // the read stops once `offset + limit` results passed the filter.
        let (mut ranking, clauses) = rank_lazily(src, &self.name, &query, &fields)?;
        let filtered = opts.filter.as_object().is_some_and(|m| !m.is_empty());
        let mut hits = Vec::new();
        let mut examined = 0;
        let mut skipped = 0;
        if opts.limit != Some(0) {
            while let Some(r) = ranking.next(src)? {
                let Some(bytes) = src.get_doc(&self.name, &r.id)? else {
                    continue;
                };
                let json = self.owned_json(bytes)?;
                examined += 1;
                if filtered && !matches(&parse_json(&json)?, &opts.filter) {
                    continue;
                }
                if skipped < opts.offset {
                    skipped += 1;
                    continue;
                }
                hits.push(RawHit {
                    json,
                    score: r.score,
                });
                if opts.limit.is_some_and(|l| hits.len() >= l) {
                    break;
                }
            }
        }
        let plan = SearchPlan {
            fields,
            clauses,
            filtered,
            candidates: ranking.candidates(),
            examined,
            returned: hits.len(),
        };
        Ok((hits, plan))
    }

    fn search_from<S: DocSource + SearchSource + ?Sized>(
        &self,
        src: &S,
        query: &str,
        opts: &SearchOptions,
    ) -> Result<Vec<SearchResult>, NookError> {
        self.run_search(src, query, opts)?
            .0
            .into_iter()
            .map(|h| {
                Ok(SearchResult {
                    doc: parse_json(&h.json)?,
                    score: h.score,
                })
            })
            .collect()
    }

    /// Full-text search over the collection's searchable fields: the
    /// documents matching `query` (see [`crate::search::query`] for the
    /// syntax) and `opts.filter`, best match first (BM25; ties by id),
    /// after `opts.offset` and `opts.limit`.
    ///
    /// # Errors
    ///
    /// - `NookError::Schema` when the collection has no searchable field.
    /// - `NookError::InvalidArg` for an invalid filter or a field in
    ///   `opts.fields` that is not searchable.
    /// - Storage or corruption errors.
    pub fn search(
        &self,
        query: &str,
        opts: &SearchOptions,
    ) -> Result<Vec<SearchResult>, NookError> {
        self.db.read(|tx| self.search_from(tx, query, opts))
    }

    /// [`Self::search`] returning the results as JSON text:
    /// `[{"doc":{…},"score":1.5},…]`. Documents are copied from storage as
    /// they are unless the filter had to parse them.
    ///
    /// # Errors
    ///
    /// As [`Self::search`].
    pub fn search_json(&self, query: &str, opts: &SearchOptions) -> Result<String, NookError> {
        self.db
            .read(|tx| hits_json(&self.run_search(tx, query, opts)?.0))
    }

    /// [`Self::search`] evaluated against the uncommitted state of `tx`, so
    /// it sees the transaction's own writes.
    ///
    /// # Errors
    ///
    /// As [`Self::search`].
    pub fn search_in_tx(
        &self,
        tx: &WriteTx<'_>,
        query: &str,
        opts: &SearchOptions,
    ) -> Result<Vec<SearchResult>, NookError> {
        self.search_from(tx, query, opts)
    }

    /// [`Self::search_json`] evaluated against the uncommitted state of
    /// `tx`.
    ///
    /// # Errors
    ///
    /// As [`Self::search`].
    pub fn search_json_in_tx(
        &self,
        tx: &WriteTx<'_>,
        query: &str,
        opts: &SearchOptions,
    ) -> Result<String, NookError> {
        hits_json(&self.run_search(tx, query, opts)?.0)
    }

    /// Runs [`Self::search`] and reports how: the fields searched, the
    /// stored terms each clause read (the expansions of a prefix) and in
    /// how many documents it occurs, and how many documents matched, were
    /// read and were returned.
    ///
    /// # Errors
    ///
    /// As [`Self::search`].
    pub fn explain_search(
        &self,
        query: &str,
        opts: &SearchOptions,
    ) -> Result<SearchPlan, NookError> {
        self.db.read(|tx| Ok(self.run_search(tx, query, opts)?.1))
    }

    /// The value of a live search (`[{doc, score}, …]`) and the key it is
    /// compared by to decide whether it changed: the documents alone, in
    /// order. Scores move whenever any document of the collection changes
    /// (they depend on collection-wide statistics), so comparing them would
    /// re-emit every live search on every write.
    pub(crate) fn search_live(
        &self,
        query: &str,
        opts: &SearchOptions,
    ) -> Result<(String, String), NookError> {
        self.db.read(|tx| {
            let hits = self.run_search(tx, query, opts)?.0;
            let value = hits_json(&hits)?;
            let key = json_array(hits.into_iter().map(|h| h.json).collect())?;
            Ok((value, key))
        })
    }
}
