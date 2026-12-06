//! Compile-time checks of reference fields, run by
//! [`SchemaIr::compile`](crate::schema::ir::SchemaIr::compile) once every
//! collection is compiled.
use std::collections::BTreeMap;

use crate::error::NookError;
use crate::schema::ir::{CollectionIr, FieldIr, InboundRef, IndexIr, OnDelete};

/// Checks every reference field of `collections`, adds the index each one
/// needs and returns the reverse map: target collection -> the references
/// pointing at it.
///
/// # Errors
///
/// `NookError::Schema` when a reference targets an undeclared collection,
/// uses `setNull` without being nullable, sits inside an array, or has a
/// relation name that clashes with another field or relation of its
/// collection.
pub fn link(
    collections: &mut BTreeMap<String, CollectionIr>,
) -> Result<BTreeMap<String, Vec<InboundRef>>, NookError> {
    let bad = |msg: String| NookError::Schema { msg };
    let mut inbound: BTreeMap<String, Vec<InboundRef>> = BTreeMap::new();
    let mut new_indexes: Vec<(String, String)> = Vec::new();
    for (cname, c) in collections.iter() {
        let mut relations: BTreeMap<&str, &str> = BTreeMap::new();
        for f in &c.fields {
            if nested_reference(f) {
                return Err(bad(format!(
                    "array field {:?} in collection {cname:?} holds references; arrays of \
                     references are not supported (use a join collection with one reference \
                     per document instead)",
                    f.name
                )));
            }
            let Some(r) = &f.reference else { continue };
            if !collections.contains_key(&r.collection) {
                return Err(bad(format!(
                    "field {:?} in collection {cname:?} references collection {:?}, \
                     which is not declared in the schema",
                    f.name, r.collection
                )));
            }
            if r.on_delete == OnDelete::SetNull && !f.nullable {
                return Err(bad(format!(
                    "field {:?} in collection {cname:?} uses onDelete \"setNull\" but is not \
                     nullable (add .nullable())",
                    f.name
                )));
            }
            if r.relation != f.name && c.field(&r.relation).is_some() {
                return Err(bad(format!(
                    "relation {:?} of field {:?} in collection {cname:?} has the name of \
                     another field (choose another name with `as`)",
                    r.relation, f.name
                )));
            }
            if let Some(other) = relations.insert(&r.relation, &f.name) {
                return Err(bad(format!(
                    "fields {other:?} and {:?} in collection {cname:?} both define relation \
                     {:?} (choose another name with `as`)",
                    f.name, r.relation
                )));
            }
            if !c.indexes.iter().any(|i| i.fields.first() == Some(&f.name)) {
                new_indexes.push((cname.clone(), f.name.clone()));
            }
            inbound
                .entry(r.collection.clone())
                .or_default()
                .push(InboundRef {
                    collection: cname.clone(),
                    field: f.name.clone(),
                    on_delete: r.on_delete,
                });
        }
    }
    for (cname, field) in new_indexes {
        if let Some(c) = collections.get_mut(&cname) {
            let plaintext = c.field(&field).is_some_and(|f| f.plaintext);
            c.indexes.push(IndexIr {
                fields: vec![field],
                unique: false,
                plaintext: vec![plaintext],
            });
        }
    }
    Ok(inbound)
}

/// `true` when an array item descriptor of `f` (at any depth) is a
/// reference.
fn nested_reference(f: &FieldIr) -> bool {
    f.items
        .as_deref()
        .is_some_and(|i| i.reference.is_some() || nested_reference(i))
}
