//! Aggregation queries: `count`, `sum`, `avg`, `min` and `max`, optionally
//! per group of documents sharing the values of one or more fields.
//!
//! An aggregation reads the documents the planner selects for its filter,
//! exactly like `find`, but never hands documents to the caller: each one
//! is folded into its group's accumulators and dropped. Only the fields
//! the aggregation (and a residual filter) needs are decoded from a
//! document's stored JSON.
//!
//! When every field the aggregation reads is part of one index, and the
//! filter is either empty or implemented exactly by that index's key
//! ranges, the values come straight from the index keys and no document
//! is read at all (`indexOnly` in [`AggregateExplain`]).
//!
//! # Semantics
//!
//! - Missing and `null` values are skipped by every operator. A group key
//!   field that is missing or `null` puts the document in the `null` group.
//! - `count` counts documents. `sum` of no values is `0`; `avg`, `min` and
//!   `max` of no values are `null`.
//! - Integers are summed exactly; once a float is involved the sum is
//!   compensated (Neumaier), so it is as exact as an `f64` allows.
//! - Groups are ordered by their key ascending (numbers numerically,
//!   strings by code point, `null` last) unless `sort` says otherwise.
//! - Without `groupBy` the result is exactly one row, also for no matching
//!   document.
use std::borrow::Cow;
use std::cmp::Ordering;
use std::collections::HashMap;
use std::fmt;

use serde::de::{DeserializeSeed, IgnoredAny, MapAccess, Visitor};
use serde::Deserialize;
use serde_json::{Map, Number, Value};

use super::{Collection, DocSource};
use crate::crypto::Keyring;
use crate::error::NookError;
use crate::filter::{compare_same_type, matches, validate_filter};
use crate::index::engine::{
    component_len, encode_component, has_hashed, index_prefix, prefix_successor, TAG_BOOL,
    TAG_NULL, TAG_NUMBER, TAG_STRING,
};
use crate::planner::{self, Access, PlanKind};
use crate::query::{QueryOptions, SortDir};
use crate::schema::ir::{CollectionIr, FieldType, IndexIr};
use crate::storage::WriteTx;

/// The operator names, which double as the output keys of a row.
const OPERATORS: [&str; 5] = ["count", "sum", "avg", "min", "max"];

/// A field list given as one name or an array of names.
#[derive(Deserialize)]
#[serde(untagged)]
enum OneOrMany {
    One(String),
    Many(Vec<String>),
}

impl OneOrMany {
    fn into_vec(self) -> Vec<String> {
        match self {
            Self::One(f) => vec![f],
            Self::Many(v) => v,
        }
    }
}

/// The wire form of an aggregation, without its filter.
#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
struct RawSpec {
    group_by: Option<OneOrMany>,
    count: bool,
    sum: Option<OneOrMany>,
    avg: Option<OneOrMany>,
    min: Option<OneOrMany>,
    max: Option<OneOrMany>,
    sort: Vec<(String, SortDir)>,
    limit: Option<usize>,
}

/// One aggregation query.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AggregateSpec {
    /// Which documents to aggregate (`{}` for all), as for `find`.
    pub filter: Value,
    /// Fields whose values form a group key, in order. Empty: one group.
    pub group_by: Vec<String>,
    /// Count the documents of each group.
    pub count: bool,
    /// Number fields to sum.
    pub sum: Vec<String>,
    /// Number fields to average.
    pub avg: Vec<String>,
    /// Number, string or date fields to take the smallest value of.
    pub min: Vec<String>,
    /// Number, string or date fields to take the largest value of.
    pub max: Vec<String>,
    /// Ordering of the result rows: by a group field, `count`, or an output
    /// such as `sum.total`. Empty: by group key ascending.
    pub sort: Vec<(String, SortDir)>,
    /// Most rows to return.
    pub limit: Option<usize>,
}

/// Removes repeated names, keeping the first occurrence.
fn dedup(v: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::with_capacity(v.len());
    for f in v {
        if !out.contains(&f) {
            out.push(f);
        }
    }
    out
}

const fn invalid(msg: String) -> NookError {
    NookError::InvalidArg { msg }
}

const fn schema(msg: String) -> NookError {
    NookError::Schema { msg }
}

const fn type_name(ty: &FieldType) -> &'static str {
    match ty {
        FieldType::Id => "id",
        FieldType::String => "string",
        FieldType::Number => "number",
        FieldType::Bool => "boolean",
        FieldType::Enum => "enum",
        FieldType::Date => "date",
        FieldType::Array(_) => "array",
        FieldType::Attachment => "attachment",
    }
}

impl AggregateSpec {
    /// Builds a spec from `filter` and the wire JSON of the rest
    /// (`{ groupBy, count, sum, avg, min, max, sort, limit }`; field lists
    /// may be one name or an array). `None` or empty means an empty spec,
    /// which [`validate`](Self::validate) rejects.
    ///
    /// # Errors
    ///
    /// `NookError::InvalidArg` when the JSON is malformed or has an
    /// unknown key or a value of the wrong type.
    pub fn parse(filter: Value, spec_json: Option<&str>) -> Result<Self, NookError> {
        let raw: RawSpec = match spec_json {
            None => RawSpec::default(),
            Some(s) if s.trim().is_empty() => RawSpec::default(),
            Some(s) => serde_json::from_str(s)
                .map_err(|e| invalid(format!("invalid aggregate spec: {e}")))?,
        };
        let list = |v: Option<OneOrMany>| dedup(v.map(OneOrMany::into_vec).unwrap_or_default());
        Ok(Self {
            filter,
            group_by: list(raw.group_by),
            count: raw.count,
            sum: list(raw.sum),
            avg: list(raw.avg),
            min: list(raw.min),
            max: list(raw.max),
            sort: raw.sort,
            limit: raw.limit,
        })
    }

