//! Update operators for [`crate::collection::Collection::update`].
//!
//! An update is a JSON object of operators, each mapping field names to an
//! operand:
//!
//! | operator | effect |
//! | -------- | ------ |
//! | `$set`   | sets the field to the operand |
//! | `$unset` | removes the field (the operand is ignored; `true` by convention); may name a field the schema no longer declares |
//! | `$inc`   | adds the numeric operand to the field (a missing field counts as 0) |
//! | `$push`  | appends the operand, or every item of `{ "$each": [...] }`, to an array field (created when missing) |
//! | `$pull`  | removes every array element equal to the operand |
//!
//! An object without any `$` key is shorthand for `$set`. Field names are
//! top-level schema fields: dotted paths are rejected because the schema has
//! no nested object type.
//!
//! [`UpdateSpec::parse`] checks the operators against the collection schema
//! once; [`UpdateSpec::apply`] then computes the new version of each matched
//! document. The caller validates the result against the schema.

use serde_json::{Map, Number, Value};

use crate::error::NookError;
use crate::schema::ir::{CollectionIr, FieldType};

/// The update operators accepted by [`UpdateSpec::parse`].
pub const UPDATE_OPERATORS: [&str; 5] = ["$set", "$unset", "$inc", "$push", "$pull"];

/// What one update does to one field.
#[derive(Debug, Clone, PartialEq)]
enum Action {
    Set(Value),
    Unset,
    Inc(Number),
    Push(Vec<Value>),
    Pull(Value),
}

/// A parsed, schema-checked update: one action per field.
#[derive(Debug, Clone, PartialEq)]
pub struct UpdateSpec {
    actions: Vec<(String, Action)>,
}

const fn invalid(msg: String) -> NookError {
    NookError::InvalidArg { msg }
}

fn id_change_error(id_field: &str) -> NookError {
    NookError::Schema {
        msg: format!("cannot change id field {id_field:?} in update"),
    }
}

impl UpdateSpec {
    /// Parses `ops` for a document of collection `ir`.
    ///
    /// # Errors
    ///
    /// - `NookError::InvalidArg` when `ops` is not an object, mixes `$`
    ///   operators with plain fields, uses an unknown operator, gives an
    ///   operator a non-object operand, names a field twice, uses a dotted
    ///   path, applies `$inc` to a non-number field or a non-number operand,
    ///   or applies `$push` / `$pull` to a non-array field.
    /// - `NookError::Schema` when a field is not declared by the schema
    ///   (except under `$unset`, which may remove a field the schema no
    ///   longer declares), or an operator other than `$set` targets the id
    ///   field.
    pub fn parse(ops: &Value, ir: &CollectionIr) -> Result<Self, NookError> {
        let obj = ops.as_object().ok_or_else(|| {
            invalid(format!(
                "update must be an object of operators or fields, got {ops}"
            ))
        })?;
        let has_op = obj.keys().any(|k| k.starts_with('$'));
        let has_plain = obj.keys().any(|k| !k.starts_with('$'));
        if has_op && has_plain {
            return Err(invalid(format!(
                "update mixes operators with plain fields; use either a plain object \
                 (shorthand for $set) or only operators ({})",
                UPDATE_OPERATORS.join(" ")
            )));
        }
        let mut spec = Self {
            actions: Vec::new(),
        };
        if !has_op {
            for (field, v) in obj {
                spec.add(ir, "$set", field, v)?;
            }
            return Ok(spec);
        }
        for (op, operand) in obj {
            if !UPDATE_OPERATORS.contains(&op.as_str()) {
                return Err(invalid(format!(
                    "unsupported update operator {op:?} (supported: {})",
                    UPDATE_OPERATORS.join(" ")
                )));
            }
            let fields = operand.as_object().ok_or_else(|| {
                invalid(format!(
                    "update operator {op:?} expects an object of fields, got {operand}"
                ))
            })?;
            for (field, v) in fields {
                spec.add(ir, op, field, v)?;
            }
        }
        Ok(spec)
    }

