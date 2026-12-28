//! Filter operators, index range scans, composite indexes, sort served by an
//! index, index-only counts and `explain`.
//!
//! Most checks run the same query against two collections holding the same
//! documents, `a` (indexed) and `b` (no indexes), so every index path is
//! compared with the full scan.

use nookdb_core::collection::{Collection, Explain};
use nookdb_core::index::engine::put_doc_entry;
use nookdb_core::index::sync_indexes;
use nookdb_core::planner::PlanKind;
use nookdb_core::query::{QueryOptions, SortDir};
use nookdb_core::schema::ir::SchemaIr;
use nookdb_core::{Database, NookErrorKind};
use proptest::prelude::*;
use serde_json::{json, Value};

const FIELDS: &str = r#"[
    {"name":"id","type":"id"},
    {"name":"name","type":"string"},
    {"name":"n","type":"number"},
    {"name":"at","type":"date"},
    {"name":"kind","type":"enum","variants":["x","y","z"]},
    {"name":"flag","type":"boolean"},
    {"name":"tags","type":"array","optional":true,"items":{"type":"string"}}]"#;

fn schema() -> SchemaIr {
    SchemaIr::compile(&format!(
        r#"{{
        "a":{{"idField":"id","fields":{FIELDS},"indexes":[
            {{"field":"name"}},{{"field":"n"}},{{"field":"at"}},
            {{"fields":["kind","n"]}},{{"fields":["flag","kind","name"],"unique":true}}]}},
        "b":{{"idField":"id","fields":{FIELDS},"indexes":[]}}}}"#
    ))
    .unwrap()
}

struct Fixture {
    db: Database,
    schema: SchemaIr,
}

impl Fixture {
    fn new() -> Self {
        let db = Database::open_in_memory().unwrap();
        let schema = schema();
        sync_indexes(&db, &schema).unwrap();
        Self { db, schema }
    }

    fn a(&self) -> Collection<'_> {
        Collection::new(&self.db, &self.schema, "a").unwrap()
    }

    fn b(&self) -> Collection<'_> {
        Collection::new(&self.db, &self.schema, "b").unwrap()
    }

    /// Inserts `doc` into both collections; both must agree.
    fn insert(&self, doc: &Value) -> bool {
        let ra = self.a().insert(doc);
        let rb = self.b().insert(doc);
        // `b` has no unique index, so only `a` may refuse a duplicate.
        match (ra, rb) {
            (Ok(()), Ok(())) => true,
            (Err(e), Ok(())) => {
                assert_eq!(e.kind(), NookErrorKind::Conflict, "{e}");
                self.b().delete(&json!({"id": doc["id"]})).unwrap();
                false
            }
            (ra, rb) => panic!("insert disagrees: {ra:?} / {rb:?}"),
        }
    }

    fn seed(&self) {
        let rows = [
            (
                "1",
                "apple",
                json!(3),
                "2026-01-05T10:00:00.000Z",
                "x",
                true,
                json!(["red", "fruit"]),
            ),
            (
                "2",
                "apricot",
                json!(-1.5),
                "2026-01-01T00:00:00.000Z",
                "y",
                false,
                json!(["fruit"]),
            ),
            (
                "3",
                "banana",
                json!(10),
                "2025-12-31T23:59:59.999Z",
                "x",
                false,
                json!([]),
            ),
            (
                "4",
                "Banana",
                json!(3),
                "2026-02-01T00:00:00.000Z",
                "z",
                true,
                json!(["yellow"]),
            ),
            (
                "5",
                "a\u{0}b",
                json!(0),
                "2026-01-05T10:00:00.001Z",
                "x",
                false,
                json!(["red"]),
            ),
            (
                "6",
                "ab",
                json!(7),
                "2026-03-01T00:00:00.000Z",
                "y",
                true,
                Value::Null,
            ),
            (
                "7",
                "cherry",
                json!(3.0),
                "2026-01-02T00:00:00.000Z",
                "x",
                true,
                json!(["red", "small"]),
            ),
        ];
        for (id, name, n, at, kind, flag, tags) in rows {
            let mut doc =
                json!({"id": id, "name": name, "n": n, "at": at, "kind": kind, "flag": flag});
            if !tags.is_null() {
                doc["tags"] = tags;
            }
            assert!(self.insert(&doc));
        }
    }

    /// Runs `filter` / `opts` on both collections; results, counts and the
    /// order must be identical. Returns the ids and `a`'s plan.
    fn check(&self, filter: &Value, opts: &QueryOptions) -> (Vec<String>, Explain) {
        let fa = self.a().find_with(filter, opts).unwrap();
        let fb = self.b().find_with(filter, opts).unwrap();
        let (ia, ib) = if opts.has_sort() {
            (ids(&fa), ids(&fb))
        } else {
            (sorted(ids(&fa)), sorted(ids(&fb)))
        };
        assert_eq!(ia, ib, "indexed and plain disagree for {filter} {opts:?}");
        let ca = self.a().count_with(filter, opts).unwrap();
        let cb = self.b().count_with(filter, opts).unwrap();
        assert_eq!(ca, fa.len(), "count != find for {filter}");
        assert_eq!(cb, fb.len());
        let explain = self.a().explain_with(filter, opts).unwrap();
        assert_eq!(explain.returned, fa.len());
        (ia, explain)
    }
}

