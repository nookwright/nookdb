//! Reference fields on a [`Collection`]: integrity checks on write, the
//! `onDelete` rules on delete, and `include` on read. See
//! [`crate::relations`] for the behaviour.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use serde_json::{json, Value};

use super::{parse_json, Collection, DocSource, Hit};
use crate::error::NookError;
use crate::query::QueryOptions;
use crate::schema::ir::{InboundRef, OnDelete};
use crate::storage::WriteTx;
use crate::update::UpdateSpec;

/// `id` as a JSON string literal, for messages.
fn quoted(id: &str) -> String {
    Value::String(id.to_string()).to_string()
}

impl Collection<'_> {
    /// Checks that every reference of `doc` points at a document stored in
    /// `tx`. With `old` (a rewrite of `old` into `doc`), only references
    /// whose value changed are checked. Absent and `null` references are
    /// not checked.
    ///
    /// # Errors
    ///
    /// `NookError::Reference` naming the document, the field and the
    /// missing target; storage errors.
    pub(super) fn check_references(
        &self,
        tx: &WriteTx<'_>,
        doc: &Value,
        old: Option<&Value>,
    ) -> Result<(), NookError> {
        for (field, r) in self.ir.references() {
            let Some(Value::String(target)) = doc.get(&field.name) else {
                continue;
            };
            if old.is_some_and(|o| o.get(&field.name) == doc.get(&field.name)) {
                continue;
            }
            // Ids never contain NUL (inserts reject it), so such a value
            // cannot name a stored document.
            let exists =
                !target.contains('\0') && tx.get(&r.collection, target.as_bytes())?.is_some();
            if !exists {
                let id = self.doc_id(doc).unwrap_or_default();
                return Err(NookError::Reference {
                    msg: format!(
                        "{} {}: field {:?} references {} {}, which does not exist",
                        self.name,
                        quoted(id),
                        field.name,
                        r.collection,
                        quoted(target),
                    ),
                });
            }
        }
        Ok(())
    }

    /// Deletes `victims` (documents of this collection that other
    /// documents may reference) and applies the `onDelete` rule of every
    /// reference to them, all in `tx`:
    ///
    /// 1. The set of documents to delete is closed over `cascade`
    ///    references, collection by collection. Each document is visited
    ///    once, so reference cycles (a document referencing itself, two
    ///    collections cascading into each other) terminate.
    /// 2. A `restrict` reference from a document outside that set fails the
    ///    whole delete.
    /// 3. `setNull` references from documents outside the set are set to
    ///    `null` (through the update path: validated, indexed, timestamped).
    /// 4. Every document of the set is deleted.
    ///
    /// Returns how many documents of this collection were removed, cascaded
    /// ones included.
    pub(super) fn delete_referenced_in_tx(
        &self,
        tx: &mut WriteTx<'_>,
        victims: Vec<Value>,
    ) -> Result<usize, NookError> {
        let none = QueryOptions::default();
        // Collection -> id -> document, for every document to delete.
        let mut doomed: BTreeMap<String, BTreeMap<String, Value>> = BTreeMap::new();
        // (reference, referencing documents) to check / null afterwards.
        let mut restricts: Vec<(&InboundRef, Vec<Value>)> = Vec::new();
        let mut set_nulls: Vec<(&InboundRef, Vec<Value>, Vec<String>)> = Vec::new();
        let mut queue: Vec<(String, Vec<Value>)> = vec![(self.name.clone(), victims)];

        while let Some((cname, docs)) = queue.pop() {
            let c = Collection::new(self.db, self.schema, &cname)?;
            let set = doomed.entry(cname.clone()).or_default();
            let mut fresh: Vec<String> = Vec::new();
            for d in docs {
                let id = c.doc_id(&d)?.to_string();
                if let std::collections::btree_map::Entry::Vacant(slot) = set.entry(id) {
                    fresh.push(slot.key().clone());
                    slot.insert(d);
                }
            }
            if fresh.is_empty() {
                continue;
            }
            for inbound in self.schema.inbound_refs(&cname) {
                let rc = Collection::new(self.db, self.schema, &inbound.collection)?;
                let filter = json!({ inbound.field.as_str(): { "$in": &fresh } });
                let referrers = rc.find_from(&*tx, &filter, &none)?;
                if referrers.is_empty() {
                    continue;
                }
                match inbound.on_delete {
                    OnDelete::Cascade => queue.push((inbound.collection.clone(), referrers)),
                    OnDelete::Restrict => restricts.push((inbound, referrers)),
                    OnDelete::SetNull => set_nulls.push((inbound, referrers, fresh.clone())),
                }
            }
        }

        let is_doomed = |collection: &str, id: &str| {
            doomed
                .get(collection)
                .is_some_and(|set| set.contains_key(id))
        };

        for (inbound, referrers) in &restricts {
            let rc = Collection::new(self.db, self.schema, &inbound.collection)?;
            for r in referrers {
                let rid = rc.doc_id(r)?;
                if is_doomed(&inbound.collection, rid) {
                    continue;
                }
                let target = r
                    .get(&inbound.field)
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let target_coll = self
                    .schema
                    .collection(&inbound.collection)
                    .and_then(|c| c.field(&inbound.field))
                    .and_then(|f| f.reference.as_ref())
                    .map_or("", |r| r.collection.as_str());
                return Err(NookError::Reference {
                    msg: format!(
                        "cannot delete {target_coll} {}: {} {} references it through field {:?} \
                         (onDelete: restrict)",
                        quoted(target),
                        inbound.collection,
                        quoted(rid),
                        inbound.field,
                    ),
                });
            }
        }

        for (inbound, referrers, targets) in &set_nulls {
            let rc = Collection::new(self.db, self.schema, &inbound.collection)?;
            let mut ids = Vec::new();
            for r in referrers {
                let rid = rc.doc_id(r)?;
                if !is_doomed(&inbound.collection, rid) {
                    ids.push(rid.to_string());
                }
            }
            if ids.is_empty() {
                continue;
            }
            let spec =
                UpdateSpec::parse(&json!({ "$set": { inbound.field.as_str(): null } }), rc.ir)?;
            let filter = json!({
                rc.ir.id_field.as_str(): { "$in": ids },
                inbound.field.as_str(): { "$in": targets },
            });
            rc.apply_update_in_tx(tx, &filter, &spec)?;
        }

        let mut removed = 0;
        for (cname, docs) in &doomed {
            let c = Collection::new(self.db, self.schema, cname)?;
            let docs: Vec<Value> = docs.values().cloned().collect();
            let n = c.delete_victims_in_tx(tx, &docs)?;
            if *cname == self.name {
                removed = n;
            }
        }
        Ok(removed)
    }

    /// Adds to every hit the documents of the relations named in
    /// `include`, read from `src` (the snapshot or transaction the hits
    /// came from). Each distinct referenced document is read once, however
    /// many hits reference it. A reference that is absent, `null` or points
    /// at no document adds `null`.
    ///
    /// # Errors
    ///
    /// `NookError::InvalidArg` when a name is not a relation of this
    /// collection; storage and corruption errors.
    pub(super) fn attach_includes<S: DocSource + ?Sized>(
        &self,
        src: &S,
        hits: Vec<Hit>,
        include: &[String],
    ) -> Result<Vec<Hit>, NookError> {
        if include.is_empty() {
            return Ok(hits);
        }
        let mut relations = Vec::with_capacity(include.len());
        let mut seen = BTreeSet::new();
        for name in include {
            let Some((field, r)) = self.ir.relation(name) else {
                let known: Vec<&str> = self
                    .ir
                    .references()
                    .map(|(_, r)| r.relation.as_str())
                    .collect();
                return Err(NookError::InvalidArg {
                    msg: format!(
                        "cannot include {name:?}: collection {:?} has no such relation{}",
                        self.name,
                        if known.is_empty() {
                            " (it has no references)".to_string()
                        } else {
                            format!(" (relations: {})", known.join(", "))
                        }
                    ),
                });
            };
            if seen.insert(name.as_str()) {
                relations.push((field.name.as_str(), r));
            }
        }
        let mut docs: Vec<Value> = hits
            .into_iter()
            .map(Hit::into_value)
            .collect::<Result<_, _>>()?;
        // Read every relation's documents before changing any result
        // document: a relation named like its field replaces the id.
        let mut found: Vec<HashMap<String, Value>> = Vec::with_capacity(relations.len());
        for (field, r) in &relations {
            let mut targets: HashMap<String, Value> = HashMap::new();
            for doc in &docs {
                let Some(Value::String(id)) = doc.get(*field) else {
                    continue;
                };
                if targets.contains_key(id) {
                    continue;
                }
                let target = if id.contains('\0') {
                    None
                } else {
                    src.get_doc(&r.collection, id.as_bytes())?
                };
                let value = match target {
                    Some(bytes) => parse_json(&self.stored_json(&bytes)?)?,
                    None => Value::Null,
                };
                targets.insert(id.clone(), value);
            }
            found.push(targets);
        }
        for doc in &mut docs {
            let values: Vec<Value> = relations
                .iter()
                .zip(&found)
                .map(|((field, _), targets)| {
                    doc.get(*field)
                        .and_then(Value::as_str)
                        .and_then(|id| targets.get(id))
                        .cloned()
                        .unwrap_or(Value::Null)
                })
                .collect();
            if let Value::Object(obj) = doc {
                for ((_, r), value) in relations.iter().zip(values) {
                    obj.insert(r.relation.clone(), value);
                }
            }
        }
        docs.into_iter()
            .map(|doc| {
                let json = serde_json::to_vec(&doc).map_err(|e| NookError::Corruption {
                    msg: format!("cannot serialize document: {e}"),
                })?;
                Ok(Hit {
                    json,
                    doc: Some(doc),
                })
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::collections::BTreeMap;

    use serde_json::json;

    use super::super::{Collection, DocSource};
    use crate::database::Database;
    use crate::error::NookError;
    use crate::query::QueryOptions;
    use crate::schema::ir::SchemaIr;
    use crate::storage::{Entry, ReadTx};

    /// A read snapshot that counts point reads per collection.
    struct Counting<'t> {
        tx: &'t ReadTx,
        gets: RefCell<BTreeMap<String, usize>>,
    }

    impl DocSource for Counting<'_> {
        fn crypto(&self) -> Option<&crate::crypto::Keyring> {
            self.tx.crypto()
        }
        fn get_doc(&self, collection: &str, key: &[u8]) -> Result<Option<Vec<u8>>, NookError> {
            *self
                .gets
                .borrow_mut()
                .entry(collection.to_string())
                .or_default() += 1;
            self.tx.get_doc(collection, key)
        }
        fn list_docs(&self, collection: &str) -> Result<Vec<Entry>, NookError> {
            self.tx.list_docs(collection)
        }
        fn index_values(&self, lo: &[u8], hi: &[u8]) -> Result<Vec<Vec<u8>>, NookError> {
            self.tx.index_values(lo, hi)
        }
        fn index_entries(&self, lo: &[u8], hi: &[u8]) -> Result<Vec<Entry>, NookError> {
            self.tx.index_entries(lo, hi)
        }
        fn index_count(&self, lo: &[u8], hi: &[u8]) -> Result<usize, NookError> {
            self.tx.index_count(lo, hi)
        }
        fn count_docs(&self, collection: &str) -> Result<usize, NookError> {
            self.tx.count_docs(collection)
        }
    }

    #[test]
    fn include_reads_each_distinct_target_once() {
        let db = Database::open_in_memory().unwrap();
        let ir = SchemaIr::compile(
            r#"{"users":{"idField":"id","fields":[{"name":"id","type":"id"}]},
                "posts":{"idField":"id","fields":[{"name":"id","type":"id"},
                  {"name":"authorId","type":"ref","ref":{"collection":"users"}}]}}"#,
        )
        .unwrap();
        let users = Collection::new(&db, &ir, "users").unwrap();
        let posts = Collection::new(&db, &ir, "posts").unwrap();
        for u in 0..3 {
            users.insert(&json!({ "id": format!("u{u}") })).unwrap();
        }
        // 30 posts over 3 authors.
        let docs: Vec<_> = (0..30)
            .map(|i| json!({ "id": format!("p{i:02}"), "authorId": format!("u{}", i % 3) }))
            .collect();
        posts.insert_many(&docs).unwrap();

        let opts = QueryOptions {
            include: vec!["author".to_string(), "author".to_string()],
            ..QueryOptions::default()
        };
        let (hits, reads) = db
            .read(|tx| {
                let src = Counting {
                    tx,
                    gets: RefCell::new(BTreeMap::new()),
                };
                let hits = posts.read_hits(&src, &json!({}), &opts)?;
                Ok((hits, src.gets.into_inner()))
            })
            .unwrap();
        assert_eq!(hits.len(), 30);
        assert_eq!(
            reads.get("users"),
            Some(&3),
            "one read per distinct author: {reads:?}"
        );
        for h in hits {
            let doc = h.into_value().unwrap();
            assert_eq!(doc["author"]["id"], doc["authorId"]);
        }
    }
}
