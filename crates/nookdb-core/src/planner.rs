//! Query planning: decides how `find` / `count` read their candidates.
//!
//! The planner looks at the top-level conjunction of a filter: its
//! top-level field conditions plus the members of any `$and`, flattened.
//! `$or` (with more than one branch) is never served by an index; it is
//! checked per document.
//!
//! 1. Equality on the id field is a point read (`id`).
//! 2. Each index is matched against the conjunction: its leading fields
//!    that have an exact equality form an equality prefix, and the next
//!    field may add `$in` (`in`), a range (`range`) or `$startsWith`
//!    (`prefix`). An index with only an equality prefix is `eq`.
//! 3. A single-key sort on field `K` is served by an index whose fields are
//!    `E ++ [K]` with every field of `E` equality-constrained. The index is
//!    then read in order and the read stops after `offset + limit`
//!    matches. Such an index is preferred over other indexes when `limit`
//!    is set, unless another index pins the result to one document
//!    (unique, every field equal). With no other constraint the whole
//!    index is walked (`ordered`).
//! 4. Otherwise walk the collection (`scan`), seeking past a direct id
//!    `$gt` bound when storage preserves id order.
//!
//! Candidates are always re-checked against the full filter. When every
//! clause is implemented exactly by the scanned key ranges the plan has no
//! residual filter, and `count` counts index entries without reading
//! documents.
//!
//! On an encrypted database a field stored hashed (see
//! [`crate::index::engine`]) serves only equality and `$in`: a range,
//! `$startsWith` or sort on it ends the index's usable prefix, and the rest
//! of the filter is checked per document.
use std::collections::BTreeMap;

use serde_json::{Map, Value};

use crate::crypto::Keyring;
use crate::filter::is_operator_object;
use crate::index::engine::{
    encode_index_value, escape_into, index_prefix, is_hashed, prefix_successor, stored_component,
    TAG_NUMBER, TAG_STRING,
};
use crate::query::{QueryOptions, SortDir};
use crate::schema::ir::{CollectionIr, IndexIr};

/// How a query reads its candidates. Stable names, reported by `explain`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlanKind {
    /// One document read by its id.
    Id,
    /// Index entries equal to one value (or one value per leading field of
    /// a composite index).
    Eq,
    /// Index entries equal to any of several values (`$in`).
    In,
    /// Index entries in a value range (`$gt` / `$gte` / `$lt` / `$lte`).
    Range,
    /// Index entries whose string value starts with a prefix
    /// (`$startsWith`).
    Prefix,
    /// The whole index, read in order to serve a sort.
    Ordered,
    /// Every document of the collection.
    Scan,
}

impl PlanKind {
    /// The name reported by `explain`.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Id => "id",
            Self::Eq => "eq",
            Self::In => "in",
            Self::Range => "range",
            Self::Prefix => "prefix",
            Self::Ordered => "ordered",
            Self::Scan => "scan",
        }
    }
}

/// Where a plan's candidates come from.
pub(crate) enum Access<'a> {
    /// Point read of the document with this id.
    Id(&'a str),
    /// Index entries in `ranges` (ascending, disjoint).
    Index {
        index: &'a IndexIr,
        ranges: Vec<(Vec<u8>, Vec<u8>)>,
        /// Set when the entries are read in sort order: the direction and
        /// the byte offset, within every key, of the sort field's
        /// component.
        order: Option<(SortDir, usize)>,
    },
    /// Walk in primary key order, optionally after an exclusive id.
    Scan(Option<&'a str>),
}

/// The chosen plan for one query.
pub(crate) struct Plan<'a> {
    pub access: Access<'a>,
    pub kind: PlanKind,
    /// `false` when the candidates are exactly the matching documents.
    pub residual: bool,
}

impl Plan<'_> {
    /// The index fields the plan reads, if it reads an index.
    pub const fn index(&self) -> Option<&IndexIr> {
        match &self.access {
            Access::Index { index, .. } => Some(index),
            _ => None,
        }
    }

    /// `true` when candidates arrive in the requested sort order.
    pub const fn sorted_by_index(&self) -> bool {
        matches!(self.access, Access::Index { order: Some(_), .. })
    }
}

