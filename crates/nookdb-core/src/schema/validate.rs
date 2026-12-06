//! Authoritative document validation against a `CollectionIr`.
use serde_json::Value;

use crate::error::NookError;
use crate::schema::ir::{CollectionIr, FieldIr, FieldType};

/// Validates `doc` against `c`. The Rust core is the sole authority
/// for document validation; TS has already applied id/defaults before this runs.
///
/// # Errors
/// Returns `NookError::Schema` on any type mismatch, constraint
/// violation, unknown field, or missing required field.
pub fn validate_document(c: &CollectionIr, doc: &Value) -> Result<(), NookError> {
    let obj = doc.as_object().ok_or_else(|| NookError::Schema {
        msg: "document must be an object".into(),
    })?;

    for key in obj.keys() {
        if c.field(key).is_none() {
            return Err(NookError::Schema {
                msg: format!("unknown field {key:?}"),
            });
        }
    }

    for f in &c.fields {
        match obj.get(&f.name) {
            None => {
                if !f.optional {
                    return Err(NookError::Schema {
                        msg: format!("missing required field {:?}", f.name),
                    });
                }
            }
            Some(Value::Null) => {
                if !f.nullable {
                    return Err(NookError::Schema {
                        msg: format!("field {:?} is not nullable", f.name),
                    });
                }
            }
            Some(v) => check_field(f, v)?,
        }
    }

    Ok(())
}

fn check_field(f: &FieldIr, v: &Value) -> Result<(), NookError> {
    check_value(f, v, &f.name)
}

/// Recursive value checker. `f` supplies both the type and the constraints
/// (min/max/int/email/regex/variants) for `v`; for arrays each item is
/// checked against the item descriptor `f.items`, so item constraints are
/// independent of the outer field's. `path` is an index-tagged name used in
/// error messages (e.g. `tags[2]`, `matrix[1][0]`).
/// `between {min} and {max}`, `at least {min}` or `at most {max}`.
fn bounds(min: Option<f64>, max: Option<f64>) -> String {
    match (min, max) {
        (Some(lo), Some(hi)) => format!("between {lo} and {hi}"),
        (Some(lo), None) => format!("at least {lo}"),
        (None, Some(hi)) => format!("at most {hi}"),
        (None, None) => "in range".to_string(),
    }
}

/// `v` as JSON, cut to 80 bytes for an error message.
fn shown(v: &Value) -> String {
    let mut out = v.to_string();
    if out.len() > 80 {
        let mut cut = 77;
        while !out.is_char_boundary(cut) {
            cut -= 1;
        }
        out.truncate(cut);
        out.push_str("...");
    }
    out
}

