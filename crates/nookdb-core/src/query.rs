//! Query-shaping options (`sort` / `limit` / `offset` / `include`) applied
//! by `find`.
use std::cmp::Ordering;

use serde::Deserialize;
use serde_json::Value;

/// Sort direction for one sort key.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SortDir {
    Asc,
    Desc,
}

/// Decoded query options.
///
/// Sort is an ordered list of `(field, dir)` pairs; the wire encodes it as a
/// JSON array so key/priority order is preserved (a JSON object would lose
/// order through `serde_json`'s map decode).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct QueryOptions {
    pub sort: Vec<(String, SortDir)>,
    pub limit: Option<usize>,
    pub offset: usize,
    /// Relations (see [`crate::relations`]) whose documents are added to
    /// every result document, under the relation name. Ignored by `count`.
    pub include: Vec<String>,
}

impl QueryOptions {
    /// Parses an optional wire `optionsJson`. `None`/empty → default.
    ///
    /// # Errors
    /// Returns `NookError::InvalidArg` if the JSON is malformed or a value
    /// is out of range (negative / fractional `limit`/`offset`, bad `dir`).
    pub fn parse(options_json: Option<&str>) -> Result<Self, crate::error::NookError> {
        match options_json {
            None => Ok(Self::default()),
            Some(s) if s.trim().is_empty() => Ok(Self::default()),
            Some(s) => serde_json::from_str(s).map_err(|e| crate::error::NookError::InvalidArg {
                msg: format!("invalid query options: {e}"),
            }),
        }
    }

    /// `true` when sort keys are set.
    #[must_use]
    pub fn has_sort(&self) -> bool {
        !self.sort.is_empty()
    }

    /// Validates that every sort field exists and is orderable (not an
    /// array). Callers that sort (`apply`) AND callers that ignore sort but
    /// must reject an invalid spec (`count`) both run this, so the
    /// accept/reject decision is identical across read ops.
    ///
    /// # Errors
    /// `NookError::Schema` if a sort field is unknown or non-orderable.
    pub fn validate_sort_fields<'f>(
        &self,
        field_ty: impl Fn(&str) -> Option<&'f crate::schema::ir::FieldType>,
    ) -> Result<(), crate::error::NookError> {
        use crate::schema::ir::FieldType;
        for (field, _) in &self.sort {
            match field_ty(field) {
                None => {
                    return Err(crate::error::NookError::Schema {
                        msg: format!("cannot sort on unknown field {field:?}"),
                    })
                }
                Some(FieldType::Array(_)) => {
                    return Err(crate::error::NookError::Schema {
                        msg: format!("cannot sort on array field {field:?}"),
                    })
                }
                Some(FieldType::Attachment) => {
                    return Err(crate::error::NookError::Schema {
                        msg: format!("cannot sort on attachment field {field:?}"),
                    })
                }
                Some(_) => {}
            }
        }
        Ok(())
    }

    /// Orders `docs` in place by the configured sort keys, then applies
    /// `offset`/`limit`. Comparison is schema-typed via `field_ty`
    /// (a lookup `field name → Option<&FieldType>`). null/missing values
    /// sort LAST regardless of direction; ties break by `id_field` (ascending)
    /// for deterministic pagination.
    ///
    /// # Errors
    /// `NookError::Schema` if a sort field is unknown or its type is not
    /// orderable (array).
    pub fn apply<'f>(
        &self,
        docs: Vec<serde_json::Value>,
        id_field: &str,
        field_ty: impl Fn(&str) -> Option<&'f crate::schema::ir::FieldType>,
    ) -> Result<Vec<serde_json::Value>, crate::error::NookError> {
        self.apply_by(docs, |d| d, id_field, field_ty)
    }

    /// [`Self::apply`] over items that each carry a document, reached
    /// through `doc`. Lets a caller sort documents together with data that
    /// travels with them (e.g. their stored JSON).
    ///
    /// # Errors
    /// As [`Self::apply`].
    pub(crate) fn apply_by<'f, T>(
        &self,
        mut items: Vec<T>,
        doc: impl Fn(&T) -> &serde_json::Value,
        id_field: &str,
        field_ty: impl Fn(&str) -> Option<&'f crate::schema::ir::FieldType>,
    ) -> Result<Vec<T>, crate::error::NookError> {
        self.validate_sort_fields(field_ty)?;

        if self.has_sort() {
            items.sort_by(|a, b| {
                let (a, b) = (doc(a), doc(b));
                for (field, dir) in &self.sort {
                    let ord = cmp_field(*dir, a.get(field), b.get(field));
                    if ord != Ordering::Equal {
                        return ord;
                    }
                }
                // Deterministic tie-break by id (ascending).
                let aid = a.get(id_field).and_then(serde_json::Value::as_str);
                let bid = b.get(id_field).and_then(serde_json::Value::as_str);
                aid.cmp(&bid)
            });
        }

        Ok(self.paginate(items))
    }

    /// Applies `offset` then `limit` to `items`, keeping their order.
    pub(crate) fn paginate<T>(&self, mut items: Vec<T>) -> Vec<T> {
        let start = self.offset.min(items.len());
        let mut out = items.split_off(start);
        if let Some(limit) = self.limit {
            out.truncate(limit);
        }
        out
    }
}