/// The flattened top-level conjunction of a filter.
#[derive(Default)]
struct Conjunction<'v> {
    /// Field -> every condition on it, in filter order.
    fields: BTreeMap<&'v str, Vec<&'v Value>>,
    /// A clause no index can serve (`$or` with several branches).
    opaque: bool,
}

impl<'v> Conjunction<'v> {
    fn collect(&mut self, obj: &'v Map<String, Value>) {
        for (key, cond) in obj {
            match key.as_str() {
                "$and" => {
                    for sub in cond.as_array().into_iter().flatten() {
                        if let Some(o) = sub.as_object() {
                            self.collect(o);
                        }
                    }
                }
                "$or" => match cond.as_array().map(Vec::as_slice) {
                    Some([only]) if only.is_object() => {
                        if let Some(o) = only.as_object() {
                            self.collect(o);
                        }
                    }
                    _ => self.opaque = true,
                },
                field => self.fields.entry(field).or_default().push(cond),
            }
        }
    }
}

/// What the conditions on one field let an index do.
enum Constraint {
    /// Exactly this encoded component.
    Eq(Vec<u8>),
    /// Any of these encoded components (ascending, deduplicated).
    In(Vec<Vec<u8>>),
    /// Components in `[lo, hi)` (relative to the field's position).
    Range {
        lo: Vec<u8>,
        hi: Vec<u8>,
        /// Only `$startsWith` contributed.
        prefix_only: bool,
    },
}

/// A field's constraint and whether it implements the conditions exactly.
struct FieldConstraint {
    constraint: Option<Constraint>,
    exact: bool,
}

const fn is_scalar(v: &Value) -> bool {
    matches!(v, Value::String(_) | Value::Number(_) | Value::Bool(_))
}

fn constraint_of(conds: &[&Value]) -> FieldConstraint {
    let Some(first) = conds.first() else {
        return FieldConstraint {
            constraint: None,
            exact: true,
        };
    };
    let mut fc = single_constraint(first);
    if conds.len() > 1 {
        fc.exact = false;
    }
    fc
}

fn single_constraint(cond: &Value) -> FieldConstraint {
    if !is_operator_object(cond) {
        return if is_scalar(cond) {
            FieldConstraint {
                constraint: Some(Constraint::Eq(encode_index_value(cond))),
                exact: true,
            }
        } else {
            FieldConstraint {
                constraint: None,
                exact: false,
            }
        };
    }
    let Some(ops) = cond.as_object() else {
        return FieldConstraint {
            constraint: None,
            exact: false,
        };
    };
    let mut exact = true;
    let mut in_list: Option<Vec<Vec<u8>>> = None;
    let mut range: Option<(Vec<u8>, Vec<u8>)> = None;
    let mut tag: Option<u8> = None;
    let mut prefix_only = true;
    let mut contradictory = false;
    for (op, want) in ops {
        let (lo, hi, t) = match (op.as_str(), want) {
            ("$in", Value::Array(items)) if items.iter().all(is_scalar) => {
                let mut encs: Vec<Vec<u8>> = items.iter().map(encode_index_value).collect();
                encs.sort();
                encs.dedup();
                in_list = Some(encs);
                continue;
            }
            ("$gt" | "$gte" | "$lt" | "$lte", Value::Number(_) | Value::String(_)) => {
                prefix_only = false;
                let t = if want.is_number() {
                    TAG_NUMBER
                } else {
                    TAG_STRING
                };
                let e = encode_index_value(want);
                let after = prefix_successor(&e).unwrap_or_default();
                match op.as_str() {
                    "$gt" => (Some(after), None, t),
                    "$gte" => (Some(e), None, t),
                    "$lt" => (None, Some(e), t),
                    _ => (None, Some(after), t),
                }
            }
            ("$startsWith", Value::String(p)) => {
                let mut lo = vec![TAG_STRING];
                escape_into(p.as_bytes(), &mut lo);
                let hi = prefix_successor(&lo).unwrap_or_default();
                (Some(lo), Some(hi), TAG_STRING)
            }
            _ => {
                exact = false;
                continue;
            }
        };
        if tag.is_some_and(|prev| prev != t) {
            contradictory = true;
        }
        tag = Some(t);
        let (cur_lo, cur_hi) = range.get_or_insert_with(|| (vec![t], vec![t + 1]));
        if let Some(lo) = lo {
            if lo > *cur_lo {
                *cur_lo = lo;
            }
        }
        if let Some(hi) = hi {
            if hi < *cur_hi {
                *cur_hi = hi;
            }
        }
    }
    let constraint = match (in_list, range) {
        (Some(encs), range) => {
            if range.is_some() {
                exact = false;
            }
            Some(Constraint::In(encs))
        }
        (None, Some((lo, hi))) => {
            let (lo, hi) = if contradictory || lo >= hi {
                (lo.clone(), lo)
            } else {
                (lo, hi)
            };
            Some(Constraint::Range {
                lo,
                hi,
                prefix_only,
            })
        }
        (None, None) => None,
    };
    FieldConstraint { constraint, exact }
}