fn ids(docs: &[Value]) -> Vec<String> {
    docs.iter()
        .map(|d| d["id"].as_str().unwrap().to_string())
        .collect()
}

fn sorted(mut v: Vec<String>) -> Vec<String> {
    v.sort();
    v
}

fn opts(s: &str) -> QueryOptions {
    QueryOptions::parse(Some(s)).unwrap()
}

fn none() -> QueryOptions {
    QueryOptions::default()
}

fn index_of(e: &Explain) -> Option<Vec<&str>> {
    e.index
        .as_ref()
        .map(|v| v.iter().map(String::as_str).collect())
}

#[test]
fn string_ranges_use_the_index() {
    let f = Fixture::new();
    f.seed();
    let (got, e) = f.check(&json!({"name": {"$gte": "apple", "$lt": "b"}}), &none());
    assert_eq!(got, vec!["1", "2"]);
    assert_eq!(
        (e.kind, index_of(&e)),
        (PlanKind::Range, Some(vec!["name"]))
    );
    assert!(!e.residual);
    // Code point order: uppercase sorts before lowercase.
    let (got, _) = f.check(&json!({"name": {"$lt": "a"}}), &none());
    assert_eq!(got, vec!["4"]);
    // "a\0b" sits between "a" and "ab".
    let (got, _) = f.check(&json!({"name": {"$gt": "a", "$lt": "ab"}}), &none());
    assert_eq!(got, vec!["5"]);
    let (got, _) = f.check(&json!({"name": {"$gt": "a\u{0}b", "$lte": "ab"}}), &none());
    assert_eq!(got, vec!["6"]);
}

#[test]
fn date_ranges_compare_iso_strings_in_time_order() {
    let f = Fixture::new();
    f.seed();
    let (got, e) = f.check(
        &json!({"at": {"$gte": "2026-01-01T00:00:00.000Z", "$lt": "2026-01-05T10:00:00.001Z"}}),
        &none(),
    );
    assert_eq!(got, vec!["1", "2", "7"]);
    assert_eq!(e.kind, PlanKind::Range);
    let (got, _) = f.check(&json!({"at": {"$gt": "2026-02-01T00:00:00.000Z"}}), &none());
    assert_eq!(got, vec!["6"]);
}

#[test]
fn number_ranges_mix_integers_and_floats() {
    let f = Fixture::new();
    f.seed();
    let (got, e) = f.check(&json!({"n": {"$gte": 3, "$lte": 3.0}}), &none());
    assert_eq!(got, vec!["1", "4", "7"]);
    assert_eq!(e.kind, PlanKind::Range);
    let (got, _) = f.check(&json!({"n": {"$gt": -2, "$lt": 0.5}}), &none());
    assert_eq!(got, vec!["2", "5"]);
    // Equality is numeric: 3 matches 3.0.
    let (got, e) = f.check(&json!({"n": 3.0}), &none());
    assert_eq!(got, vec!["1", "4", "7"]);
    assert_eq!(e.kind, PlanKind::Eq);
}

#[test]
fn mixed_type_ranges_match_nothing() {
    let f = Fixture::new();
    f.seed();
    for filter in [
        json!({"n": {"$gt": "1"}}),
        json!({"name": {"$lt": 100}}),
        json!({"n": {"$gt": 1, "$lt": "z"}}),
        json!({"flag": {"$gte": 0}}),
    ] {
        let (got, _) = f.check(&filter, &none());
        assert!(got.is_empty(), "{filter} matched {got:?}");
    }
}