/// Retain only sort fields and storage keys until the page is known.
/// Partition in batches, so even a reverse-ordered input takes linear
/// selection work. No allocation is sized from an untrusted limit.
pub(crate) struct SortedPage<'a> {
    opts: &'a QueryOptions,
    id_field: &'a str,
    keep: usize,
    seen: usize,
    rows: Vec<SortRow>,
}

struct SortRow {
    fields: Vec<Value>,
    id: Option<String>,
    key: Vec<u8>,
    ordinal: usize,
}

impl<'a> SortedPage<'a> {
    pub(crate) const fn new(opts: &'a QueryOptions, id_field: &'a str, limit: usize) -> Self {
        Self {
            opts,
            id_field,
            keep: opts.offset.saturating_add(limit),
            seen: 0,
            rows: Vec::new(),
        }
    }

    pub(crate) fn push(&mut self, key: &[u8], mut doc: Value) {
        // Move each value once. Later occurrences of a sort field (including
        // the implicit ID tie-break) can only be reached after it tied.
        let mut take = |field: &str| doc.get_mut(field).map_or(Value::Null, Value::take);
        self.rows.push(SortRow {
            fields: self
                .opts
                .sort
                .iter()
                .map(|(field, _)| take(field))
                .collect(),
            id: match take(self.id_field) {
                Value::String(id) => Some(id),
                _ => None,
            },
            key: key.to_vec(),
            ordinal: self.seen,
        });
        self.seen += 1;
        if self.rows.len() >= self.keep.saturating_mul(2) {
            self.trim();
        }
    }

    fn trim(&mut self) {
        if self.rows.len() > self.keep {
            self.rows
                .select_nth_unstable_by(self.keep, self.opts.compare_rows());
            self.rows.truncate(self.keep);
        }
    }

    pub(crate) fn finish(mut self) -> Vec<Vec<u8>> {
        let start = self.opts.offset;
        if self.rows.len() <= start {
            return Vec::new();
        }
        self.trim();
        if start > 0 {
            self.rows
                .select_nth_unstable_by(start, self.opts.compare_rows());
        }
        self.rows[start..].sort_unstable_by(self.opts.compare_rows());
        self.rows
            .into_iter()
            .skip(start)
            .map(|row| row.key)
            .collect()
    }
}

impl QueryOptions {
    fn compare_rows(&self) -> impl Fn(&SortRow, &SortRow) -> Ordering + '_ {
        |a, b| {
            for (i, (_, dir)) in self.sort.iter().enumerate() {
                let ord = cmp_field(*dir, Some(&a.fields[i]), Some(&b.fields[i]));
                if ord != Ordering::Equal {
                    return ord;
                }
            }
            // Preserve the full sort's stable tie order even for raw data
            // with missing or repeated document IDs.
            a.id.cmp(&b.id).then_with(|| a.ordinal.cmp(&b.ordinal))
        }
    }
}

fn cmp_field(dir: SortDir, a: Option<&Value>, b: Option<&Value>) -> Ordering {
    let ord = cmp_values(a, b);
    // Descending still puts null and missing fields last.
    if dir == SortDir::Desc && !is_absent(a) && !is_absent(b) {
        ord.reverse()
    } else {
        ord
    }
}

/// `true` when a sort value is null or the field is missing — such values
/// sort LAST regardless of direction. The single definition both
/// `cmp_values` and `apply`'s desc-reversal consult, so the null-last rule
/// lives in exactly one place.
const fn is_absent(v: Option<&serde_json::Value>) -> bool {
    matches!(v, None | Some(serde_json::Value::Null))
}