/// One index matched against the conjunction.
struct IndexPlan<'a> {
    index: &'a IndexIr,
    ranges: Vec<(Vec<u8>, Vec<u8>)>,
    kind: PlanKind,
    /// Number of leading fields with an equality constraint.
    eq_len: usize,
    /// Byte offset within the key of each field's component, for the
    /// fields up to and including the first non-equality one.
    offsets: Vec<usize>,
    /// Fields implemented exactly by `ranges`.
    exact_fields: Vec<&'a str>,
    /// Some field used by `ranges` is implemented only approximately.
    inexact: bool,
    /// `false` when the last field is stored hashed: its order is lost.
    sortable: bool,
}

impl IndexPlan<'_> {
    const fn usable(&self) -> bool {
        !matches!(self.kind, PlanKind::Ordered)
    }

    fn score(&self) -> usize {
        if self.kind == PlanKind::Eq && self.eq_len == self.index.fields.len() && self.index.unique
        {
            return usize::MAX;
        }
        self.eq_len * 10
            + match self.kind {
                PlanKind::In => 5,
                PlanKind::Range | PlanKind::Prefix => 3,
                _ => 0,
            }
    }

    /// `true` for a unique index with every field pinned by equality.
    fn pins_one(&self) -> bool {
        self.score() == usize::MAX
    }

    /// The byte offset of the sort field's component when this index can
    /// serve a single-key sort on `field`. Never for a hashed sort field
    /// (`sortable` is `false`).
    fn sort_offset(&self, field: &str) -> Option<usize> {
        let last = self.index.fields.len() - 1;
        (self.sortable && self.index.fields[last] == field && self.eq_len >= last)
            .then(|| self.offsets.get(last).copied())
            .flatten()
    }
}

fn plan_index<'a>(
    collection: &str,
    index: &'a IndexIr,
    conj: &Conjunction<'_>,
    crypto: Option<&Keyring>,
) -> IndexPlan<'a> {
    let mut prefix = index_prefix(collection, &index.fields);
    let mut plan = IndexPlan {
        index,
        ranges: Vec::new(),
        kind: PlanKind::Ordered,
        eq_len: 0,
        offsets: Vec::new(),
        exact_fields: Vec::new(),
        inexact: false,
        sortable: !is_hashed(crypto, index, index.fields.len() - 1),
    };
    for (i, field) in index.fields.iter().enumerate() {
        plan.offsets.push(prefix.len());
        let conds = conj
            .fields
            .get(field.as_str())
            .map_or(&[][..], Vec::as_slice);
        let mut fc = constraint_of(conds);
        if is_hashed(crypto, index, i) {
            // A keyed hash keeps equality only.
            fc.constraint = match fc.constraint {
                Some(Constraint::Eq(e)) => Some(Constraint::Eq(stored_component(
                    crypto, collection, index, i, e,
                ))),
                Some(Constraint::In(encs)) => {
                    let mut hashed: Vec<Vec<u8>> = encs
                        .into_iter()
                        .map(|e| stored_component(crypto, collection, index, i, e))
                        .collect();
                    hashed.sort();
                    hashed.dedup();
                    Some(Constraint::In(hashed))
                }
                Some(Constraint::Range { .. }) | None => None,
            };
        }
        let Some(constraint) = fc.constraint else {
            break;
        };
        if fc.exact {
            plan.exact_fields.push(field.as_str());
        } else {
            plan.inexact = true;
        }
        match constraint {
            Constraint::Eq(e) => {
                prefix.extend_from_slice(&e);
                plan.eq_len += 1;
                continue;
            }
            Constraint::In(encs) => {
                plan.kind = PlanKind::In;
                plan.ranges = encs
                    .iter()
                    .map(|e| {
                        let mut lo = prefix.clone();
                        lo.extend_from_slice(e);
                        let hi = prefix_successor(&lo).unwrap_or_default();
                        (lo, hi)
                    })
                    .collect();
            }
            Constraint::Range {
                lo,
                hi,
                prefix_only,
            } => {
                plan.kind = if prefix_only {
                    PlanKind::Prefix
                } else {
                    PlanKind::Range
                };
                let mut a = prefix.clone();
                a.extend_from_slice(&lo);
                let mut b = prefix.clone();
                b.extend_from_slice(&hi);
                plan.ranges = vec![(a, b)];
            }
        }
        return plan;
    }
    if plan.eq_len > 0 {
        plan.kind = PlanKind::Eq;
    }
    let hi = prefix_successor(&prefix).unwrap_or_default();
    plan.ranges = vec![(prefix, hi)];
    plan
}