#[test]
fn starts_with_uses_a_prefix_range() {
    let f = Fixture::new();
    f.seed();
    let (got, e) = f.check(&json!({"name": {"$startsWith": "ap"}}), &none());
    assert_eq!(got, vec!["1", "2"]);
    assert_eq!(e.kind, PlanKind::Prefix);
    assert!(!e.residual);
    let (got, _) = f.check(&json!({"name": {"$startsWith": "a"}}), &none());
    assert_eq!(got, vec!["1", "2", "5", "6"]);
    let (got, _) = f.check(&json!({"name": {"$startsWith": "a\u{0}"}}), &none());
    assert_eq!(got, vec!["5"]);
    let (got, _) = f.check(&json!({"name": {"$startsWith": ""}}), &none());
    assert_eq!(got.len(), 7);
    let (got, e) = f.check(
        &json!({"name": {"$startsWith": "a", "$gt": "apple"}}),
        &none(),
    );
    assert_eq!(got, vec!["2"]);
    assert_eq!(e.kind, PlanKind::Range);
}

#[test]
fn in_reads_one_range_per_value() {
    let f = Fixture::new();
    f.seed();
    let (got, e) = f.check(
        &json!({"name": {"$in": ["cherry", "apple", "nope", "apple"]}}),
        &none(),
    );
    assert_eq!(got, vec!["1", "7"]);
    assert_eq!(e.kind, PlanKind::In);
    assert!(!e.residual);
    assert_eq!(e.examined, 2);
}

#[test]
fn contains_and_all_on_array_fields() {
    let f = Fixture::new();
    f.seed();
    let (got, e) = f.check(&json!({"tags": {"$contains": "red"}}), &none());
    assert_eq!(got, vec!["1", "5", "7"]);
    assert_eq!(e.kind, PlanKind::Scan);
    let (got, _) = f.check(&json!({"tags": {"$all": ["red", "fruit"]}}), &none());
    assert_eq!(got, vec!["1"]);
    let (got, _) = f.check(&json!({"tags": {"$all": ["red"]}, "kind": "x"}), &none());
    assert_eq!(got, vec!["1", "5", "7"]);
}

#[test]
fn or_and_combine_and_nest() {
    let f = Fixture::new();
    f.seed();
    let (got, e) = f.check(
        &json!({"$or": [{"name": "apple"}, {"n": {"$gt": 5}}]}),
        &none(),
    );
    assert_eq!(got, vec!["1", "3", "6"]);
    assert!(e.residual);
    let (got, e) = f.check(
        &json!({"$and": [{"name": {"$startsWith": "a"}}, {"$or": [{"kind": "y"}, {"flag": true}]}]}),
        &none(),
    );
    assert_eq!(got, vec!["1", "2", "6"]);
    assert_eq!(e.kind, PlanKind::Prefix);
    assert!(e.residual);
    // `$and` members join the conjunction the planner sees.
    let (got, e) = f.check(&json!({"$and": [{"kind": "x"}, {"n": 3}]}), &none());
    assert_eq!(got, vec!["1", "7"]);
    assert_eq!(
        (e.kind, index_of(&e)),
        (PlanKind::Eq, Some(vec!["kind", "n"]))
    );
    assert!(!e.residual);
}

#[test]
fn composite_index_serves_an_equality_prefix_and_a_range() {
    let f = Fixture::new();
    f.seed();
    let (got, e) = f.check(&json!({"kind": "x"}), &none());
    assert_eq!(got, vec!["1", "3", "5", "7"]);
    assert_eq!(
        (e.kind, index_of(&e)),
        (PlanKind::Eq, Some(vec!["kind", "n"]))
    );
    let (got, e) = f.check(&json!({"kind": "x", "n": {"$gte": 3}}), &none());
    assert_eq!(got, vec!["1", "3", "7"]);
    assert_eq!(
        (e.kind, index_of(&e)),
        (PlanKind::Range, Some(vec!["kind", "n"]))
    );
    assert!(!e.residual);
    let (got, e) = f.check(&json!({"kind": "x", "n": {"$in": [0, 10]}}), &none());
    assert_eq!(got, vec!["3", "5"]);
    assert_eq!(e.kind, PlanKind::In);
    // Three-field composite: an equality on all fields of a unique index
    // beats everything else.
    let (got, e) = f.check(
        &json!({"flag": true, "kind": "x", "name": "apple", "n": 3}),
        &none(),
    );
    assert_eq!(got, vec!["1"]);
    assert_eq!(index_of(&e), Some(vec!["flag", "kind", "name"]));
    assert!(e.residual);
}