    /// Checks the spec against the collection: every field exists and has
    /// a type its operator accepts, at least one output is requested,
    /// output names do not collide with group fields, and every sort key
    /// names a group field or an output. Also validates the filter.
    ///
    /// # Errors
    ///
    /// `NookError::Schema` for an unknown field or a field of the wrong
    /// type; `NookError::InvalidArg` for a malformed filter, an empty
    /// spec, a name collision or a bad sort key.
    pub fn validate(&self, ir: &CollectionIr) -> Result<(), NookError> {
        validate_filter(&self.filter)?;
        let field_ty = |op: &str, f: &str| {
            ir.field(f).map(|fi| &fi.ty).ok_or_else(|| {
                schema(format!(
                    "cannot {op} unknown field {f:?} (collection fields: {})",
                    ir.fields
                        .iter()
                        .map(|fi| fi.name.as_str())
                        .collect::<Vec<_>>()
                        .join(", ")
                ))
            })
        };
        if self.group_by.is_empty()
            && !self.count
            && self.sum.is_empty()
            && self.avg.is_empty()
            && self.min.is_empty()
            && self.max.is_empty()
        {
            return Err(invalid(
                "an aggregation needs groupBy or at least one of count, sum, avg, min, max"
                    .to_string(),
            ));
        }
        for f in &self.group_by {
            let ty = field_ty("group by", f)?;
            if matches!(ty, FieldType::Array(_) | FieldType::Attachment) {
                return Err(schema(format!(
                    "cannot group by {} field {f:?}",
                    type_name(ty)
                )));
            }
        }
        for (op, fields) in [("sum", &self.sum), ("avg", &self.avg)] {
            for f in fields {
                let ty = field_ty(op, f)?;
                if *ty != FieldType::Number {
                    return Err(schema(format!(
                        "cannot {op} field {f:?}: {op} needs a number field, {f:?} is a {} field",
                        type_name(ty)
                    )));
                }
            }
        }
        for (op, fields) in [("min", &self.min), ("max", &self.max)] {
            for f in fields {
                let ty = field_ty(op, f)?;
                if matches!(
                    ty,
                    FieldType::Bool | FieldType::Array(_) | FieldType::Attachment
                ) {
                    return Err(schema(format!(
                        "cannot take the {op} of field {f:?}: {op} needs a number, string or \
                         date field, {f:?} is a {} field",
                        type_name(ty)
                    )));
                }
            }
        }
        for op in OPERATORS {
            if self.group_by.iter().any(|g| g == op) && self.has_output(op) {
                return Err(invalid(format!(
                    "groupBy field {op:?} collides with the {op:?} output of the row; \
                     drop one of them"
                )));
            }
        }
        for (key, _) in &self.sort {
            if !self.is_sort_key(key) {
                return Err(invalid(format!(
                    "cannot sort aggregate rows by {key:?}; sort by a groupBy field or an \
                     output: count, sum.<field>, avg.<field>, min.<field>, max.<field>"
                )));
            }
        }
        Ok(())
    }

    fn has_output(&self, op: &str) -> bool {
        match op {
            "count" => self.count,
            "sum" => !self.sum.is_empty(),
            "avg" => !self.avg.is_empty(),
            "min" => !self.min.is_empty(),
            "max" => !self.max.is_empty(),
            _ => false,
        }
    }

    fn is_sort_key(&self, key: &str) -> bool {
        if self.group_by.iter().any(|g| g == key) {
            return true;
        }
        if key == "count" {
            return self.count;
        }
        let Some((op, field)) = key.split_once('.') else {
            return false;
        };
        let list = match op {
            "sum" => &self.sum,
            "avg" => &self.avg,
            "min" => &self.min,
            "max" => &self.max,
            _ => return false,
        };
        list.iter().any(|f| f == field)
    }

    /// Every distinct field the aggregation reads (group fields first).
    fn columns(&self) -> Vec<&str> {
        let mut cols: Vec<&str> = Vec::new();
        for f in self
            .group_by
            .iter()
            .chain(&self.sum)
            .chain(&self.avg)
            .chain(&self.min)
            .chain(&self.max)
        {
            if !cols.contains(&f.as_str()) {
                cols.push(f);
            }
        }
        cols
    }
}

/// How an aggregation was executed, as reported by
/// [`Collection::explain_aggregate`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AggregateExplain {
    /// Fields of the index read, or `None` when no index was read.
    pub index: Option<Vec<String>>,
    /// How candidates were read. `ordered` means the whole index was
    /// walked.
    pub kind: PlanKind,
    /// `true` when candidates were re-checked against parts of the filter
    /// the plan could not implement.
    pub residual: bool,
    /// `true` when every value came from index keys and no document was
    /// read.
    pub index_only: bool,
    /// Documents (or, when `index_only`, index entries) read.
    pub examined: usize,
    /// Groups computed (before `limit`).
    pub groups: usize,
    /// Rows returned.
    pub returned: usize,
}