    fn add(
        &mut self,
        ir: &CollectionIr,
        op: &str,
        field: &str,
        v: &Value,
    ) -> Result<(), NookError> {
        if field.is_empty() || field.starts_with('$') {
            return Err(invalid(format!(
                "invalid field name {field:?} in update operator {op:?}"
            )));
        }
        if field.contains('.') {
            return Err(invalid(format!(
                "dotted path {field:?} is not supported in updates: schema fields are \
                 top-level, so set the whole field instead"
            )));
        }
        if self.actions.iter().any(|(f, _)| f == field) {
            return Err(invalid(format!(
                "field {field:?} appears more than once in the update"
            )));
        }
        if field == ir.id_field && op != "$set" {
            return Err(id_change_error(&ir.id_field));
        }
        let Some(fi) = ir.field(field) else {
            // Removing a field the schema no longer declares is how stored
            // documents get rid of it; every other operator needs a field.
            if op == "$unset" {
                self.actions.push((field.to_string(), Action::Unset));
                return Ok(());
            }
            return Err(NookError::Schema {
                msg: format!("unknown field {field:?}"),
            });
        };
        let is_array = matches!(fi.ty, FieldType::Array(_));
        let action = match op {
            "$set" => Action::Set(v.clone()),
            "$unset" => Action::Unset,
            "$inc" => {
                if fi.ty != FieldType::Number {
                    return Err(invalid(format!(
                        "$inc needs a number field, but {field:?} is not one"
                    )));
                }
                let Value::Number(n) = v else {
                    return Err(invalid(format!(
                        "$inc on {field:?} expects a number, got {v}"
                    )));
                };
                Action::Inc(n.clone())
            }
            "$push" => {
                if !is_array {
                    return Err(invalid(format!(
                        "$push needs an array field, but {field:?} is not one"
                    )));
                }
                Action::Push(push_items(field, v)?)
            }
            // `$pull`; `parse` only passes the five known operators.
            _ => {
                if !is_array {
                    return Err(invalid(format!(
                        "$pull needs an array field, but {field:?} is not one"
                    )));
                }
                if v.as_object()
                    .is_some_and(|o| o.keys().any(|k| k.starts_with('$')))
                {
                    return Err(invalid(format!(
                        "$pull on {field:?} removes elements equal to its operand; \
                         conditions such as {v} are not supported"
                    )));
                }
                Action::Pull(v.clone())
            }
        };
        self.actions.push((field.to_string(), action));
        Ok(())
    }

    /// Returns `true` when the update changes nothing (no fields).
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.actions.is_empty()
    }

    /// Computes the updated version of `doc`. `id_field` is the collection's
    /// id field: `$set` may repeat its current value but not change it.
    ///
    /// # Errors
    ///
    /// - `NookError::Schema` when `doc` is not an object or the update would
    ///   change its id.
    /// - `NookError::InvalidArg` when `$inc` meets a non-number value or
    ///   overflows, or `$push` / `$pull` meet a non-array value.
    pub fn apply(&self, doc: &Value, id_field: &str) -> Result<Value, NookError> {
        let mut out: Map<String, Value> = doc
            .as_object()
            .ok_or_else(|| NookError::Schema {
                msg: "document must be an object".into(),
            })?
            .clone();
        for (field, action) in &self.actions {
            match action {
                Action::Set(v) => {
                    if field == id_field && out.get(field) != Some(v) {
                        return Err(id_change_error(id_field));
                    }
                    out.insert(field.clone(), v.clone());
                }
                Action::Unset => {
                    out.remove(field);
                }
                Action::Inc(by) => {
                    let next = match out.get(field) {
                        None => by.clone(),
                        Some(Value::Number(cur)) => add_numbers(field, cur, by)?,
                        Some(other) => {
                            return Err(invalid(format!(
                                "cannot $inc field {field:?}: its value {other} is not a number"
                            )));
                        }
                    };
                    out.insert(field.clone(), Value::Number(next));
                }
                Action::Push(items) => match out.get_mut(field) {
                    None => {
                        out.insert(field.clone(), Value::Array(items.clone()));
                    }
                    Some(Value::Array(arr)) => arr.extend(items.iter().cloned()),
                    Some(other) => {
                        return Err(invalid(format!(
                            "cannot $push to field {field:?}: its value {other} is not an array"
                        )));
                    }
                },
                Action::Pull(v) => match out.get_mut(field) {
                    None => {}
                    Some(Value::Array(arr)) => arr.retain(|e| e != v),
                    Some(other) => {
                        return Err(invalid(format!(
                            "cannot $pull from field {field:?}: its value {other} is not an array"
                        )));
                    }
                },
            }
        }
        Ok(Value::Object(out))
    }
}