/// Total order across the JSON scalar types we sort, with null/missing LAST.
///
/// Present values: numbers compared numerically, everything else (string,
/// bool, enum, date-as-ISO-string) compared by its natural `serde_json`
/// ordering via string/bool/number arms. Mixed present types fall back to a
/// stable type-rank so the sort never panics.
fn cmp_values(a: Option<&serde_json::Value>, b: Option<&serde_json::Value>) -> std::cmp::Ordering {
    match (is_absent(a), is_absent(b)) {
        (true, true) => Ordering::Equal,
        (true, false) => Ordering::Greater, // null/missing sorts last
        (false, true) => Ordering::Less,
        (false, false) => {
            let (a, b) = (a.unwrap(), b.unwrap());
            match (a, b) {
                (Value::Number(x), Value::Number(y)) => cmp_numbers(x, y),
                (Value::String(x), Value::String(y)) => x.cmp(y),
                (Value::Bool(x), Value::Bool(y)) => x.cmp(y),
                _ => type_rank(a).cmp(&type_rank(b)),
            }
        }
    }
}

/// Orders two JSON numbers exactly. Two integers compare as `i128`, an
/// integer against a float goes through [`cmp_int_float`] without rounding
/// the integer, and only two floats compare as `f64`. Values above `2^53`
/// therefore never collapse to `Equal`, and the order stays transitive.
pub(crate) fn cmp_numbers(x: &serde_json::Number, y: &serde_json::Number) -> std::cmp::Ordering {
    let int = |n: &serde_json::Number| {
        n.as_i64()
            .map(i128::from)
            .or_else(|| n.as_u64().map(i128::from))
    };
    let float = |n: &serde_json::Number| n.as_f64().unwrap_or(0.0);
    match (int(x), int(y)) {
        (Some(a), Some(b)) => a.cmp(&b),
        (Some(a), None) => cmp_int_float(a, float(y)),
        (None, Some(b)) => cmp_int_float(b, float(x)).reverse(),
        (None, None) => float(x).partial_cmp(&float(y)).unwrap_or(Ordering::Equal),
    }
}

/// Compares an integer with a finite float exactly, without rounding the
/// integer to `f64`. Mixing an exact integer comparison with a rounded one
/// is not transitive (2^53 < 2^53 + 1, yet both equal 2^53 as a float),
/// and `sort_by` panics on such an order.
#[allow(clippy::cast_possible_truncation)]
fn cmp_int_float(i: i128, f: f64) -> std::cmp::Ordering {
    let floor = f.floor();
    // Saturates outside the i128 range, which still orders correctly
    // against any i64 or u64.
    match i.cmp(&(floor as i128)) {
        std::cmp::Ordering::Equal if f > floor => std::cmp::Ordering::Less,
        other => other,
    }
}