/// Plans `filter` (already validated) with `opts` against `ir`. `crypto`
/// is the database's keys (`None` when it is not encrypted).
pub(crate) fn plan<'a>(
    collection: &str,
    ir: &'a CollectionIr,
    filter: &'a Value,
    opts: &QueryOptions,
    crypto: Option<&Keyring>,
) -> Plan<'a> {
    let mut conj = Conjunction::default();
    if let Some(obj) = filter.as_object() {
        conj.collect(obj);
    }
    let residual_without = |exact: &[&str], inexact: bool| {
        inexact || conj.opaque || conj.fields.keys().any(|f| !exact.contains(f))
    };

    if let Some(conds) = conj.fields.get(ir.id_field.as_str()) {
        if let Some(Value::String(id)) = conds.first().copied() {
            return Plan {
                access: Access::Id(id),
                kind: PlanKind::Id,
                residual: residual_without(&[ir.id_field.as_str()], conds.len() > 1),
            };
        }
    }

    // Distinct indexes only: a field list declared twice is one index.
    let mut plans: Vec<IndexPlan<'a>> = Vec::new();
    for index in &ir.indexes {
        if plans.iter().all(|p| p.index.fields != index.fields) {
            plans.push(plan_index(collection, index, &conj, crypto));
        }
    }

    let mut best: Option<&IndexPlan<'a>> = None;
    for p in plans.iter().filter(|p| p.usable()) {
        if best.is_none_or(|b| p.score() > b.score()) {
            best = Some(p);
        }
    }

    let sort = match opts.sort.as_slice() {
        [(field, dir)] => Some((field.as_str(), *dir)),
        _ => None,
    };
    let mut chosen: Option<(&IndexPlan<'a>, Option<(SortDir, usize)>)> = best.map(|b| (b, None));
    if let Some((field, dir)) = sort {
        let serves = |p: &IndexPlan<'a>| p.sort_offset(field).map(|off| (dir, off));
        if let Some(order) = best.and_then(serves) {
            chosen = best.map(|b| (b, Some(order)));
        } else if opts.limit.is_some() && !best.is_some_and(IndexPlan::pins_one) {
            let mut ordered: Option<(&IndexPlan<'a>, (SortDir, usize))> = None;
            for p in &plans {
                if let Some(order) = serves(p) {
                    if ordered.is_none_or(|(o, _)| p.score() > o.score()) {
                        ordered = Some((p, order));
                    }
                }
            }
            if let Some((p, order)) = ordered {
                chosen = Some((p, Some(order)));
            }
        }
    }

    match chosen {
        Some((p, order)) => Plan {
            access: Access::Index {
                index: p.index,
                ranges: p.ranges.clone(),
                order,
            },
            kind: p.kind,
            residual: residual_without(&p.exact_fields, p.inexact),
        },
        None => Plan {
            // A plain primary key is stored in the same byte order used
            // by string comparisons. Keep the residual for other bounds.
            access: Access::Scan(if crypto.is_none() {
                filter
                    .get(&ir.id_field)
                    .and_then(|id| id.get("$gt"))
                    .and_then(Value::as_str)
            } else {
                None
            }),
            kind: PlanKind::Scan,
            residual: residual_without(&[], false),
        },
    }
}