impl AggregateExplain {
    /// The JSON form returned to JavaScript:
    /// `{ index, kind, residual, indexOnly, examined, groups, returned }`.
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
            "residual": self.residual,
            "indexOnly": self.index_only,
            "examined": self.examined,
            "groups": self.groups,
            "returned": self.returned,
        })
    }
}

// ── Accumulators ─────────────────────────────────────────────────────────────

/// A running sum: integers exactly, floats with Neumaier compensation.
#[derive(Default, Clone)]
struct SumAcc {
    n: u64,
    int: i128,
    float: f64,
    comp: f64,
    has_float: bool,
}

impl SumAcc {
    fn add_f64(&mut self, x: f64) {
        let t = self.float + x;
        if self.float.abs() >= x.abs() {
            self.comp += (self.float - t) + x;
        } else {
            self.comp += (x - t) + self.float;
        }
        self.float = t;
    }

    fn add(&mut self, n: &Number) {
        self.n += 1;
        if let Some(i) = n.as_i64() {
            self.int += i128::from(i);
        } else if let Some(u) = n.as_u64() {
            self.int += i128::from(u);
        } else {
            self.has_float = true;
            self.add_f64(n.as_f64().unwrap_or(0.0));
        }
    }

    #[allow(clippy::cast_precision_loss)]
    fn total_f64(&self) -> f64 {
        if !self.has_float {
            return self.int as f64;
        }
        let mut acc = self.clone();
        acc.add_f64(self.int as f64);
        acc.float + acc.comp
    }

    fn sum(&self) -> Value {
        if !self.has_float {
            if let Ok(i) = i64::try_from(self.int) {
                return Value::from(i);
            }
            if let Ok(u) = u64::try_from(self.int) {
                return Value::from(u);
            }
        }
        float_value(self.total_f64())
    }

    #[allow(clippy::cast_precision_loss)]
    fn avg(&self) -> Value {
        if self.n == 0 {
            return Value::Null;
        }
        float_value(self.total_f64() / self.n as f64)
    }
}

/// A JSON number for `x`, written as an integer when it is one.
#[allow(clippy::cast_possible_truncation, clippy::cast_precision_loss)]
fn float_value(x: f64) -> Value {
    if x.fract() == 0.0 && x.abs() < 9_007_199_254_740_992.0 {
        return Value::from(x as i64);
    }
    Number::from_f64(x).map_or(Value::Null, Value::Number)
}

/// The accumulators of one group.
struct Acc {
    count: u64,
    sum: Vec<SumAcc>,
    avg: Vec<SumAcc>,
    min: Vec<Option<Value>>,
    max: Vec<Option<Value>>,
}

impl Acc {
    /// Empty accumulators for `[sum, avg, min, max]` fields of these counts.
    fn empty([sum, avg, min, max]: [usize; 4]) -> Self {
        Self {
            count: 0,
            sum: vec![SumAcc::default(); sum],
            avg: vec![SumAcc::default(); avg],
            min: vec![None; min],
            max: vec![None; max],
        }
    }
}

/// The spec resolved to column positions, ready to fold rows.
struct Folder<'s> {
    spec: &'s AggregateSpec,
    cols: Vec<&'s str>,
    group: Vec<usize>,
    sum: Vec<usize>,
    avg: Vec<usize>,
    min: Vec<usize>,
    max: Vec<usize>,
    groups: Groups,
}

/// The groups of an aggregation: every group's encoded key and
/// accumulators, in first-seen order ([`Folder::finish`] orders them by
/// key).
#[derive(Default)]
struct Groups {
    list: Vec<(Vec<u8>, Acc)>,
    /// Position in `list` of each key.
    lookup: HashMap<Vec<u8>, usize>,
    /// Position in `list` of the group used last: consecutive rows often
    /// share a group (an index read in group order), and then no lookup is
    /// needed.
    last: Option<usize>,
}

impl Groups {
    /// The accumulators of group `key`, created with `fresh` when new.
    fn get_or_insert(&mut self, key: &[u8], fresh: impl FnOnce() -> Acc) -> &mut Acc {
        let at = match self.last {
            Some(i) if self.list[i].0 == key => i,
            _ => {
                let i = if let Some(&i) = self.lookup.get(key) {
                    i
                } else {
                    self.list.push((key.to_vec(), fresh()));
                    self.lookup.insert(key.to_vec(), self.list.len() - 1);
                    self.list.len() - 1
                };
                self.last = Some(i);
                i
            }
        };
        &mut self.list[at].1
    }
}

fn present(v: Option<&Value>) -> Option<&Value> {
    v.filter(|v| !v.is_null())
}

impl<'s> Folder<'s> {
    fn new(spec: &'s AggregateSpec) -> Self {
        let cols = spec.columns();
        let pos = |fields: &[String]| -> Vec<usize> {
            fields
                .iter()
                .map(|f| cols.iter().position(|c| c == f).unwrap_or(0))
                .collect()
        };
        Self {
            group: pos(&spec.group_by),
            sum: pos(&spec.sum),
            avg: pos(&spec.avg),
            min: pos(&spec.min),
            max: pos(&spec.max),
            cols,
            spec,
            groups: Groups::default(),
        }
    }