#[test]
fn unique_composite_index_rejects_a_duplicate_combination() {
    let f = Fixture::new();
    f.seed();
    let dup = json!({"id":"9","name":"apple","n":1,"at":"2026-01-01T00:00:00.000Z","kind":"x","flag":true});
    let e = f.a().insert(&dup).unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Conflict);
    assert!(
        e.to_string().contains("a.[flag, kind, name] duplicate"),
        "{e}"
    );
    let ok = json!({"id":"9","name":"apple","n":1,"at":"2026-01-01T00:00:00.000Z","kind":"y","flag":true});
    f.a().insert(&ok).unwrap();
}

#[test]
fn sort_is_served_by_the_index_and_stops_early() {
    let f = Fixture::new();
    f.seed();
    for (dir, want) in [
        ("asc", vec!["2", "5", "1", "4"]),
        ("desc", vec!["3", "6", "1", "4"]),
    ] {
        let o = opts(&format!(r#"{{"sort":[["n","{dir}"]],"limit":4}}"#));
        let (got, e) = f.check(&json!({}), &o);
        assert_eq!(got, want, "{dir}");
        assert!(e.sorted_by_index);
        assert_eq!((e.kind, index_of(&e)), (PlanKind::Ordered, Some(vec!["n"])));
        assert_eq!(e.examined, 4, "read stops after limit");
    }
    // offset + limit, with a residual filter
    let o = opts(r#"{"sort":[["name","desc"]],"offset":1,"limit":2}"#);
    let (got, e) = f.check(&json!({"flag": false}), &o);
    assert_eq!(got, vec!["2", "5"]);
    assert!(e.sorted_by_index && e.residual);
    // equality prefix on a composite index + sort on the next field
    let o = opts(r#"{"sort":[["n","desc"]],"limit":3}"#);
    let (got, e) = f.check(&json!({"kind": "x"}), &o);
    assert_eq!(got, vec!["3", "1", "7"]);
    assert_eq!(index_of(&e), Some(vec!["kind", "n"]));
    assert!(e.sorted_by_index);
    // without a limit, a selective index still wins and the sort runs in memory
    let o = opts(r#"{"sort":[["n","asc"]]}"#);
    let (_, e) = f.check(&json!({"name": "apple"}), &o);
    assert_eq!(index_of(&e), Some(vec!["name"]));
    assert!(!e.sorted_by_index);
    // a range on the sorted field is read in order too
    let o = opts(r#"{"sort":[["at","desc"]]}"#);
    let (got, e) = f.check(&json!({"at": {"$lt": "2026-01-03"}}), &o);
    assert_eq!(got, vec!["7", "2", "3"]);
    assert!(e.sorted_by_index);
    // limit 0 reads nothing
    let (got, e) = f.check(&json!({}), &opts(r#"{"sort":[["n","asc"]],"limit":0}"#));
    assert!(got.is_empty(), "limit 0 returns nothing");
    assert_eq!(e.examined, 0);
}

#[test]
fn unsorted_pages_stop_after_enough_matches() {
    let f = Fixture::new();
    f.seed();
    let c = f.b();
    for (filter, offset, limit, want, examined) in [
        (json!({}), 0, 1, vec!["1"], 1),
        (json!({}), 0, 0, vec![], 0),
        (json!({"flag":false}), 0, 1, vec!["2"], 2),
        (json!({"flag":false}), 1, 2, vec!["3", "5"], 5),
        (json!({"flag":false}), 3, 1, vec![], 7),
        (json!({"name":"absent"}), 0, 1, vec![], 7),
    ] {
        let o = QueryOptions {
            offset,
            limit: Some(limit),
            ..none()
        };
        let docs = c.find_with(&filter, &o).unwrap();
        assert_eq!(ids(&docs), want);
        let json = c.find_json_with(&filter, &o).unwrap();
        assert_eq!(serde_json::from_str::<Vec<Value>>(&json).unwrap(), docs);
        let e = c.explain_with(&filter, &o).unwrap();
        assert_eq!(e.kind, PlanKind::Scan);
        assert_eq!((e.examined, e.returned), (examined, want.len()));
    }
}

#[test]
fn pagination_respects_order_and_filter_validation() {
    let f = Fixture::new();
    f.seed();
    let filter = json!({});
    let page = opts(r#"{"sort":[["n","desc"]],"limit":1}"#);
    assert_eq!(ids(&f.b().find_with(&filter, &page).unwrap()), ["3"]);
    assert_eq!(f.b().explain_with(&filter, &page).unwrap().examined, 7);
    let empty = opts(r#"{"limit":0}"#);
    assert!(f.b().find_with(&json!({"n":{"$bad":1}}), &empty).is_err());
    let bad_sort = opts(r#"{"sort":[["missing","asc"]],"limit":0}"#);
    assert!(f.b().find_with(&filter, &bad_sort).is_err());

    let page = opts(r#"{"limit":1}"#);
    let indexed = f.a().explain_with(&json!({"n":3}), &page).unwrap();
    assert!(indexed.index.is_some());
    assert_eq!((indexed.examined, indexed.returned), (1, 1));
}

#[test]
fn deep_pages_skip_payloads_and_seek_after_the_last_id() {
    let f = Fixture::new();
    f.seed();
    let c = f.b();
    let page = opts(r#"{"limit":2}"#);
    let after = json!({"id":{"$gt":"5"}});
    assert_eq!(ids(&c.find_with(&after, &page).unwrap()), ["6", "7"]);
    assert_eq!(c.explain_with(&after, &page).unwrap().examined, 2);
    assert_eq!(c.count_with(&after, &none()).unwrap(), 2);
    let offset = opts(r#"{"offset":5,"limit":2}"#);
    assert_eq!(ids(&c.find_with(&json!({}), &offset).unwrap()), ["6", "7"]);
    assert_eq!(c.explain_with(&json!({}), &offset).unwrap().examined, 2);
    let beyond = json!({"id":{"$gt":"9"}});
    assert_eq!(c.explain_with(&beyond, &page).unwrap().examined, 0);
    let bounded = json!({"id":{"$gt":"2","$lt":"6"},"flag":false});
    assert_eq!(ids(&c.find_with(&bounded, &page).unwrap()), ["3", "5"]);
    f.db.write(|tx| {
        let mut row = c.find_one_in_tx(tx, &after, &page)?.unwrap();
        row["id"] = json!("50");
        c.insert_in_tx(tx, &row)?;
        c.delete_in_tx(tx, &json!({"id":"6"}))?;
        assert_eq!(ids(&c.find_in_tx(tx, &after, &page)?), ["50", "7"]);
        assert_eq!(c.explain_in_tx(tx, &after, &page)?.examined, 2);
        Ok(())
    })
    .unwrap();
}

#[test]
fn unsorted_pages_see_prior_writes_in_the_transaction() {
    let f = Fixture::new();
    f.seed();
    let c = f.b();
    let filter = json!({"flag":false});
    let page = opts(r#"{"offset":1,"limit":1}"#);
    assert_eq!(c.find_one_with(&filter, &page).unwrap().unwrap()["id"], "3");
    f.db.write(|tx| {
        c.delete_in_tx(tx, &json!({"id":"2"}))?;
        let mut inserted = c.find_one_in_tx(tx, &filter, &none())?.unwrap();
        inserted["id"] = json!("0");
        c.insert_in_tx(tx, &inserted)?;
        assert_eq!(c.find_one_in_tx(tx, &filter, &none())?, Some(inserted));
        let docs = c.find_in_tx(tx, &filter, &page)?;
        assert_eq!(ids(&docs), ["3"]);
        let json = c.find_one_json_in_tx(tx, &filter, &page)?.unwrap();
        assert_eq!(serde_json::from_str::<Value>(&json).unwrap(), docs[0]);
        assert_eq!(c.explain_in_tx(tx, &filter, &page)?.examined, 3);
        Ok(())
    })
    .unwrap();
}

#[test]
fn equal_sort_values_tie_break_by_id_in_both_directions() {
    let f = Fixture::new();
    f.seed();
    for dir in ["asc", "desc"] {
        let o = opts(&format!(r#"{{"sort":[["n","{dir}"]],"limit":10}}"#));
        let (got, _) = f.check(&json!({"n": 3}), &o);
        assert_eq!(got, vec!["1", "4", "7"], "{dir}");
    }
}

#[test]
fn id_lookup_and_explain_shape() {
    let f = Fixture::new();
    f.seed();
    let (got, e) = f.check(&json!({"id": "3"}), &none());
    assert_eq!(got, vec!["3"]);
    assert_eq!(e.kind, PlanKind::Id);
    assert_eq!(e.index, None);
    assert!(!e.residual);
    let (_, e) = f.check(&json!({"id": "3", "kind": "y"}), &none());
    assert!(e.residual);
    let (_, e) = f.check(
        &json!({"kind": "x", "n": {"$gt": 1}}),
        &opts(r#"{"sort":[["n","asc"]],"limit":2}"#),
    );
    assert_eq!(
        e.to_json(),
        json!({"index":["kind","n"],"kind":"range","sortedByIndex":true,"residual":false,"examined":2,"returned":2})
    );
    let (_, e) = f.check(&json!({"tags": {"$contains": "red"}}), &none());
    assert_eq!(
        e.to_json(),
        json!({"index":null,"kind":"scan","sortedByIndex":false,"residual":true,"examined":7,"returned":3})
    );
    let (_, e) = f.check(&json!({"name": "apple"}), &none());
    assert_eq!(e.to_json()["index"], json!("name"));
}

/// An index-served count with nothing left to check never reads a
/// document: a document whose stored bytes cannot be decoded is still
/// counted through its index entry, while `find` fails on it.
#[test]
fn count_without_residual_reads_no_documents() {
    let f = Fixture::new();
    f.seed();
    let ir = f.schema.collection("a").unwrap();
    let idx = ir.indexes.iter().find(|i| i.fields == ["name"]).unwrap();
    f.db.write(|tx| {
        tx.put("a", b"bad", b"not json")?;
        put_doc_entry(tx, "a", idx, &json!({"name": "apple"}), b"bad")
    })
    .unwrap();
    let a = f.a();
    assert_eq!(a.count(&json!({"name": "apple"})).unwrap(), 2);
    assert_eq!(
        a.count(&json!({"name": {"$in": ["apple", "cherry"]}}))
            .unwrap(),
        3
    );
    assert!(a.find(&json!({"name": "apple"})).is_err());
    // a residual filter has to read the documents
    assert!(a.count(&json!({"name": "apple", "flag": true})).is_err());
}

#[test]
fn composite_index_is_built_for_existing_documents() {
    let db = Database::open_in_memory().unwrap();
    let fields =
        r#"[{"name":"id","type":"id"},{"name":"a","type":"string"},{"name":"b","type":"number"}]"#;
    let plain =
        SchemaIr::compile(&format!(r#"{{"t":{{"idField":"id","fields":{fields}}}}}"#)).unwrap();
    sync_indexes(&db, &plain).unwrap();
    let c = Collection::new(&db, &plain, "t").unwrap();
    c.insert(&json!({"id":"1","a":"x","b":1})).unwrap();
    c.insert(&json!({"id":"2","a":"x","b":2})).unwrap();
    c.insert(&json!({"id":"3","a":"y","b":1})).unwrap();

    let composite = SchemaIr::compile(&format!(
        r#"{{"t":{{"idField":"id","fields":{fields},"indexes":[{{"fields":["a","b"],"unique":true}}]}}}}"#
    ))
    .unwrap();
    let report = sync_indexes(&db, &composite).unwrap();
    assert_eq!(report.built, vec![("t".to_string(), "[a, b]".to_string())]);
    let c = Collection::new(&db, &composite, "t").unwrap();
    let e = c
        .explain_with(&json!({"a":"x","b":{"$gt":1}}), &none())
        .unwrap();
    assert_eq!((e.kind, e.returned, e.examined), (PlanKind::Range, 1, 1));
    assert_eq!(c.count(&json!({"a":"x"})).unwrap(), 2);
    assert!(sync_indexes(&db, &composite).unwrap().is_noop());

    // A duplicate combination blocks building a unique composite index.
    c.insert(&json!({"id":"4","a":"y","b":2})).unwrap();
    let db2 = Database::open_in_memory().unwrap();
    sync_indexes(&db2, &plain).unwrap();
    let p = Collection::new(&db2, &plain, "t").unwrap();
    p.insert(&json!({"id":"1","a":"x","b":1})).unwrap();
    p.insert(&json!({"id":"2","a":"x","b":1.0})).unwrap();
    let err = sync_indexes(&db2, &composite).unwrap_err();
    assert_eq!(err.kind(), NookErrorKind::Conflict);
    assert!(err.to_string().contains("t.[a, b] duplicate"), "{err}");
    assert!(err.to_string().contains(r#"["x",1"#), "{err}");
}

#[test]
fn composite_index_declarations_are_validated() {
    let fields = r#"[{"name":"id","type":"id"},{"name":"a","type":"string"},
        {"name":"o","type":"string","optional":true},{"name":"t","type":"array","items":{"type":"string"}}]"#;
    for (indexes, needle) in [
        (r#"[{"fields":["a","a"]}]"#, "twice"),
        (r#"[{"fields":[]}]"#, "no fields"),
        (r#"[{"fields":["a","o"]}]"#, "optional"),
        (r#"[{"fields":["a","t"]}]"#, "array"),
        (r#"[{"fields":["a","zz"]}]"#, "unknown"),
        (r#"[{"field":"a","fields":["a"]}]"#, "exactly one"),
        (r#"[{"unique":true}]"#, "exactly one"),
    ] {
        let e = SchemaIr::compile(&format!(
            r#"{{"c":{{"idField":"id","fields":{fields},"indexes":{indexes}}}}}"#
        ))
        .unwrap_err();
        assert_eq!(e.kind(), NookErrorKind::Schema);
        assert!(
            e.to_string().contains(needle),
            "{e} should mention {needle}"
        );
    }
}

#[test]
fn schema_hash_is_unchanged_for_single_field_indexes_and_sees_composites() {
    let fields =
        r#"[{"name":"id","type":"id"},{"name":"a","type":"string"},{"name":"b","type":"string"}]"#;
    let h = |idx: &str| {
        SchemaIr::compile(&format!(
            r#"{{"c":{{"idField":"id","fields":{fields},"indexes":{idx}}}}}"#
        ))
        .unwrap()
        .schema_hash()
    };
    assert_eq!(h(r#"[{"field":"a"}]"#), h(r#"[{"fields":["a"]}]"#));
    assert_ne!(
        h(r#"[{"fields":["a","b"]}]"#),
        h(r#"[{"fields":["b","a"]}]"#)
    );
    assert_ne!(
        h(r#"[{"fields":["a","b"]}]"#),
        h(r#"[{"field":"a"},{"field":"b"}]"#)
    );
    assert_ne!(
        h(r#"[{"fields":["a","b"]}]"#),
        h(r#"[{"fields":["a","b"],"unique":true}]"#)
    );
}

// ── randomized: indexed and plain collections agree ─────────────────────────

fn arb_doc(i: usize) -> impl Strategy<Value = Value> {
    (
        prop::sample::select(vec!["", "a", "a\u{0}", "ab", "b", "B", "\u{e9}"]),
        prop_oneof![
            (-3i64..4).prop_map(Value::from),
            prop::sample::select(vec![-1.5, 0.5, 2.0, 2.5, 1e20]).prop_map(Value::from),
            Just(json!(9_007_199_254_740_993_u64)),
        ],
        prop::sample::select(vec!["2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.001Z", "2025-12-31T23:59:59.999Z"]),
        prop::sample::select(vec!["x", "y", "z"]),
        any::<bool>(),
        prop::option::of(prop::collection::vec(prop::sample::select(vec!["p", "q", "r"]), 0..3)),
    )
        .prop_map(move |(name, n, at, kind, flag, tags)| {
            let mut d = json!({"id": format!("{i:02}"), "name": name, "n": n, "at": at, "kind": kind, "flag": flag});
            if let Some(t) = tags {
                d["tags"] = json!(t);
            }
            d
        })
}

fn arb_operand() -> impl Strategy<Value = Value> {
    prop_oneof![
        prop::sample::select(vec!["", "a", "a\u{0}", "ab", "b", "x", "y", "2026-01-01"])
            .prop_map(Value::from),
        (-3i64..4).prop_map(Value::from),
        prop::sample::select(vec![-1.5, 2.0, 2.5]).prop_map(Value::from),
        any::<bool>().prop_map(Value::from),
    ]
}

fn arb_condition() -> impl Strategy<Value = (String, Value)> {
    let field = prop::sample::select(vec!["name", "n", "at", "kind", "flag", "tags", "id"]);
    let op = prop::sample::select(vec![
        "eq",
        "$ne",
        "$in",
        "$nin",
        "$gt",
        "$gte",
        "$lt",
        "$lte",
        "$startsWith",
        "$contains",
        "$all",
        "$exists",
    ]);
    (
        field,
        op,
        arb_operand(),
        prop::collection::vec(arb_operand(), 1..3),
    )
        .prop_map(|(field, op, v, list)| {
            let cond = match op {
                "eq" => v,
                "$in" | "$nin" | "$all" => json!({ op: list }),
                "$startsWith" => json!({ op: v.as_str().unwrap_or("a") }),
                "$exists" => json!({ op: v.as_bool().unwrap_or(true) }),
                "$gt" | "$gte" | "$lt" | "$lte" if v.is_boolean() => json!({ op: 1 }),
                _ => json!({ op: v }),
            };
            (field.to_string(), cond)
        })
}

fn arb_clause() -> impl Strategy<Value = Value> {
    prop::collection::vec(arb_condition(), 0..3).prop_map(|cs| {
        let mut m = serde_json::Map::new();
        for (f, c) in cs {
            m.insert(f, c);
        }
        Value::Object(m)
    })
}

fn arb_filter() -> impl Strategy<Value = Value> {
    (
        arb_clause(),
        prop::option::of(prop::collection::vec(arb_clause(), 1..3)),
        prop::option::of(prop::collection::vec(arb_clause(), 1..3)),
    )
        .prop_map(|(mut base, or, and)| {
            if let Some(or) = or {
                base["$or"] = Value::Array(or);
            }
            if let Some(and) = and {
                base["$and"] = Value::Array(and);
            }
            base
        })
}

fn arb_options() -> impl Strategy<Value = QueryOptions> {
    (
        prop::option::of((
            prop::sample::select(vec!["name", "n", "at", "kind", "flag", "id"]),
            any::<bool>(),
        )),
        prop::option::of(0usize..6),
        0usize..3,
    )
        .prop_map(|(sort, limit, offset)| {
            let mut o = QueryOptions::default();
            if let Some((f, asc)) = sort {
                o.sort.push((
                    f.to_string(),
                    if asc { SortDir::Asc } else { SortDir::Desc },
                ));
            }
            o.limit = limit;
            o.offset = offset;
            o
        })
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(64))]
    #[test]
    fn indexed_and_unindexed_paths_return_identical_results(
        docs in (0usize..24).prop_flat_map(|n| (0..n).map(arb_doc).collect::<Vec<_>>()),
        queries in prop::collection::vec((arb_filter(), arb_options()), 1..6),
    ) {
        let f = Fixture::new();
        for d in &docs {
            f.insert(d);
        }
        for (filter, o) in &queries {
            let fa = f.a().find_with(filter, o).unwrap();
            let fb = f.b().find_with(filter, o).unwrap();
            if o.has_sort() || (o.limit.is_none() && o.offset == 0) {
                let (ia, ib) = if o.has_sort() { (ids(&fa), ids(&fb)) } else { (sorted(ids(&fa)), sorted(ids(&fb))) };
                prop_assert_eq!(ia, ib, "filter {} options {:?}", filter, o);
            } else {
                prop_assert_eq!(fa.len(), fb.len());
            }
            prop_assert_eq!(f.a().count_with(filter, o).unwrap(), fa.len());
            prop_assert_eq!(f.b().count_with(filter, o).unwrap(), fb.len());
            // The JSON read path returns exactly the serialized documents.
            for (c, found) in [(f.a(), &fa), (f.b(), &fb)] {
                prop_assert_eq!(
                    c.find_json_with(filter, o).unwrap(),
                    serde_json::to_string(found).unwrap()
                );
                prop_assert_eq!(
                    c.find_one_json_with(filter, o).unwrap(),
                    c.find_one_with(filter, o).unwrap().map(|d| d.to_string())
                );
            }
        }
    }
}