/// The values a `$push` operand appends: the items of `{ "$each": [...] }`,
/// or the operand itself.
fn push_items(field: &str, v: &Value) -> Result<Vec<Value>, NookError> {
    let Some(obj) = v.as_object() else {
        return Ok(vec![v.clone()]);
    };
    if !obj.keys().any(|k| k.starts_with('$')) {
        return Ok(vec![v.clone()]);
    }
    match (obj.len(), obj.get("$each")) {
        (1, Some(Value::Array(items))) => Ok(items.clone()),
        (1, Some(other)) => Err(invalid(format!(
            "$push $each on {field:?} expects an array, got {other}"
        ))),
        _ => Err(invalid(format!(
            "unsupported $push modifier in {v} on {field:?} (supported: $each)"
        ))),
    }
}

/// `a + b`, exact for integers and in `f64` otherwise.
fn add_numbers(field: &str, a: &Number, b: &Number) -> Result<Number, NookError> {
    let overflow = || invalid(format!("$inc on {field:?} overflows"));
    if let (Some(x), Some(y)) = (a.as_i64(), b.as_i64()) {
        return x.checked_add(y).map(Number::from).ok_or_else(overflow);
    }
    let (Some(x), Some(y)) = (a.as_f64(), b.as_f64()) else {
        return Err(overflow());
    };
    Number::from_f64(x + y).ok_or_else(overflow)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::NookErrorKind;
    use crate::schema::ir::SchemaIr;
    use serde_json::json;

    fn ir() -> SchemaIr {
        SchemaIr::compile(
            r#"{"u":{"idField":"id","fields":[
              {"name":"id","type":"id"},
              {"name":"name","type":"string"},
              {"name":"age","type":"number","optional":true},
              {"name":"tags","type":"array","items":{"type":"string"},"optional":true}],
              "indexes":[]}}"#,
        )
        .unwrap()
    }

    fn apply(ops: &Value, doc: &Value) -> Result<Value, NookError> {
        let ir = ir();
        let c = ir.collection("u").unwrap();
        UpdateSpec::parse(ops, c)?.apply(doc, &c.id_field)
    }

    fn kind(r: Result<Value, NookError>) -> NookErrorKind {
        r.unwrap_err().kind()
    }

    fn doc() -> Value {
        json!({"id":"1","name":"a","age":3,"tags":["x","y","x"]})
    }

    #[test]
    fn set_replaces_fields_and_plain_object_means_set() {
        let want = json!({"id":"1","name":"b","age":3,"tags":["x","y","x"]});
        assert_eq!(apply(&json!({"$set":{"name":"b"}}), &doc()).unwrap(), want);
        assert_eq!(apply(&json!({"name":"b"}), &doc()).unwrap(), want);
    }

    #[test]
    fn unset_removes_a_field() {
        let got = apply(&json!({"$unset":{"age":true}}), &doc()).unwrap();
        assert_eq!(got, json!({"id":"1","name":"a","tags":["x","y","x"]}));
    }

    #[test]
    fn inc_adds_and_treats_missing_as_zero() {
        let got = apply(&json!({"$inc":{"age":2}}), &doc()).unwrap();
        assert_eq!(got["age"], json!(5));
        let got = apply(&json!({"$inc":{"age":-1.5}}), &doc()).unwrap();
        assert_eq!(got["age"], json!(1.5));
        let got = apply(&json!({"$inc":{"age":4}}), &json!({"id":"1","name":"a"})).unwrap();
        assert_eq!(got["age"], json!(4));
    }

    #[test]
    fn inc_rejects_non_numbers_and_overflow() {
        assert_eq!(
            kind(apply(&json!({"$inc":{"age":"1"}}), &doc())),
            NookErrorKind::InvalidArg
        );
        assert_eq!(
            kind(apply(&json!({"$inc":{"name":1}}), &doc())),
            NookErrorKind::InvalidArg
        );
        let big = json!({"id":"1","name":"a","age":i64::MAX});
        assert_eq!(
            kind(apply(&json!({"$inc":{"age":1}}), &big)),
            NookErrorKind::InvalidArg
        );
        let null_age = json!({"id":"1","name":"a","age":null});
        assert_eq!(
            kind(apply(&json!({"$inc":{"age":1}}), &null_age)),
            NookErrorKind::InvalidArg
        );
    }

    #[test]
    fn push_appends_one_value_or_each() {
        let got = apply(&json!({"$push":{"tags":"z"}}), &doc()).unwrap();
        assert_eq!(got["tags"], json!(["x", "y", "x", "z"]));
        let got = apply(&json!({"$push":{"tags":{"$each":["p","q"]}}}), &doc()).unwrap();
        assert_eq!(got["tags"], json!(["x", "y", "x", "p", "q"]));
        let got = apply(
            &json!({"$push":{"tags":"z"}}),
            &json!({"id":"1","name":"a"}),
        )
        .unwrap();
        assert_eq!(got["tags"], json!(["z"]));
        assert_eq!(
            kind(apply(&json!({"$push":{"tags":{"$each":"p"}}}), &doc())),
            NookErrorKind::InvalidArg
        );
        assert_eq!(
            kind(apply(&json!({"$push":{"tags":{"$slice":1}}}), &doc())),
            NookErrorKind::InvalidArg
        );
        assert_eq!(
            kind(apply(&json!({"$push":{"name":"z"}}), &doc())),
            NookErrorKind::InvalidArg
        );
    }

    #[test]
    fn pull_removes_every_equal_element() {
        let got = apply(&json!({"$pull":{"tags":"x"}}), &doc()).unwrap();
        assert_eq!(got["tags"], json!(["y"]));
        let got = apply(
            &json!({"$pull":{"tags":"x"}}),
            &json!({"id":"1","name":"a"}),
        )
        .unwrap();
        assert_eq!(got, json!({"id":"1","name":"a"}));
        assert_eq!(
            kind(apply(&json!({"$pull":{"tags":{"$in":["x"]}}}), &doc())),
            NookErrorKind::InvalidArg
        );
        assert_eq!(
            kind(apply(&json!({"$pull":{"age":1}}), &doc())),
            NookErrorKind::InvalidArg
        );
    }

    #[test]
    fn several_operators_apply_together() {
        let got = apply(
            &json!({"$set":{"name":"b"},"$inc":{"age":1},"$pull":{"tags":"y"}}),
            &doc(),
        )
        .unwrap();
        assert_eq!(got, json!({"id":"1","name":"b","age":4,"tags":["x","x"]}));
    }

    #[test]
    fn malformed_updates_are_invalid_arg() {
        for ops in [
            json!(["$set"]),
            json!({"$set":{"name":"b"},"age":1}),
            json!({"$rename":{"name":"n"}}),
            json!({"$set":"name"}),
            json!({"$set":{"name":"b"},"$unset":{"name":true}}),
            json!({"$set":{"address.city":"x"}}),
            json!({"$set":{"":1}}),
        ] {
            assert_eq!(
                kind(apply(&ops, &doc())),
                NookErrorKind::InvalidArg,
                "{ops}"
            );
        }
    }

    #[test]
    fn dotted_path_error_says_it_is_unsupported() {
        let e = apply(&json!({"$set":{"address.city":"x"}}), &doc()).unwrap_err();
        assert!(e.to_string().contains("dotted path"), "{e}");
    }

    #[test]
    fn unknown_field_is_schema_error_except_for_unset() {
        assert_eq!(
            kind(apply(&json!({"$set":{"nope":1}}), &doc())),
            NookErrorKind::Schema
        );
        assert_eq!(
            kind(apply(&json!({"$inc":{"nope":1}}), &doc())),
            NookErrorKind::Schema
        );
        // A field the schema no longer declares can be removed.
        let stale = json!({"id":"1","name":"a","old":true});
        assert_eq!(
            apply(&json!({"$unset":{"old":true}}), &stale).unwrap(),
            json!({"id":"1","name":"a"})
        );
    }

    #[test]
    fn id_field_can_be_repeated_but_not_changed() {
        assert_eq!(
            apply(&json!({"id":"1","name":"b"}), &doc()).unwrap()["name"],
            json!("b")
        );
        assert_eq!(
            kind(apply(&json!({"id":"2"}), &doc())),
            NookErrorKind::Schema
        );
        assert_eq!(
            kind(apply(&json!({"$unset":{"id":true}}), &doc())),
            NookErrorKind::Schema
        );
    }

    #[test]
    fn empty_update_is_a_no_op() {
        let ir = ir();
        let spec = UpdateSpec::parse(&json!({}), ir.collection("u").unwrap()).unwrap();
        assert!(spec.is_empty());
        assert_eq!(spec.apply(&doc(), "id").unwrap(), doc());
    }
}
