//! Filter validation and per-document matching.
//!
//! A filter is a JSON object. Each key is a field name, `$or` or `$and`:
//!
//! - `field: value` matches when the field equals `value` (an object
//!   without `$` keys is a plain value);
//! - `field: { op: operand, ... }` matches when every operator matches;
//! - `$or: [filter, ...]` matches when any sub-filter matches, `$and` when
//!   all do. Both take a non-empty array of filter objects and nest.
//!
//! Equality treats numbers numerically (`1` equals `1.0`); everything else
//! is JSON equality. Range operators compare a number with a number or a
//! string with a string (by Unicode code point); values of other or mixed
//! types never match. A missing field matches only `$ne`, `$nin` and
//! `$exists: false`.
use std::cmp::Ordering;

use serde_json::{Map, Value};

use crate::error::NookError;
use crate::query::cmp_numbers;

/// Field operators accepted inside a filter condition object.
pub(crate) const FIELD_OPERATORS: [&str; 11] = [
    "$ne",
    "$in",
    "$nin",
    "$gt",
    "$gte",
    "$lt",
    "$lte",
    "$exists",
    "$startsWith",
    "$contains",
    "$all",
];

/// Logical operators accepted as filter keys.
pub(crate) const LOGICAL_OPERATORS: [&str; 2] = ["$or", "$and"];

fn supported() -> String {
    format!(
        "field operators: {}; logical: {}",
        FIELD_OPERATORS.join(" "),
        LOGICAL_OPERATORS.join(" ")
    )
}

const fn invalid(msg: String) -> NookError {
    NookError::InvalidArg { msg }
}

/// Rejects filters that would otherwise silently match nothing: unknown
/// `$` operators (top-level or per field), operator objects that mix in
/// plain keys, and operands of the wrong shape. A filter that is not an
/// object matches every document (kept for compatibility).
///
/// # Errors
///
/// `NookError::InvalidArg` naming the offending operator or key.
pub(crate) fn validate_filter(filter: &Value) -> Result<(), NookError> {
    filter.as_object().map_or(Ok(()), validate_object)
}

fn validate_object(obj: &Map<String, Value>) -> Result<(), NookError> {
    for (key, cond) in obj {
        if LOGICAL_OPERATORS.contains(&key.as_str()) {
            validate_logical(key, cond)?;
        } else if key.starts_with('$') {
            return Err(invalid(format!(
                "unsupported top-level filter operator {key:?}; field operators apply to a \
                 field, e.g. {{ field: {{ \"$ne\": value }} }} ({})",
                supported()
            )));
        } else {
            validate_condition(key, cond)?;
        }
    }
    Ok(())
}

fn validate_logical(op: &str, operand: &Value) -> Result<(), NookError> {
    let items = match operand.as_array() {
        Some(items) if !items.is_empty() => items,
        _ => {
            return Err(invalid(format!(
                "filter operator {op:?} expects a non-empty array of filter objects, \
                 got {operand}"
            )))
        }
    };
    for item in items {
        let Some(sub) = item.as_object() else {
            return Err(invalid(format!(
                "filter operator {op:?} expects a non-empty array of filter objects, \
                 got the item {item}"
            )));
        };
        validate_object(sub)?;
    }
    Ok(())
}

/// `true` when `cond` is an operator object (has at least one `$` key).
pub(crate) fn is_operator_object(cond: &Value) -> bool {
    cond.as_object()
        .is_some_and(|ops| ops.keys().any(|k| k.starts_with('$')))
}