    /// How many accumulators of each operator a group has.
    fn shape(&self) -> [usize; 4] {
        [
            self.sum.len(),
            self.avg.len(),
            self.min.len(),
            self.max.len(),
        ]
    }

    fn fresh(&self) -> Acc {
        Acc::empty(self.shape())
    }

    /// The accumulators of the group `key`, created empty when new.
    fn group_mut(&mut self, key: &[u8]) -> &mut Acc {
        let shape = self.shape();
        self.groups.get_or_insert(key, || Acc::empty(shape))
    }

    /// Folds one row: `key` is the encoded group key, `values` the row's
    /// value per column (`None` when missing).
    fn fold(&mut self, key: &[u8], values: &[Option<Value>]) {
        let shape = self.shape();
        let acc = self.groups.get_or_insert(key, || Acc::empty(shape));
        let (sum, avg, min, max) = (&self.sum, &self.avg, &self.min, &self.max);
        acc.count += 1;
        let num = |c: usize| match present(values[c].as_ref()) {
            Some(Value::Number(n)) => Some(n),
            _ => None,
        };
        for (a, &c) in acc.sum.iter_mut().zip(sum) {
            if let Some(n) = num(c) {
                a.add(n);
            }
        }
        for (a, &c) in acc.avg.iter_mut().zip(avg) {
            if let Some(n) = num(c) {
                a.add(n);
            }
        }
        for (slot, &c) in acc.min.iter_mut().zip(min) {
            keep(slot, present(values[c].as_ref()), Ordering::Less);
        }
        for (slot, &c) in acc.max.iter_mut().zip(max) {
            keep(slot, present(values[c].as_ref()), Ordering::Greater);
        }
    }

    /// Folds a row whose column values are in `values`. `key` is a scratch
    /// buffer for the group key.
    fn fold_values(&mut self, values: &[Option<Value>], key: &mut Vec<u8>) {
        key.clear();
        for &g in &self.group {
            encode_component(present(values[g].as_ref()), key);
        }
        self.fold(key, values);
    }

    /// The result rows, sorted and limited.
    fn finish(self) -> Result<(Vec<Value>, usize), NookError> {
        let spec = self.spec;
        // Without groups there is always one row, also over no document.
        let empty = (spec.group_by.is_empty() && self.groups.list.is_empty()).then(|| self.fresh());
        let mut groups = self.groups.list;
        if let Some(fresh) = empty {
            groups.push((Vec::new(), fresh));
        }
        // Group keys are distinct: an unstable sort gives the key order.
        groups.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        let n_groups = groups.len();
        let mut rows = Vec::with_capacity(n_groups);
        for (key, acc) in groups {
            let mut row = Map::new();
            let mut rest = key.as_slice();
            for f in &spec.group_by {
                let (v, len) = decode_component(rest).ok_or_else(corrupt_key)?;
                row.insert(f.clone(), v);
                rest = &rest[len..];
            }
            if spec.count {
                row.insert("count".to_string(), Value::from(acc.count));
            }
            let outputs = |fields: &[String], vals: Vec<Value>| -> Value {
                Value::Object(fields.iter().cloned().zip(vals).collect())
            };
            if !spec.sum.is_empty() {
                let v = acc.sum.iter().map(SumAcc::sum).collect();
                row.insert("sum".to_string(), outputs(&spec.sum, v));
            }
            if !spec.avg.is_empty() {
                let v = acc.avg.iter().map(SumAcc::avg).collect();
                row.insert("avg".to_string(), outputs(&spec.avg, v));
            }
            if !spec.min.is_empty() {
                let v = acc.min.into_iter().map(Option::unwrap_or_default).collect();
                row.insert("min".to_string(), outputs(&spec.min, v));
            }
            if !spec.max.is_empty() {
                let v = acc.max.into_iter().map(Option::unwrap_or_default).collect();
                row.insert("max".to_string(), outputs(&spec.max, v));
            }
            rows.push(Value::Object(row));
        }
        if !spec.sort.is_empty() {
            // Stable: rows equal on every sort key keep group key order.
            rows.sort_by(|a, b| {
                for (key, dir) in &spec.sort {
                    let (x, y) = (sort_value(a, key), sort_value(b, key));
                    let ord = match (present(x), present(y)) {
                        (None, None) => Ordering::Equal,
                        (None, Some(_)) => Ordering::Greater,
                        (Some(_), None) => Ordering::Less,
                        (Some(x), Some(y)) => {
                            let o = compare_values(x, y);
                            if *dir == SortDir::Desc {
                                o.reverse()
                            } else {
                                o
                            }
                        }
                    };
                    if ord != Ordering::Equal {
                        return ord;
                    }
                }
                Ordering::Equal
            });
        }
        if let Some(limit) = spec.limit {
            rows.truncate(limit);
        }
        Ok((rows, n_groups))
    }
}

/// Keeps in `slot` whichever of it and `v` is `want` (smaller or larger).
fn keep(slot: &mut Option<Value>, v: Option<&Value>, want: Ordering) {
    let Some(v) = v else { return };
    let replace = slot
        .as_ref()
        .is_none_or(|cur| compare_values(v, cur) == want);
    if replace {
        *slot = Some(v.clone());
    }
}