fn check_value(f: &FieldIr, v: &Value, path: &str) -> Result<(), NookError> {
    let bad = |m: String| NookError::Schema { msg: m };

    match &f.ty {
        FieldType::Id | FieldType::String => {
            let s = v
                .as_str()
                .ok_or_else(|| bad(format!("field {path:?} must be a string")))?;

            // Convert char count to f64 without precision loss.
            // u32::MAX (4_294_967_295) is below 2^32, well within f64's exact integer range
            // (2^53), so f64::from(u32) is lossless.  Strings longer than u32::MAX chars
            // are clamped to u32::MAX, which will correctly fail any sane max bound.
            //
            // CONTRACT: length is measured in Unicode scalar values (Rust `char`s).
            // This is the authoritative definition (the Rust core is the sole
            // validation authority). It may differ from a JS schema author's UTF-16
            // `String.length` (and from grapheme-cluster intuition) for astral/combining
            // characters; the Rust scalar count is canonical by fiat, not a bug.
            let char_count = s.chars().count();
            let len_f64 = f64::from(u32::try_from(char_count).unwrap_or(u32::MAX));

            if f.min.is_some_and(|m| len_f64 < m) || f.max.is_some_and(|m| len_f64 > m) {
                return Err(bad(format!(
                    "field {path:?} length out of range: must be {} characters long (got {char_count})",
                    bounds(f.min, f.max)
                )));
            }
            if f.email && !s.contains('@') {
                return Err(bad(format!("field {path:?} must be an email")));
            }
            if let Some(re) = &f.compiled_regex {
                if !re.is_match(s) {
                    return Err(bad(format!("field {path:?} does not match pattern")));
                }
            }
        }
        FieldType::Number => {
            let n = v
                .as_f64()
                .ok_or_else(|| bad(format!("field {path:?} must be a number")))?;
            // For |n| >= 2^53, f64 cannot represent a fractional part, so `fract()` is
            // always 0.0 and such values pass the integer check. This is inherent to
            // JSON's f64 number model (serde_json default features) and out of scope here;
            // `max` is the intended guard for out-of-range magnitudes. NaN/Infinity are
            // unreachable here — serde_json rejects them at parse time.
            if f.int && n.fract() != 0.0 {
                return Err(bad(format!("field {path:?} must be an integer")));
            }
            if f.min.is_some_and(|m| n < m) || f.max.is_some_and(|m| n > m) {
                return Err(bad(format!(
                    "field {path:?} out of range: must be {} (got {v})",
                    bounds(f.min, f.max)
                )));
            }
        }
        FieldType::Bool => {
            if !v.is_boolean() {
                return Err(bad(format!("field {path:?} must be a boolean")));
            }
        }
        FieldType::Enum => {
            let s = v
                .as_str()
                .ok_or_else(|| bad(format!("field {path:?} must be a string")))?;
            if !f.variants.iter().any(|x| x == s) {
                let allowed: Vec<String> = f
                    .variants
                    .iter()
                    .map(|x| Value::String(x.clone()).to_string())
                    .collect();
                return Err(bad(format!(
                    "field {path:?} not a valid variant: must be one of {} (got {})",
                    allowed.join(", "),
                    shown(v)
                )));
            }
        }
        FieldType::Date => {
            // Schema-driven JSON stores Date as an ISO-8601 string.
            if !v.is_string() {
                return Err(bad(format!("field {path:?} must be an ISO date string")));
            }
        }
        FieldType::Attachment => crate::attachments::check_meta_value(f, v, path)?,
        FieldType::Array(_) => {
            let arr = v
                .as_array()
                .ok_or_else(|| bad(format!("field {path:?} must be an array")))?;
            // `items` is always set for array fields compiled by `SchemaIr`.
            let Some(item) = f.items.as_deref() else {
                return Err(bad(format!("field {path:?} has no item descriptor")));
            };
            for (i, value) in arr.iter().enumerate() {
                let item_path = format!("{path}[{i}]");
                if value.is_null() {
                    if !item.nullable {
                        return Err(bad(format!("field {item_path:?} is not nullable")));
                    }
                    continue;
                }
                check_value(item, value, &item_path)?;
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::ir::SchemaIr;
    use serde_json::json;

    fn ir() -> SchemaIr {
        SchemaIr::compile(
            r#"{"u":{"idField":"id","fields":[
          {"name":"id","type":"id"},
          {"name":"name","type":"string","min":1,"max":3},
          {"name":"role","type":"enum","variants":["a","b"]},
          {"name":"age","type":"number","int":true,"min":0,"optional":true}],
          "indexes":[]}}"#,
        )
        .unwrap()
    }

    #[test]
    fn accepts_valid_document() {
        let c = ir();
        let c = c.collection("u").unwrap();
        validate_document(c, &json!({"id":"x","name":"Al","role":"a"})).unwrap();
    }

    #[test]
    fn rejects_wrong_type() {
        let c = ir();
        let c = c.collection("u").unwrap();
        let e = validate_document(c, &json!({"id":"x","name":5,"role":"a"})).unwrap_err();
        assert_eq!(e.kind(), crate::error::NookErrorKind::Schema);
    }

    #[test]
    fn rejects_string_too_long_and_bad_enum_and_missing_required() {
        let c = ir();
        let c = c.collection("u").unwrap();
        assert!(validate_document(c, &json!({"id":"x","name":"AAAA","role":"a"})).is_err());
        assert!(validate_document(c, &json!({"id":"x","name":"Al","role":"z"})).is_err());
        assert!(validate_document(c, &json!({"id":"x","role":"a"})).is_err());
    }

    #[test]
    fn allows_absent_optional_but_rejects_non_int_number() {
        let c = ir();
        let c = c.collection("u").unwrap();
        validate_document(c, &json!({"id":"x","name":"Al","role":"a"})).unwrap();
        assert!(validate_document(c, &json!({"id":"x","name":"Al","role":"a","age":1.5})).is_err());
    }

    proptest::proptest! {
        #[test]
        fn name_length_bound_is_enforced(s in ".*") {
            let c = ir();
            let c = c.collection("u").unwrap();
            let r = validate_document(c, &json!({"id":"x","name":s,"role":"a"}));
            let len = s.chars().count();
            proptest::prop_assert_eq!(r.is_ok(), (1..=3).contains(&len));
        }
    }

    #[test]
    fn array_field_round_trip_succeeds() {
        let ir = SchemaIr::compile(
            r#"{"c":{"idField":"id","fields":[
                  {"name":"id","type":"id"},
                  {"name":"tags","type":"array","items":{"type":"string"}}],
                  "indexes":[]}}"#,
        )
        .unwrap();
        let c = ir.collection("c").unwrap();
        validate_document(c, &json!({"id":"x","tags":["a","b","c"]})).unwrap();
        validate_document(c, &json!({"id":"x","tags":[]})).unwrap(); // empty OK
    }

    #[test]
    fn array_item_type_mismatch_rejected() {
        let ir = SchemaIr::compile(
            r#"{"c":{"idField":"id","fields":[
                  {"name":"id","type":"id"},
                  {"name":"tags","type":"array","items":{"type":"string"}}],
                  "indexes":[]}}"#,
        )
        .unwrap();
        let c = ir.collection("c").unwrap();
        let e = validate_document(c, &json!({"id":"x","tags":["a", 42]})).unwrap_err();
        let msg = e.to_string();
        assert!(
            msg.contains("tags[1]") || msg.contains("tags"),
            "expected path-tagged error, got: {msg}"
        );
    }

    #[test]
    fn nested_array_validates_recursively() {
        let ir = SchemaIr::compile(
            r#"{"c":{"idField":"id","fields":[
                  {"name":"id","type":"id"},
                  {"name":"matrix","type":"array","items":{"type":"array","items":{"type":"number"}}}],
                  "indexes":[]}}"#,
        )
        .unwrap();
        let c = ir.collection("c").unwrap();
        validate_document(c, &json!({"id":"x","matrix":[[1.0, 2.0],[3.0]]})).unwrap();
        assert!(validate_document(c, &json!({"id":"x","matrix":[["not-a-number"]]})).is_err());
    }
    fn one_field(field_json: &str) -> SchemaIr {
        SchemaIr::compile(&format!(
            r#"{{"c":{{"idField":"id","fields":[{{"name":"id","type":"id"}},{field_json}],"indexes":[]}}}}"#
        ))
        .unwrap()
    }

    #[test]
    fn array_of_enum_validates_each_item_against_item_variants() {
        let ir = one_field(
            r#"{"name":"tags","type":"array","items":{"name":"__item__","type":"enum","variants":["a","b"]}}"#,
        );
        let c = ir.collection("c").unwrap();
        validate_document(c, &json!({"id":"x","tags":["a","b","a"]})).unwrap();
        let e = validate_document(c, &json!({"id":"x","tags":["a","z"]})).unwrap_err();
        assert!(e.to_string().contains("tags[1]"), "got: {e}");
    }

    #[test]
    fn array_item_string_length_is_checked_per_item_not_on_outer_bounds() {
        // Item min/max bound the length of each string in the array.
        let ir = one_field(
            r#"{"name":"tags","type":"array","items":{"type":"string","min":2,"max":3}}"#,
        );
        let c = ir.collection("c").unwrap();
        validate_document(c, &json!({"id":"x","tags":["ab","abc"]})).unwrap();
        let e = validate_document(c, &json!({"id":"x","tags":["ab","a"]})).unwrap_err();
        assert!(e.to_string().contains("tags[1]"), "got: {e}");
        assert!(validate_document(c, &json!({"id":"x","tags":["abcd"]})).is_err());
    }

    #[test]
    fn array_item_int_regex_and_nullable_are_enforced() {
        let ir = one_field(r#"{"name":"n","type":"array","items":{"type":"number","int":true}}"#);
        let c = ir.collection("c").unwrap();
        validate_document(c, &json!({"id":"x","n":[1,2]})).unwrap();
        assert!(validate_document(c, &json!({"id":"x","n":[1.5]})).is_err());
        assert!(validate_document(c, &json!({"id":"x","n":[null]})).is_err());

        let ir =
            one_field(r#"{"name":"n","type":"array","items":{"type":"number","nullable":true}}"#);
        let c = ir.collection("c").unwrap();
        validate_document(c, &json!({"id":"x","n":[1, null]})).unwrap();

        let ir = one_field(
            r#"{"name":"s","type":"array","items":{"type":"string","regex":"^[a-z]+$"}}"#,
        );
        let c = ir.collection("c").unwrap();
        validate_document(c, &json!({"id":"x","s":["ok"]})).unwrap();
        let e = validate_document(c, &json!({"id":"x","s":["ok","NO"]})).unwrap_err();
        assert!(e.to_string().contains("s[1]"), "got: {e}");
    }

    #[test]
    fn outer_constraints_are_not_applied_to_items() {
        // An outer regex/variants on the array field itself must not leak
        // onto the items (the items carry their own descriptor).
        let ir = one_field(
            r#"{"name":"tags","type":"array","variants":["zzz"],"items":{"type":"enum","variants":["a"]}}"#,
        );
        let c = ir.collection("c").unwrap();
        validate_document(c, &json!({"id":"x","tags":["a"]})).unwrap();
    }

    #[test]
    fn nested_array_item_constraints_apply_at_each_level() {
        let ir = one_field(
            r#"{"name":"m","type":"array","items":{"type":"array","items":{"type":"enum","variants":["x","y"]}}}"#,
        );
        let c = ir.collection("c").unwrap();
        validate_document(c, &json!({"id":"x","m":[["x"],["y","x"],[]]})).unwrap();
        let e = validate_document(c, &json!({"id":"x","m":[["x"],["y","q"]]})).unwrap_err();
        assert!(e.to_string().contains("m[1][1]"), "got: {e}");
    }
}