/// Stable rank for mixed present types (keeps `sort_by` total + panic-free).
const fn type_rank(v: &serde_json::Value) -> u8 {
    match v {
        Value::Bool(_) => 0,
        Value::Number(_) => 1,
        Value::String(_) => 2,
        _ => 3,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn none_and_empty_decode_to_default() {
        assert_eq!(QueryOptions::parse(None).unwrap().offset, 0);
        assert_eq!(QueryOptions::parse(Some("")).unwrap().sort.len(), 0);
        assert!(QueryOptions::parse(Some("  ")).unwrap().limit.is_none());
    }

    #[test]
    fn decodes_sort_pairs_in_order() {
        let o = QueryOptions::parse(Some(
            r#"{"sort":[["status","asc"],["updatedAt","desc"]],"limit":50,"offset":10}"#,
        ))
        .unwrap();
        assert_eq!(o.sort.len(), 2);
        assert_eq!(o.sort[0], ("status".to_string(), SortDir::Asc));
        assert_eq!(o.sort[1], ("updatedAt".to_string(), SortDir::Desc));
        assert_eq!(o.limit, Some(50));
        assert_eq!(o.offset, 10);
    }

    #[test]
    fn rejects_negative_limit() {
        assert!(QueryOptions::parse(Some(r#"{"limit":-1}"#)).is_err());
    }

    #[test]
    fn rejects_fractional_offset() {
        assert!(QueryOptions::parse(Some(r#"{"offset":1.5}"#)).is_err());
    }

    #[test]
    fn rejects_unknown_direction() {
        assert!(QueryOptions::parse(Some(r#"{"sort":[["a","up"]]}"#)).is_err());
    }

    use crate::schema::ir::FieldType;
    use serde_json::json;

    // Returns `Option` to match the `field_ty: Fn(&str) -> Option<&FieldType>`
    // shape that `apply` consumes (a real lookup can miss); the wrap is not
    // redundant at the call site.
    #[allow(clippy::unnecessary_wraps)]
    fn num_ty(_f: &str) -> Option<&'static FieldType> {
        // leaked once; fine for tests
        Some(Box::leak(Box::new(FieldType::Number)))
    }

    #[test]
    fn limited_sort_keeps_a_bounded_window_and_matches_stable_full_sort() {
        let docs: Vec<_> = (0..307)
            .map(|i| {
                // Repeated and missing document IDs exercise stable ties. The
                // storage key must still identify the exact input row.
                let mut doc = json!({"id": format!("row{}", i % 4), "b": i % 3});
                if i % 7 != 0 {
                    doc["n"] = if i % 5 == 0 {
                        json!(null)
                    } else {
                        json!((i * 11) % 23)
                    };
                }
                if i % 9 == 0 {
                    doc.as_object_mut().unwrap().remove("id");
                }
                doc
            })
            .collect();
        for (offset, limit) in [
            (0, 1),
            (2, 11),
            (187, 48),
            (292, 20),
            (307, 1),
            (usize::MAX, 10),
        ] {
            let opts = QueryOptions {
                sort: vec![
                    ("n".into(), SortDir::Desc),
                    ("b".into(), SortDir::Asc),
                    ("n".into(), SortDir::Asc),
                ],
                offset,
                limit: Some(limit),
                ..Default::default()
            };
            let keys: Vec<_> = (0..docs.len()).map(|i| i.to_be_bytes().to_vec()).collect();
            let mut page = SortedPage::new(&opts, "id", limit);
            for (doc, key) in docs.iter().zip(&keys) {
                page.push(key, doc.clone());
                assert!(page.rows.len() <= offset.saturating_add(limit).saturating_mul(2));
            }
            let expected = opts
                .apply_by(
                    docs.iter().cloned().zip(keys).collect(),
                    |(doc, _)| doc,
                    "id",
                    num_ty,
                )
                .unwrap()
                .into_iter()
                .map(|(_, key)| key)
                .collect::<Vec<_>>();
            assert_eq!(page.finish(), expected);
        }
    }

    #[test]
    fn sorts_numbers_asc_with_nulls_last() {
        let o = QueryOptions::parse(Some(r#"{"sort":[["n","asc"]]}"#)).unwrap();
        let docs = vec![
            json!({"id":"a","n":3}),
            json!({"id":"b"}),
            json!({"id":"c","n":1}),
            json!({"id":"d","n":2}),
        ];
        let out = o.apply(docs, "id", num_ty).unwrap();
        let ns: Vec<_> = out.iter().map(|d| d.get("n").cloned()).collect();
        assert_eq!(
            ns,
            vec![Some(json!(1)), Some(json!(2)), Some(json!(3)), None]
        );
    }

    #[test]
    fn sorts_desc_keeps_nulls_last() {
        let o = QueryOptions::parse(Some(r#"{"sort":[["n","desc"]]}"#)).unwrap();
        let docs = vec![
            json!({"id":"a","n":1}),
            json!({"id":"b"}),
            json!({"id":"c","n":3}),
        ];
        let out = o.apply(docs, "id", num_ty).unwrap();
        let ns: Vec<_> = out.iter().map(|d| d.get("n").cloned()).collect();
        assert_eq!(ns, vec![Some(json!(3)), Some(json!(1)), None]);
    }

    #[test]
    fn sorts_large_integers_exactly() {
        // Two distinct integers above 2^53 that collapse to the same f64.
        // The old `as_f64` comparison ranked them Equal (then id tie-break);
        // exact i64 comparison must order 992 before 993.
        let o = QueryOptions::parse(Some(r#"{"sort":[["n","asc"]]}"#)).unwrap();
        let docs = vec![
            json!({"id":"a","n": 9_007_199_254_740_993_i64}),
            json!({"id":"b","n": 9_007_199_254_740_992_i64}),
        ];
        let out = o.apply(docs, "id", num_ty).unwrap();
        let ids: Vec<_> = out
            .iter()
            .map(|d| d["id"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(ids, vec!["b", "a"]);
    }

    #[test]
    fn ties_break_by_id_ascending() {
        let o = QueryOptions::parse(Some(r#"{"sort":[["n","asc"]]}"#)).unwrap();
        let docs = vec![json!({"id":"z","n":1}), json!({"id":"a","n":1})];
        let out = o.apply(docs, "id", num_ty).unwrap();
        let ids: Vec<_> = out
            .iter()
            .map(|d| d["id"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(ids, vec!["a", "z"]);
    }

    #[test]
    fn offset_and_limit_after_sort() {
        let o =
            QueryOptions::parse(Some(r#"{"sort":[["n","asc"]],"offset":1,"limit":2}"#)).unwrap();
        let docs = vec![
            json!({"id":"a","n":4}),
            json!({"id":"b","n":1}),
            json!({"id":"c","n":3}),
            json!({"id":"d","n":2}),
        ];
        let out = o.apply(docs, "id", num_ty).unwrap();
        let ns: Vec<_> = out.iter().map(|d| d["n"].as_i64().unwrap()).collect();
        assert_eq!(ns, vec![2, 3]);
    }

    #[test]
    fn limit_zero_is_empty_and_offset_past_end_is_empty() {
        let z = QueryOptions::parse(Some(r#"{"limit":0}"#)).unwrap();
        assert_eq!(
            z.apply(vec![json!({"id":"a"})], "id", num_ty)
                .unwrap()
                .len(),
            0
        );
        let past = QueryOptions::parse(Some(r#"{"offset":9}"#)).unwrap();
        assert_eq!(
            past.apply(vec![json!({"id":"a"})], "id", num_ty)
                .unwrap()
                .len(),
            0
        );
    }

    #[test]
    fn rejects_sort_on_unknown_field() {
        let o = QueryOptions::parse(Some(r#"{"sort":[["x","asc"]]}"#)).unwrap();
        let err = o.apply(vec![], "id", |_| None).unwrap_err();
        assert!(matches!(err, crate::error::NookError::Schema { .. }));
    }

    #[test]
    fn rejects_sort_on_array_field() {
        let o = QueryOptions::parse(Some(r#"{"sort":[["tags","asc"]]}"#)).unwrap();
        let arr = Box::leak(Box::new(FieldType::Array(Box::new(FieldType::String))));
        let err = o.apply(vec![], "id", |_| Some(arr)).unwrap_err();
        assert!(matches!(err, crate::error::NookError::Schema { .. }));
    }
    #[test]
    fn sorts_mixed_integers_and_floats_near_2_pow_53_without_panicking() {
        // Found by fuzzing: an exact integer comparison mixed with a rounded
        // float one is not a total order, and `sort_by` panics on it.
        let values = [
            "9007199254740992",
            "9007199254740993",
            "9007199254740992.0",
            "9007199254740994",
            "9007199254740991",
            "9007199254740993.0",
        ];
        // The value order the fuzzer used; a simple cycle does not trip the
        // order check in `sort_by`.
        let picks = "2135004024041003301043040155404430104123140424510445120450404135";
        let docs: Vec<serde_json::Value> = picks
            .bytes()
            .enumerate()
            .map(|(i, p)| {
                let n: serde_json::Value =
                    serde_json::from_str(values[usize::from(p - b'0')]).unwrap();
                json!({"id": format!("{i:03}"), "n": n})
            })
            .collect();
        let o = QueryOptions::parse(Some(r#"{"sort":[["n","asc"]]}"#)).unwrap();
        let out = o.apply(docs, "id", num_ty).unwrap();
        let ns: Vec<f64> = out.iter().map(|d| d["n"].as_f64().unwrap()).collect();
        assert!(ns.windows(2).all(|w| w[0] <= w[1]));
        let pos = |want: &str| {
            let want: serde_json::Value = serde_json::from_str(want).unwrap();
            out.iter().position(|d| d["n"] == want).unwrap()
        };
        assert!(pos("9007199254740992") < pos("9007199254740993"));
        assert!(pos("9007199254740993") < pos("9007199254740994"));
    }

    #[test]
    fn compares_integers_and_floats_exactly() {
        let n = |s: &str| serde_json::from_str::<serde_json::Number>(s).unwrap();
        assert_eq!(
            cmp_numbers(&n("9007199254740993"), &n("9007199254740992.0")),
            Ordering::Greater
        );
        assert_eq!(
            cmp_numbers(&n("9007199254740992.0"), &n("9007199254740992")),
            Ordering::Equal
        );
        assert_eq!(cmp_numbers(&n("1"), &n("1.5")), Ordering::Less);
        assert_eq!(cmp_numbers(&n("-2"), &n("-1.5")), Ordering::Less);
        assert_eq!(
            cmp_numbers(&n("18446744073709551615"), &n("1e300")),
            Ordering::Less
        );
        assert_eq!(
            cmp_numbers(&n("-9223372036854775808"), &n("-1e300")),
            Ordering::Greater
        );
        assert_eq!(cmp_numbers(&n("0"), &n("-0.0")), Ordering::Equal);
    }
}