/// Orders two present values: same-type numbers and strings naturally,
/// booleans false first, anything else by a stable type rank.
fn compare_values(a: &Value, b: &Value) -> Ordering {
    if let Some(o) = compare_same_type(a, b) {
        return o;
    }
    let rank = |v: &Value| match v {
        Value::Bool(_) => 0,
        Value::Number(_) => 1,
        Value::String(_) => 2,
        _ => 3,
    };
    match (a, b) {
        (Value::Bool(x), Value::Bool(y)) => x.cmp(y),
        _ => rank(a).cmp(&rank(b)),
    }
}

/// The value of a row at a sort key (`status`, `count`, `sum.total`).
fn sort_value<'v>(row: &'v Value, key: &str) -> Option<&'v Value> {
    if let Some(v) = row.get(key) {
        if !key.contains('.') || !v.is_object() {
            return Some(v);
        }
    }
    let (op, field) = key.split_once('.')?;
    row.get(op)?.get(field)
}

fn corrupt_key() -> NookError {
    NookError::Corruption {
        msg: "malformed secondary index key".to_string(),
    }
}

/// Decodes the component at the start of `bytes` back into a value (`null`
/// for null/missing), with its length. Numbers come back as integers when
/// they are whole and fit, otherwise as floats, so `1` and `1.0` (which
/// share an encoding) decode alike.
fn decode_component(bytes: &[u8]) -> Option<(Value, usize)> {
    let len = component_len(bytes)?;
    let payload = &bytes[1..len];
    let v = match bytes[0] {
        TAG_NULL => Value::Null,
        TAG_BOOL => Value::Bool(payload.first() == Some(&1)),
        TAG_NUMBER => decode_number(payload)?,
        TAG_STRING => {
            let body = &payload[..payload.len() - 2];
            let mut out = Vec::with_capacity(body.len());
            let mut i = 0;
            while i < body.len() {
                out.push(body[i]);
                i += if body[i] == 0 { 2 } else { 1 };
            }
            Value::String(String::from_utf8(out).ok()?)
        }
        _ => return None,
    };
    Some((v, len))
}

/// Inverse of the index engine's number encoding.
#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_possible_wrap,
    clippy::cast_precision_loss
)]
fn decode_number(payload: &[u8]) -> Option<Value> {
    let hi: [u8; 8] = payload.get(..8)?.try_into().ok()?;
    let lo: [u8; 8] = payload.get(8..16)?.try_into().ok()?;
    let ordered = u64::from_be_bytes(hi);
    let bits = if ordered >> 63 == 1 {
        ordered & !(1 << 63)
    } else {
        !ordered
    };
    let f = f64::from_bits(bits);
    let diff = (u64::from_be_bytes(lo) ^ (1 << 63)) as i64;
    if f.fract() == 0.0 && f.abs() <= 18_446_744_073_709_551_616.0 {
        let exact = f as i128 + i128::from(diff);
        if let Ok(i) = i64::try_from(exact) {
            return Some(Value::from(i));
        }
        if let Ok(u) = u64::try_from(exact) {
            return Some(Value::from(u));
        }
    }
    Number::from_f64(f).map(Value::Number)
}

// ── Projection ──────────────────────────────────────────────────────────────

/// Decodes only `fields` of a JSON object, skipping every other value
/// without building it.
struct Projection<'f>(&'f [&'f str]);

impl<'de> DeserializeSeed<'de> for Projection<'_> {
    type Value = Map<String, Value>;
    fn deserialize<D: serde::Deserializer<'de>>(self, d: D) -> Result<Self::Value, D::Error> {
        d.deserialize_map(self)
    }
}

impl<'de> Visitor<'de> for Projection<'_> {
    type Value = Map<String, Value>;
    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a JSON object")
    }
    fn visit_map<A: MapAccess<'de>>(self, mut m: A) -> Result<Self::Value, A::Error> {
        let mut out = Map::new();
        while let Some(Key(k)) = m.next_key::<Key<'de>>()? {
            if self.0.contains(&k.as_ref()) {
                out.insert(k.into_owned(), m.next_value::<Value>()?);
            } else {
                m.next_value::<IgnoredAny>()?;
            }
        }
        Ok(out)
    }
}

/// An object key, borrowed from the input when it has no escapes.
struct Key<'de>(Cow<'de, str>);

impl<'de> Deserialize<'de> for Key<'de> {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Key<'de>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a string key")
            }
            fn visit_borrowed_str<E>(self, v: &'de str) -> Result<Self::Value, E> {
                Ok(Key(Cow::Borrowed(v)))
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                Ok(Key(Cow::Owned(v.to_string())))
            }
        }
        d.deserialize_str(V)
    }
}

/// Decodes only the values of `cols` from a JSON object into `slots` (one
/// per column, `None` when missing), skipping every other value without
/// building it. A key given twice keeps its last value, as a [`Map`] does.
struct SlotProjection<'p> {
    cols: &'p [&'p str],
    slots: &'p mut [Option<Value>],
}

impl<'de> DeserializeSeed<'de> for SlotProjection<'_> {
    type Value = ();
    fn deserialize<D: serde::Deserializer<'de>>(self, d: D) -> Result<(), D::Error> {
        d.deserialize_map(self)
    }
}