fn validate_condition(field: &str, cond: &Value) -> Result<(), NookError> {
    let Value::Object(ops) = cond else {
        return Ok(());
    };
    if !is_operator_object(cond) {
        // A plain object value is bare equality.
        return Ok(());
    }
    for (op, want) in ops {
        let expected = match op.as_str() {
            "$ne" => None,
            "$in" | "$nin" => (!want.is_array()).then_some("an array"),
            "$exists" => (!want.is_boolean()).then_some("a boolean"),
            "$gt" | "$gte" | "$lt" | "$lte" => {
                (!(want.is_number() || want.is_string())).then_some("a number or a string")
            }
            "$startsWith" => (!want.is_string()).then_some("a string"),
            "$contains" => want.is_object().then_some("a value that is not an object"),
            "$all" => want
                .as_array()
                .is_none_or(Vec::is_empty)
                .then_some("a non-empty array"),
            _ if op.starts_with('$') => {
                return Err(invalid(format!(
                    "unsupported filter operator {op:?} on field {field:?} ({})",
                    supported()
                )));
            }
            _ => {
                return Err(invalid(format!(
                    "filter condition on field {field:?} mixes operators with the plain key \
                     {op:?}; use only operators ({})",
                    supported()
                )));
            }
        };
        if let Some(expected) = expected {
            return Err(invalid(format!(
                "filter operator {op:?} on field {field:?} expects {expected}, got {want}"
            )));
        }
    }
    Ok(())
}

/// Equality used by every filter operator: numbers compare numerically,
/// arrays and objects element-wise with the same rule, everything else by
/// JSON equality.
#[must_use]
pub(crate) fn values_equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => cmp_numbers(x, y) == Ordering::Equal,
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(p, q)| values_equal(p, q))
        }
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len()
                && x.iter()
                    .all(|(k, v)| y.get(k).is_some_and(|w| values_equal(v, w)))
        }
        _ => a == b,
    }
}

/// Orders two values of the same comparable type: numbers numerically,
/// strings by Unicode code point. `None` for any other pair.
#[must_use]
pub(crate) fn compare_same_type(a: &Value, b: &Value) -> Option<Ordering> {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => Some(cmp_numbers(x, y)),
        (Value::String(x), Value::String(y)) => Some(x.cmp(y)),
        _ => None,
    }
}

/// Returns `true` when `doc` satisfies `filter`. Callers run
/// [`validate_filter`] first; an operator this function does not know
/// never matches.
#[must_use]
pub(crate) fn matches(doc: &Value, filter: &Value) -> bool {
    filter
        .as_object()
        .is_none_or(|obj| matches_object(doc, obj))
}

fn matches_object(doc: &Value, obj: &Map<String, Value>) -> bool {
    obj.iter().all(|(key, cond)| match key.as_str() {
        "$or" => cond.as_array().is_some_and(|subs| {
            subs.iter()
                .any(|s| s.as_object().is_some_and(|o| matches_object(doc, o)))
        }),
        "$and" => cond.as_array().is_some_and(|subs| {
            subs.iter()
                .all(|s| s.as_object().is_some_and(|o| matches_object(doc, o)))
        }),
        field => matches_condition(doc.get(field), cond),
    })
}

/// `true` when the field value `actual` (`None` if missing) satisfies one
/// field condition.
#[must_use]
pub(crate) fn matches_condition(actual: Option<&Value>, cond: &Value) -> bool {
    let Value::Object(ops) = cond else {
        return actual.is_some_and(|v| values_equal(v, cond));
    };
    if !is_operator_object(cond) {
        return actual.is_some_and(|v| values_equal(v, cond));
    }
    ops.iter()
        .all(|(op, want)| matches_operator(actual, op, want))
}

