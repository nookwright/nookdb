//! Aggregations: every operator, single and composite groups, null
//! handling, empty sets, sort / limit over rows, the index-only path, type
//! validation and transaction overlays.
//!
//! Index paths are checked against the same documents in a collection
//! without indexes, so both paths must produce identical rows.

use nookdb_core::collection::{AggregateSpec, Collection};
use nookdb_core::index::sync_indexes;
use nookdb_core::planner::PlanKind;
use nookdb_core::schema::ir::SchemaIr;
use nookdb_core::{Database, NookErrorKind};
use proptest::prelude::*;
use serde_json::{json, Value};

const FIELDS: &str = r#"[
    {"name":"id","type":"id"},
    {"name":"status","type":"enum","variants":["paid","open","void"]},
    {"name":"year","type":"number","int":true},
    {"name":"total","type":"number","optional":true,"nullable":true},
    {"name":"amount","type":"number"},
    {"name":"customer","type":"string","optional":true},
    {"name":"at","type":"date"},
    {"name":"vip","type":"boolean"},
    {"name":"tags","type":"array","optional":true,"items":{"type":"string"}}]"#;

fn schema() -> SchemaIr {
    SchemaIr::compile(&format!(
        r#"{{
        "a":{{"idField":"id","fields":{FIELDS},"indexes":[
            {{"field":"status"}},{{"fields":["status","year","amount"]}}]}},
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

    fn coll(&self, name: &str) -> Collection<'_> {
        Collection::new(&self.db, &self.schema, name).unwrap()
    }

    /// Inserts `doc` (with `amount` 1 unless given) into both collections.
    fn insert(&self, doc: &Value) {
        let mut doc = doc.clone();
        if doc.get("amount").is_none() {
            doc["amount"] = json!(1);
        }
        self.coll("a").insert(&doc).unwrap();
        self.coll("b").insert(&doc).unwrap();
    }

    fn seeded() -> Self {
        let f = Self::new();
        for doc in [
            json!({"id":"1","amount":100,"status":"paid","year":2025,"total":10,"customer":"ann","at":"2025-01-02T00:00:00.000Z","vip":true}),
            json!({"id":"2","amount":20,"status":"paid","year":2026,"total":2.5,"customer":"bob","at":"2026-03-01T00:00:00.000Z","vip":false}),
            json!({"id":"3","amount":30,"status":"open","year":2026,"total":null,"customer":"ann","at":"2026-02-01T00:00:00.000Z","vip":false}),
            json!({"id":"4","amount":40,"status":"paid","year":2026,"total":7.5,"at":"2026-04-01T00:00:00.000Z","vip":true}),
            json!({"id":"5","amount":50,"status":"void","year":2025,"at":"2025-06-01T00:00:00.000Z","vip":false}),
        ] {
            f.insert(&doc);
        }
        f
    }

    /// Runs `spec` on both collections, asserts they agree, returns the rows.
    fn agg(&self, filter: Value, spec: &str) -> Value {
        let spec = AggregateSpec::parse(filter, Some(spec)).unwrap();
        let a = self.coll("a").aggregate(&spec).unwrap();
        let b = self.coll("b").aggregate(&spec).unwrap();
        assert_eq!(a, b, "indexed and unindexed rows differ for {spec:?}");
        Value::Array(a)
    }

    fn err(&self, filter: Value, spec: &str) -> (NookErrorKind, String) {
        let e = AggregateSpec::parse(filter, Some(spec))
            .and_then(|s| self.coll("a").aggregate(&s))
            .unwrap_err();
        (e.kind(), e.to_string())
    }
}

#[test]
fn every_operator_without_groups_returns_one_row() {
    let f = Fixture::seeded();
    let rows = f.agg(
        json!({}),
        r#"{"count":true,"sum":"total","avg":"total","min":["total","at","customer"],"max":["total","at"]}"#,
    );
    assert_eq!(
        rows,
        json!([{
            "count": 5,
            "sum": {"total": 20},
            "avg": {"total": 20.0 / 3.0},
            "min": {"total": 2.5, "at": "2025-01-02T00:00:00.000Z", "customer": "ann"},
            "max": {"total": 10, "at": "2026-04-01T00:00:00.000Z"},
        }])
    );
}

#[test]
fn groups_by_one_field_in_key_order() {
    let f = Fixture::seeded();
    let rows = f.agg(
        json!({}),
        r#"{"groupBy":"status","count":true,"sum":"total"}"#,
    );
    assert_eq!(
        rows,
        json!([
            {"status":"open","count":1,"sum":{"total":0}},
            {"status":"paid","count":3,"sum":{"total":20}},
            {"status":"void","count":1,"sum":{"total":0}},
        ])
    );
}

#[test]
fn groups_by_several_fields() {
    let f = Fixture::seeded();
    let rows = f.agg(
        json!({}),
        r#"{"groupBy":["year","status"],"count":true,"avg":"total"}"#,
    );
    assert_eq!(
        rows,
        json!([
            {"year":2025,"status":"paid","count":1,"avg":{"total":10}},
            {"year":2025,"status":"void","count":1,"avg":{"total":null}},
            {"year":2026,"status":"open","count":1,"avg":{"total":null}},
            {"year":2026,"status":"paid","count":2,"avg":{"total":5}},
        ])
    );
}

#[test]
fn missing_and_null_values_are_skipped_and_group_as_null_last() {
    let f = Fixture::seeded();
    let rows = f.agg(
        json!({}),
        r#"{"groupBy":"customer","count":true,"min":"total","max":"total"}"#,
    );
    assert_eq!(
        rows,
        json!([
            {"customer":"ann","count":2,"min":{"total":10},"max":{"total":10}},
            {"customer":"bob","count":1,"min":{"total":2.5},"max":{"total":2.5}},
            {"customer":null,"count":2,"min":{"total":7.5},"max":{"total":7.5}},
        ])
    );
}

#[test]
fn empty_sets() {
    let f = Fixture::new();
    assert_eq!(
        f.agg(
            json!({}),
            r#"{"count":true,"sum":"total","avg":"total","min":"at"}"#
        ),
        json!([{"count":0,"sum":{"total":0},"avg":{"total":null},"min":{"at":null}}])
    );
    assert_eq!(
        f.agg(json!({}), r#"{"groupBy":"status","count":true}"#),
        json!([])
    );
    let f = Fixture::seeded();
    assert_eq!(
        f.agg(json!({"year": 1999}), r#"{"count":true,"max":"total"}"#),
        json!([{"count":0,"max":{"total":null}}])
    );
}

#[test]
fn group_by_alone_lists_distinct_values() {
    let f = Fixture::seeded();
    assert_eq!(
        f.agg(json!({}), r#"{"groupBy":"vip"}"#),
        json!([{"vip":false},{"vip":true}])
    );
}

#[test]
fn filters_apply_before_grouping() {
    let f = Fixture::seeded();
    assert_eq!(
        f.agg(
            json!({"year": 2026, "$or": [{"vip": true}, {"customer": "bob"}]}),
            r#"{"groupBy":"status","count":true,"sum":"total"}"#
        ),
        json!([{"status":"paid","count":2,"sum":{"total":10}}])
    );
}

#[test]
fn sort_and_limit_apply_to_rows() {
    let f = Fixture::seeded();
    assert_eq!(
        f.agg(
            json!({}),
            r#"{"groupBy":"status","count":true,"sort":[["count","desc"]],"limit":2}"#
        ),
        json!([{"status":"paid","count":3},{"status":"open","count":1}])
    );
    // Null outputs sort last in both directions; ties keep key order.
    assert_eq!(
        f.agg(
            json!({}),
            r#"{"groupBy":"status","avg":"total","sort":[["avg.total","asc"]]}"#
        ),
        json!([
            {"status":"paid","avg":{"total":20.0/3.0}},
            {"status":"open","avg":{"total":null}},
            {"status":"void","avg":{"total":null}},
        ])
    );
    assert_eq!(
        f.agg(
            json!({}),
            r#"{"groupBy":"status","sort":[["status","desc"]],"limit":1}"#
        ),
        json!([{"status":"void"}])
    );
}

#[test]
fn integers_sum_exactly_and_floats_compensated() {
    let f = Fixture::new();
    let mut i = 0;
    let mut add = |total: Value| {
        i += 1;
        f.insert(
            &json!({"id": format!("{i:03}"), "status":"paid","year":2026,"total":total,
            "at":"2026-01-01T00:00:00.000Z","vip":false}),
        );
    };
    add(json!(9_007_199_254_740_993_i64));
    add(json!(2));
    for _ in 0..10 {
        add(json!(0.1));
    }
    let rows = f.agg(json!({"total": {"$gt": 1}}), r#"{"sum":"total"}"#);
    assert_eq!(rows, json!([{"sum":{"total": 9_007_199_254_740_995_i64}}]));
    let rows = f.agg(
        json!({"total": {"$lt": 1}}),
        r#"{"sum":"total","avg":"total"}"#,
    );
    assert_eq!(rows, json!([{"sum":{"total":1},"avg":{"total":0.1}}]));
}

#[test]
fn numerically_equal_group_keys_form_one_group() {
    let f = Fixture::new();
    for (id, total) in [("1", json!(1)), ("2", json!(1.0)), ("3", json!(1.5))] {
        f.insert(&json!({"id":id,"status":"paid","year":2026,"total":total,
            "at":"2026-01-01T00:00:00.000Z","vip":false}));
    }
    assert_eq!(
        f.agg(json!({}), r#"{"groupBy":"total","count":true}"#),
        json!([{"total":1,"count":2},{"total":1.5,"count":1}])
    );
}

fn explain(f: &Fixture, coll: &str, filter: Value, spec: &str) -> Value {
    let spec = AggregateSpec::parse(filter, Some(spec)).unwrap();
    f.coll(coll).explain_aggregate(&spec).unwrap().to_json()
}

#[test]
fn walks_a_covering_index_without_reading_documents() {
    let f = Fixture::seeded();
    let e = explain(&f, "a", json!({}), r#"{"groupBy":"status","count":true}"#);
    assert_eq!(e["index"], json!("status"));
    assert_eq!(e["kind"], json!(PlanKind::Ordered.as_str()));
    assert_eq!(e["indexOnly"], json!(true));
    assert_eq!(e["examined"], json!(5));
    assert_eq!(e["groups"], json!(3));

    // A composite index covers group and summed fields.
    let e = explain(
        &f,
        "a",
        json!({}),
        r#"{"groupBy":["status","year"],"sum":"amount","max":"amount"}"#,
    );
    assert_eq!(e["index"], json!(["status", "year", "amount"]));
    assert_eq!(e["indexOnly"], json!(true));

    // The filter's exact index range is walked as well.
    let e = explain(
        &f,
        "a",
        json!({"status": "paid"}),
        r#"{"groupBy":"year","sum":"amount"}"#,
    );
    assert_eq!(e["indexOnly"], json!(true));
    assert_eq!(e["kind"], json!("eq"));
    assert_eq!(e["examined"], json!(3));

    // A field outside every index needs the documents.
    let e = explain(&f, "a", json!({}), r#"{"groupBy":"status","min":"total"}"#);
    assert_eq!(e["indexOnly"], json!(false));
    assert_eq!(e["kind"], json!("scan"));
    assert_eq!(e["index"], Value::Null);

    // So does a residual filter.
    let e = explain(
        &f,
        "a",
        json!({"vip": true}),
        r#"{"groupBy":"status","count":true}"#,
    );
    assert_eq!(e["indexOnly"], json!(false));
    assert_eq!(e["residual"], json!(true));

    // The unindexed twin scans.
    let e = explain(&f, "b", json!({}), r#"{"groupBy":"status","count":true}"#);
    assert_eq!(e["kind"], json!("scan"));
    assert_eq!(e["indexOnly"], json!(false));
    assert_eq!(e["examined"], json!(5));
}

#[test]
fn a_plain_count_counts_index_entries() {
    let f = Fixture::seeded();
    let e = explain(&f, "a", json!({"status": "paid"}), r#"{"count":true}"#);
    assert_eq!(e["indexOnly"], json!(true));
    assert_eq!(e["kind"], json!("eq"));
    assert_eq!(
        f.agg(json!({"status":"paid"}), r#"{"count":true}"#),
        json!([{"count":3}])
    );
}

#[test]
fn rejects_fields_of_the_wrong_type_with_schema_errors() {
    let f = Fixture::seeded();
    for (spec, needle) in [
        (r#"{"sum":"customer"}"#, "sum needs a number field"),
        (r#"{"avg":"at"}"#, "date field"),
        (r#"{"min":"vip"}"#, "boolean field"),
        (r#"{"max":"tags"}"#, "array field"),
        (r#"{"groupBy":"tags"}"#, "cannot group by array field"),
        (r#"{"sum":"nope"}"#, "unknown field \"nope\""),
        (r#"{"groupBy":["status","nope"]}"#, "unknown field"),
    ] {
        let (kind, msg) = f.err(json!({}), spec);
        assert_eq!(kind, NookErrorKind::Schema, "{spec}: {msg}");
        assert!(msg.contains(needle), "{spec}: {msg}");
    }
}

#[test]
fn rejects_malformed_specs_with_invalid_arg() {
    let f = Fixture::seeded();
    for (filter, spec, needle) in [
        (json!({}), r"{}", "needs groupBy or at least one"),
        (json!({}), r#"{"count":1}"#, "invalid aggregate spec"),
        (
            json!({}),
            r#"{"sum":{"total":1}}"#,
            "invalid aggregate spec",
        ),
        (
            json!({}),
            r#"{"count":true,"sort":[["sum.total","asc"]]}"#,
            "cannot sort",
        ),
        (
            json!({}),
            r#"{"groupBy":"status","sort":[["year","asc"]]}"#,
            "cannot sort",
        ),
        (
            json!({"status": {"$bogus": 1}}),
            r#"{"count":true}"#,
            "$bogus",
        ),
    ] {
        let (kind, msg) = f.err(filter, spec);
        assert_eq!(kind, NookErrorKind::InvalidArg, "{spec}: {msg}");
        assert!(msg.contains(needle), "{spec}: {msg}");
    }
}

#[test]
fn a_group_field_named_like_an_output_is_refused() {
    let schema = SchemaIr::compile(
        r#"{"c":{"idField":"id","fields":[{"name":"id","type":"id"},
            {"name":"count","type":"number"}],"indexes":[]}}"#,
    )
    .unwrap();
    let db = Database::open_in_memory().unwrap();
    let c = Collection::new(&db, &schema, "c").unwrap();
    let spec =
        AggregateSpec::parse(json!({}), Some(r#"{"groupBy":"count","count":true}"#)).unwrap();
    let e = c.aggregate(&spec).unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::InvalidArg);
    assert!(e.to_string().contains("collides"), "{e}");
    // Without the colliding output it is fine.
    let spec =
        AggregateSpec::parse(json!({}), Some(r#"{"groupBy":"count","sum":"count"}"#)).unwrap();
    assert!(c.aggregate(&spec).is_ok());
}

#[test]
fn a_transaction_sees_its_own_writes() {
    let f = Fixture::seeded();
    let spec = AggregateSpec::parse(
        json!({}),
        Some(r#"{"groupBy":"status","count":true,"sum":"total"}"#),
    )
    .unwrap();
    let mut overlay = f.db.begin_overlay().unwrap();
    let rows = overlay
        .apply(|tx| {
            let c = f.coll("a");
            c.insert_in_tx(
                tx,
                &json!({"id":"9","amount":1,"status":"open","year":2026,"total":4,
                    "at":"2026-05-01T00:00:00.000Z","vip":false}),
            )?;
            c.delete_in_tx(tx, &json!({"id":"5"}))?;
            c.aggregate_in_tx(tx, &spec)
        })
        .unwrap();
    assert_eq!(
        Value::Array(rows),
        json!([
            {"status":"open","count":2,"sum":{"total":4}},
            {"status":"paid","count":3,"sum":{"total":20}},
        ])
    );
    // Nothing was committed.
    assert_eq!(f.coll("a").aggregate(&spec).unwrap().len(), 3);
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(48))]

    /// The index-only path and the document path agree on random data.
    #[test]
    fn index_walk_matches_document_scan(
        docs in proptest::collection::vec(
            (0u8..3, 2024u16..2027, proptest::option::of(-50i32..50), any::<bool>()),
            0..40,
        ),
        frac in any::<bool>(),
    ) {
        let f = Fixture::new();
        let statuses = ["paid", "open", "void"];
        for (i, (s, y, t, vip)) in docs.iter().enumerate() {
            let total = t.map(|t| if frac { json!(f64::from(t) / 4.0) } else { json!(t) });
            let mut doc = json!({"id": format!("{i:03}"), "status": statuses[usize::from(*s)],
                "year": y, "at": "2026-01-01T00:00:00.000Z", "vip": vip});
            doc["amount"] = json!(i32::from(*s) * 7 - i32::try_from(i).unwrap_or(0));
            if let Some(total) = total {
                doc["total"] = total;
            }
            f.insert(&doc);
        }
        for spec in [
            r#"{"groupBy":"status","count":true}"#,
            r#"{"groupBy":["status","year"],"count":true,"sum":"total","avg":"total","min":"total","max":"total"}"#,
            r#"{"groupBy":"year","sum":"total","sort":[["sum.total","desc"]],"limit":2}"#,
            r#"{"groupBy":["status","year"],"sum":"amount","avg":"amount","min":"amount","max":"amount"}"#,
            r#"{"groupBy":"year","count":true,"sum":"amount"}"#,
        ] {
            f.agg(json!({}), spec);
            f.agg(json!({"status": {"$in": ["paid", "void"]}}), spec);
        }
    }
}