impl<'de> Visitor<'de> for SlotProjection<'_> {
    type Value = ();
    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a JSON object")
    }
    fn visit_map<A: MapAccess<'de>>(self, mut m: A) -> Result<(), A::Error> {
        while let Some(Key(k)) = m.next_key::<Key<'de>>()? {
            if let Some(i) = self.cols.iter().position(|c| *c == k.as_ref()) {
                self.slots[i] = Some(m.next_value::<Value>()?);
            } else {
                m.next_value::<IgnoredAny>()?;
            }
        }
        Ok(())
    }
}

/// Fills `slots` with the values of `cols` in the document `json` (see
/// [`SlotProjection`]).
fn project_slots(json: &[u8], cols: &[&str], slots: &mut [Option<Value>]) -> Result<(), NookError> {
    for s in slots.iter_mut() {
        *s = None;
    }
    let mut de = serde_json::Deserializer::from_slice(json);
    SlotProjection { cols, slots }
        .deserialize(&mut de)
        .map_err(|e| NookError::Corruption {
            msg: format!("corrupt document json: {e}"),
        })
}

fn project(json: &[u8], fields: &[&str]) -> Result<Map<String, Value>, NookError> {
    let mut de = serde_json::Deserializer::from_slice(json);
    Projection(fields)
        .deserialize(&mut de)
        .map_err(|e| NookError::Corruption {
            msg: format!("corrupt document json: {e}"),
        })
}

/// Adds every field name a filter mentions (through `$and` / `$or`) to
/// `out`.
fn filter_fields<'v>(filter: &'v Value, out: &mut Vec<&'v str>) {
    let Some(obj) = filter.as_object() else {
        return;
    };
    for (key, cond) in obj {
        if key == "$and" || key == "$or" {
            for sub in cond.as_array().into_iter().flatten() {
                filter_fields(sub, out);
            }
        } else if !out.contains(&key.as_str()) {
            out.push(key);
        }
    }
}

/// Serializes result rows as one JSON array.
fn rows_json(rows: &[Value]) -> Result<String, NookError> {
    serde_json::to_string(rows).map_err(|e| NookError::Corruption {
        msg: format!("cannot serialize aggregate rows: {e}"),
    })
}

// ── Execution ───────────────────────────────────────────────────────────────

/// The index (if any) that holds every one of `cols`, preferring one whose
/// leading fields are the group fields, then the one with fewest fields.
///
/// An index with a hashed field (encrypted database) never covers: its
/// values cannot be read back from the keys.
fn covering_index<'i>(
    ir: &'i CollectionIr,
    cols: &[&str],
    group: &[String],
    crypto: Option<&Keyring>,
) -> Option<&'i IndexIr> {
    let covers = |i: &&IndexIr| {
        !has_hashed(crypto, i) && cols.iter().all(|c| i.fields.iter().any(|f| f == c))
    };
    let leads = |i: &IndexIr| i.fields.len() >= group.len() && i.fields[..group.len()] == *group;
    ir.indexes
        .iter()
        .filter(covers)
        .min_by_key(|i| (!leads(i), i.fields.len()))
}

/// An index-only read: the index's fields, the key ranges to walk and the
/// plan kind to report.
type Walk = (Vec<String>, Vec<(Vec<u8>, Vec<u8>)>, PlanKind);