fn matches_operator(actual: Option<&Value>, op: &str, want: &Value) -> bool {
    let in_list = |list: &Value, v: &Value| {
        list.as_array()
            .is_some_and(|a| a.iter().any(|w| values_equal(v, w)))
    };
    match op {
        "$ne" => !actual.is_some_and(|v| values_equal(v, want)),
        "$exists" => want.as_bool().unwrap_or(true) == actual.is_some(),
        "$in" => want.is_array() && actual.is_some_and(|v| in_list(want, v)),
        "$nin" => want.is_array() && !actual.is_some_and(|v| in_list(want, v)),
        "$gt" | "$gte" | "$lt" | "$lte" => actual
            .and_then(|v| compare_same_type(v, want))
            .is_some_and(|ord| match op {
                "$gt" => ord == Ordering::Greater,
                "$gte" => ord != Ordering::Less,
                "$lt" => ord == Ordering::Less,
                _ => ord != Ordering::Greater,
            }),
        "$startsWith" => match (actual, want) {
            (Some(Value::String(s)), Value::String(p)) => s.starts_with(p.as_str()),
            _ => false,
        },
        "$contains" => match actual {
            Some(Value::Array(items)) => items.iter().any(|v| values_equal(v, want)),
            _ => false,
        },
        "$all" => match (actual, want) {
            (Some(Value::Array(items)), Value::Array(wanted)) => {
                !wanted.is_empty()
                    && wanted
                        .iter()
                        .all(|w| items.iter().any(|v| values_equal(v, w)))
            }
            _ => false,
        },
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn m(doc: &Value, filter: &Value) -> bool {
        validate_filter(filter).unwrap();
        matches(doc, filter)
    }

    fn err(filter: &Value) -> String {
        let e = validate_filter(filter).unwrap_err();
        assert_eq!(e.kind(), crate::error::NookErrorKind::InvalidArg, "{e}");
        e.to_string()
    }

    #[test]
    fn equality_is_numeric_for_numbers() {
        let d = json!({"n": 1.0, "a": [1, 2.0], "s": "x"});
        assert!(m(&d, &json!({"n": 1})));
        assert!(m(&d, &json!({"a": [1.0, 2]})));
        assert!(m(&d, &json!({"n": {"$in": [3, 1]}})));
        assert!(!m(&d, &json!({"n": {"$ne": 1}})));
        assert!(!m(&d, &json!({"n": {"$nin": [1]}})));
        assert!(!m(&d, &json!({"n": "1"})));
        assert!(m(&json!({"n": -0.0}), &json!({"n": 0})));
    }

    #[test]
    fn range_operators_compare_numbers_and_strings_of_the_same_type() {
        let d = json!({"n": 5, "s": "banana", "b": true});
        assert!(m(&d, &json!({"n": {"$gt": 4, "$lte": 5}})));
        assert!(!m(&d, &json!({"n": {"$gt": 5}})));
        assert!(m(&d, &json!({"s": {"$gt": "apple", "$lt": "cherry"}})));
        assert!(m(&d, &json!({"s": {"$gte": "banana"}})));
        assert!(!m(&d, &json!({"s": {"$gt": "banana"}})));
        // mixed types never match, in either direction
        assert!(!m(&d, &json!({"n": {"$gt": "1"}})));
        assert!(!m(&d, &json!({"n": {"$lt": "1"}})));
        assert!(!m(&d, &json!({"s": {"$gt": 1}})));
        assert!(!m(&d, &json!({"s": {"$lt": 1}})));
        assert!(!m(&d, &json!({"b": {"$gte": 0}})));
        assert!(!m(&d, &json!({"missing": {"$lt": 9}})));
    }

    #[test]
    fn string_order_is_by_code_point() {
        // U+FF5E sorts before U+1F600 by code point (and UTF-8 bytes), the
        // opposite of UTF-16 code unit order.
        let d = json!({"s": "\u{ff5e}"});
        assert!(m(&d, &json!({"s": {"$lt": "\u{1F600}"}})));
        assert!(m(&json!({"s": "Z"}), &json!({"s": {"$lt": "a"}})));
    }

    #[test]
    fn iso_dates_compare_in_time_order() {
        let d = json!({"at": "2026-03-01T10:00:00.000Z"});
        assert!(m(
            &d,
            &json!({"at": {"$gte": "2026-03-01T00:00:00.000Z", "$lt": "2026-03-02T00:00:00.000Z"}})
        ));
        assert!(!m(&d, &json!({"at": {"$gt": "2026-03-01T10:00:00.001Z"}})));
    }

    #[test]
    fn starts_with_matches_strings_only() {
        assert!(m(
            &json!({"s": "nookdb"}),
            &json!({"s": {"$startsWith": "nook"}})
        ));
        assert!(m(&json!({"s": "nook"}), &json!({"s": {"$startsWith": ""}})));
        assert!(!m(
            &json!({"s": "no"}),
            &json!({"s": {"$startsWith": "nook"}})
        ));
        assert!(!m(&json!({"s": 5}), &json!({"s": {"$startsWith": "5"}})));
        assert!(!m(&json!({}), &json!({"s": {"$startsWith": ""}})));
    }

    #[test]
    fn contains_and_all_match_array_items() {
        let d = json!({"tags": ["a", "b", 3]});
        assert!(m(&d, &json!({"tags": {"$contains": "a"}})));
        assert!(m(&d, &json!({"tags": {"$contains": 3.0}})));
        assert!(!m(&d, &json!({"tags": {"$contains": "z"}})));
        assert!(m(&d, &json!({"tags": {"$all": ["b", "a"]}})));
        assert!(!m(&d, &json!({"tags": {"$all": ["a", "z"]}})));
        // a non-array field never matches
        assert!(!m(
            &json!({"tags": "a"}),
            &json!({"tags": {"$contains": "a"}})
        ));
        assert!(!m(&json!({}), &json!({"tags": {"$all": ["a"]}})));
    }

    #[test]
    fn or_and_nest() {
        let d = json!({"a": 1, "b": "x"});
        assert!(m(&d, &json!({"$or": [{"a": 2}, {"b": "x"}]})));
        assert!(!m(&d, &json!({"$or": [{"a": 2}, {"b": "y"}]})));
        assert!(m(
            &d,
            &json!({"$and": [{"a": 1}, {"b": {"$startsWith": "x"}}]})
        ));
        assert!(!m(&d, &json!({"$and": [{"a": 1}, {"b": "y"}]})));
        assert!(m(
            &d,
            &json!({"a": {"$gte": 1}, "$or": [{"b": "q"}, {"$and": [{"a": 1}, {"$or": [{"b": "x"}]}]}]})
        ));
        assert!(m(&d, &json!({"$or": [{}]})));
    }

    #[test]
    fn missing_fields() {
        let d = json!({});
        assert!(m(&d, &json!({"x": {"$ne": 1}})));
        assert!(m(&d, &json!({"x": {"$nin": [1]}})));
        assert!(m(&d, &json!({"x": {"$exists": false}})));
        assert!(!m(&d, &json!({"x": null})));
        assert!(!m(&d, &json!({"x": {"$in": [null]}})));
    }

    #[test]
    fn rejects_bad_shapes_with_clear_messages() {
        assert!(err(&json!({"$or": []})).contains("non-empty array of filter objects"));
        assert!(err(&json!({"$and": {"a": 1}})).contains("$and"));
        assert!(err(&json!({"$or": [1]})).contains("the item 1"));
        assert!(err(&json!({"$or": [{"a": {"$bogus": 1}}]})).contains("$bogus"));
        assert!(err(&json!({"$nor": [{"a": 1}]})).contains("$nor"));
        assert!(err(&json!({"a": {"$gt": true}})).contains("a number or a string"));
        assert!(err(&json!({"a": {"$lte": null}})).contains("$lte"));
        assert!(err(&json!({"a": {"$startsWith": 1}})).contains("expects a string"));
        assert!(err(&json!({"a": {"$contains": {"x": 1}}})).contains("not an object"));
        assert!(err(&json!({"a": {"$all": []}})).contains("non-empty array"));
        assert!(err(&json!({"a": {"$all": "x"}})).contains("non-empty array"));
        assert!(err(&json!({"a": {"$in": 1}})).contains("an array"));
        assert!(err(&json!({"a": {"$exists": 1}})).contains("a boolean"));
        assert!(err(&json!({"a": {"$ne": 1, "x": 1}})).contains("\"x\""));
        // The message lists every supported operator.
        let msg = err(&json!({"a": {"$regex": "x"}}));
        for op in FIELD_OPERATORS.iter().chain(LOGICAL_OPERATORS.iter()) {
            assert!(msg.contains(op), "{msg} should list {op}");
        }
    }

    #[test]
    fn non_object_filters_match_everything() {
        assert!(m(&json!({"a": 1}), &json!(null)));
        assert!(m(&json!({"a": 1}), &json!([1])));
    }
}
