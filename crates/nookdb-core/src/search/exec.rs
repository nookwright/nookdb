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
use std::collections::{BTreeMap, BTreeSet};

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
const INCLUDE_UNSUPPORTED: &str = "search does not take 'include': read the related documents      with find or findOne on the ids of the hits";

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
    for (k, v) in src.search_range(&lo, &hi)? {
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
pub(crate) fn rank<S: SearchSource + ?Sized>(
    src: &S,
    collection: &str,
    query: &Query,
    fields: &[String],
) -> Result<(Vec<RankedDoc>, Vec<ClausePlan>), NookError> {
    // Per clause, per field: doc -> tf.
    let mut hits: Vec<Vec<BTreeMap<Vec<u8>, u32>>> = Vec::with_capacity(query.clauses.len());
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
        let docs: BTreeSet<Vec<u8>> = per_field.iter().flat_map(|m| m.keys().cloned()).collect();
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

#[cfg(test)]
mod tests {
    use super::*;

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