impl Collection<'_> {
    /// Chooses an index-only read for `spec`, if one exists: an index that
    /// holds every column, read over ranges implementing the whole filter.
    fn index_walk(
        &self,
        spec: &AggregateSpec,
        cols: &[&str],
        plan: &planner::Plan<'_>,
        crypto: Option<&Keyring>,
    ) -> Option<Walk> {
        let covers = |i: &IndexIr| {
            !has_hashed(crypto, i) && cols.iter().all(|c| i.fields.iter().any(|f| f == c))
        };
        match &plan.access {
            _ if cols.is_empty() => None,
            Access::Index {
                index: i, ranges, ..
            } if !plan.residual && covers(i) => Some((i.fields.clone(), ranges.clone(), plan.kind)),
            Access::Scan(None) if !plan.residual => {
                covering_index(self.ir, cols, &spec.group_by, crypto).map(|i| {
                    let lo = index_prefix(&self.name, &i.fields);
                    let hi = prefix_successor(&lo).unwrap_or_default();
                    (i.fields.clone(), vec![(lo, hi)], PlanKind::Ordered)
                })
            }
            Access::Id(_) => None,
            _ => {
                // Plan again with only the covering indexes: a range over
                // one of them that implements the filter exactly beats
                // reading documents.
                let mut narrowed = self.ir.clone();
                narrowed.indexes.retain(|i| covers(i));
                if narrowed.indexes.is_empty() {
                    return None;
                }
                let p = planner::plan(
                    &self.name,
                    &narrowed,
                    &spec.filter,
                    &QueryOptions::default(),
                    crypto,
                );
                match &p.access {
                    Access::Index {
                        index: i, ranges, ..
                    } if !p.residual => Some((i.fields.clone(), ranges.clone(), p.kind)),
                    _ => None,
                }
            }
        }
    }

    /// Folds every entry of the index-only read `walk`; returns the number
    /// of entries read. Entries are streamed from storage: only their keys
    /// are read (and, encrypted, their sealed ids authenticated).
    fn fold_index<S: DocSource + ?Sized>(
        &self,
        src: &S,
        folder: &mut Folder<'_>,
        walk: &Walk,
    ) -> Result<usize, NookError> {
        let (idx_fields, ranges, _) = walk;
        let prefix_len = index_prefix(&self.name, idx_fields).len();
        // Position in the index of each column.
        let at: Vec<usize> = folder
            .cols
            .iter()
            .map(|c| idx_fields.iter().position(|f| f == c).unwrap_or(0))
            .collect();
        let group_at: Vec<usize> = folder.group.iter().map(|&g| at[g]).collect();
        // Only the columns an operator reads are decoded; group columns
        // stay encoded in the group key.
        let used: Vec<bool> = (0..at.len())
            .map(|c| {
                [&folder.sum, &folder.avg, &folder.min, &folder.max]
                    .iter()
                    .any(|ops| ops.contains(&c))
            })
            .collect();
        let mut decoded: Vec<Option<Value>> = vec![None; at.len()];
        // `(start, len)` of each index component within the current key.
        let mut comps: Vec<(usize, usize)> = Vec::with_capacity(idx_fields.len());
        let mut group_key = Vec::new();
        let mut examined = 0;
        for (lo, hi) in ranges {
            if lo >= hi {
                continue;
            }
            src.visit_index(lo, hi, false, &mut |key, _| {
                examined += 1;
                comps.clear();
                let mut pos = prefix_len;
                for _ in idx_fields {
                    let rest = key.get(pos..).ok_or_else(corrupt_key)?;
                    let len = component_len(rest).ok_or_else(corrupt_key)?;
                    comps.push((pos, len));
                    pos += len;
                }
                let comp = |i: usize| &key[comps[i].0..comps[i].0 + comps[i].1];
                group_key.clear();
                for &g in &group_at {
                    group_key.extend_from_slice(comp(g));
                }
                for (c, &a) in at.iter().enumerate() {
                    decoded[c] = if used[c] {
                        Some(decode_component(comp(a)).ok_or_else(corrupt_key)?.0)
                    } else {
                        None
                    };
                }
                folder.fold(&group_key, &decoded);
                Ok(true)
            })?;
        }
        Ok(examined)
    }

    /// Folds the documents `plan` selects, decoding only the fields the
    /// aggregation and a residual filter need; returns the number read.
    fn fold_documents<S: DocSource + ?Sized>(
        &self,
        src: &S,
        folder: &mut Folder<'_>,
        plan: &planner::Plan<'_>,
        filter: &Value,
    ) -> Result<usize, NookError> {
        let cols = folder.cols.clone();
        let mut fields = cols.clone();
        if plan.residual {
            filter_fields(filter, &mut fields);
        }
        let mut examined = 0;
        let mut key = Vec::new();
        let mut slots: Vec<Option<Value>> = vec![None; cols.len()];
        // One document at a time, streamed from storage: nothing but the
        // current document's JSON is held besides the accumulators.
        self.for_each_candidate(src, &plan.access, &mut |_, json| {
            examined += 1;
            if plan.residual {
                let mut doc = Value::Object(project(&json, &fields)?);
                if !matches(&doc, filter) {
                    return Ok(true);
                }
                if let Value::Object(map) = &mut doc {
                    for (slot, c) in slots.iter_mut().zip(&cols) {
                        *slot = map.remove(*c);
                    }
                }
            } else {
                project_slots(&json, &cols, &mut slots)?;
            }
            folder.fold_values(&slots, &mut key);
            Ok(true)
        })?;
        Ok(examined)
    }

    /// Shared body of every aggregate variant over any [`DocSource`].
    fn aggregate_from<S: DocSource + ?Sized>(
        &self,
        src: &S,
        spec: &AggregateSpec,
    ) -> Result<(Vec<Value>, AggregateExplain), NookError> {
        spec.validate(self.ir)?;
        let plan = planner::plan(
            &self.name,
            self.ir,
            &spec.filter,
            &QueryOptions::default(),
            src.crypto(),
        );
        let mut folder = Folder::new(spec);
        let mut index: Option<Vec<String>> = plan.index().map(|i| i.fields.clone());
        let mut kind = plan.kind;
        let mut index_only = false;
        let examined;

        if folder.cols.is_empty() && !plan.residual {
            // Only `count`, no groups: count without reading documents.
            let n = self.count_from(src, &spec.filter, &QueryOptions::default())?;
            if n > 0 {
                folder.group_mut(&[]).count = u64::try_from(n).unwrap_or(u64::MAX);
            }
            index_only = !matches!(plan.access, Access::Id(_));
            examined = if index_only { n } else { usize::from(n > 0) };
        } else if let Some(walk) = self.index_walk(spec, &folder.cols, &plan, src.crypto()) {
            examined = self.fold_index(src, &mut folder, &walk)?;
            index_only = true;
            kind = walk.2;
            index = Some(walk.0);
        } else {
            examined = self.fold_documents(src, &mut folder, &plan, &spec.filter)?;
        }

        let (rows, groups) = folder.finish()?;
        let explain = AggregateExplain {
            index,
            kind,
            residual: plan.residual,
            index_only,
            examined,
            groups,
            returned: rows.len(),
        };
        Ok((rows, explain))
    }

    /// Runs the aggregation `spec` and returns its rows: one object per
    /// group with the group fields, then `count`, and `sum` / `avg` /
    /// `min` / `max` objects keyed by field. See the module docs for the
    /// semantics.
    ///
    /// # Errors
    ///
    /// As [`AggregateSpec::validate`]; storage/corruption errors.
    pub fn aggregate(&self, spec: &AggregateSpec) -> Result<Vec<Value>, NookError> {
        self.db.read(|tx| Ok(self.aggregate_from(tx, spec)?.0))
    }

    /// [`aggregate`](Self::aggregate) returning the rows as one JSON array.
    ///
    /// # Errors
    ///
    /// As [`aggregate`](Self::aggregate).
    pub fn aggregate_json(&self, spec: &AggregateSpec) -> Result<String, NookError> {
        rows_json(&self.aggregate(spec)?)
    }

    /// [`aggregate_json`](Self::aggregate_json) evaluated against the
    /// uncommitted state of the write transaction `tx`.
    ///
    /// # Errors
    ///
    /// As [`aggregate`](Self::aggregate).
    pub fn aggregate_json_in_tx(
        &self,
        tx: &WriteTx<'_>,
        spec: &AggregateSpec,
    ) -> Result<String, NookError> {
        rows_json(&self.aggregate_from(tx, spec)?.0)
    }

    /// [`aggregate`](Self::aggregate) evaluated against the uncommitted
    /// state of the write transaction `tx`.
    ///
    /// # Errors
    ///
    /// As [`aggregate`](Self::aggregate).
    pub fn aggregate_in_tx(
        &self,
        tx: &WriteTx<'_>,
        spec: &AggregateSpec,
    ) -> Result<Vec<Value>, NookError> {
        Ok(self.aggregate_from(tx, spec)?.0)
    }

    /// Runs the aggregation and reports how it was executed.
    ///
    /// # Errors
    ///
    /// As [`aggregate`](Self::aggregate).
    pub fn explain_aggregate(&self, spec: &AggregateSpec) -> Result<AggregateExplain, NookError> {
        self.db.read(|tx| Ok(self.aggregate_from(tx, spec)?.1))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn decodes_what_the_index_engine_encodes() {
        for v in [
            json!(0),
            json!(-0.0),
            json!(1),
            json!(-17),
            json!(2.5),
            json!(-1e-300),
            json!(1e300),
            json!(i64::MAX),
            json!(i64::MIN),
            json!(u64::MAX),
            json!(9_007_199_254_740_993_i64),
            json!(""),
            json!("a\u{0}b"),
            json!("çö🎉"),
            json!(true),
            json!(false),
            Value::Null,
        ] {
            let mut enc = Vec::new();
            encode_component(Some(&v), &mut enc);
            let (back, len) = decode_component(&enc).unwrap();
            assert_eq!(len, enc.len(), "{v}");
            match (&v, &back) {
                (Value::Number(a), Value::Number(b)) => {
                    assert_eq!(
                        crate::query::cmp_numbers(a, b),
                        Ordering::Equal,
                        "{v} vs {back}"
                    );
                }
                _ => assert_eq!(v, back),
            }
        }
    }

    #[test]
    fn sums_integers_exactly_and_floats_with_compensation() {
        let mut s = SumAcc::default();
        for n in [i64::MAX, i64::MAX, -i64::MAX] {
            s.add(&Number::from(n));
        }
        assert_eq!(s.sum(), json!(i64::MAX));
        let mut f = SumAcc::default();
        for _ in 0..10 {
            f.add(&Number::from_f64(0.1).unwrap());
        }
        assert_eq!(f.sum(), json!(1));
        let mut m = SumAcc::default();
        for x in [1e16, 1.0, -1e16] {
            m.add(&Number::from_f64(x).unwrap());
        }
        assert_eq!(m.sum(), json!(1));
        assert_eq!(SumAcc::default().avg(), Value::Null);
        assert_eq!(SumAcc::default().sum(), json!(0));
    }

    #[test]
    fn projection_decodes_only_the_asked_fields() {
        let doc = br#"{"a":1,"b":{"deep":[1,2,{"x":"y"}]},"cA":"esc","d":null}"#;
        let p = project(doc, &["a", "cA", "d", "zz"]).unwrap();
        assert_eq!(Value::Object(p), json!({"a":1,"cA":"esc","d":null}));
    }

    #[test]
    fn parse_accepts_one_or_many_and_rejects_unknown_keys() {
        let s = AggregateSpec::parse(
            json!({}),
            Some(r#"{"groupBy":"a","sum":["x","x","y"],"count":true,"limit":2}"#),
        )
        .unwrap();
        assert_eq!(s.group_by, vec!["a"]);
        assert_eq!(s.sum, vec!["x", "y"]);
        assert!(s.count);
        assert_eq!(s.limit, Some(2));
        let e = AggregateSpec::parse(json!({}), Some(r#"{"grupBy":"a"}"#)).unwrap_err();
        assert_eq!(e.kind(), crate::error::NookErrorKind::InvalidArg);
        assert!(e.to_string().contains("grupBy"), "{e}");
        assert!(AggregateSpec::parse(json!({}), Some(r#"{"limit":-1}"#)).is_err());
        assert!(AggregateSpec::parse(json!({}), Some(r#"{"filter":{}}"#)).is_err());
    }
}
