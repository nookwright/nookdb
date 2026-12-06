//! Reads that stream documents and index entries from storage (aggregates,
//! scans, counts with a residual filter) give the results a plain
//! computation over the documents gives: on committed data, inside a
//! buffered transaction whose writes are merged with the snapshot as it
//! is read, and on an encrypted database.

use std::collections::BTreeMap;

use nookdb_core::collection::{AggregateSpec, Collection};
use nookdb_core::index::sync_indexes;
use nookdb_core::query::QueryOptions;
use nookdb_core::schema::ir::SchemaIr;
use nookdb_core::{Database, EncryptionKey, WriteTx};
use proptest::prelude::*;
use serde_json::{json, Value};

const SCHEMA: &str = r#"{"o":{"idField":"id","fields":[
    {"name":"id","type":"id"},
    {"name":"status","type":"enum","variants":["paid","open","void"],"plaintext":true},
    {"name":"customer","type":"string","optional":true},
    {"name":"total","type":"number","int":true,"optional":true,"nullable":true}],
    "indexes":[{"field":"status"}]}}"#;

const STATUSES: [&str; 3] = ["paid", "open", "void"];

/// One generated document: status, customer (`None`: missing) and total
/// (`None`: missing, `Some(None)`: null).
type Gen = (usize, Option<u8>, Option<Option<i32>>);

fn doc(i: usize, (status, customer, total): &Gen) -> Value {
    let mut d = json!({"id": format!("d{i:03}"), "status": STATUSES[*status]});
    if let Some(customer) = customer {
        d["customer"] = json!(format!("c{customer}"));
    }
    if let Some(total) = total {
        d["total"] = total.map_or(Value::Null, |t| json!(t));
    }
    d
}

/// A group's count, sum, min and max of `total`.
type GroupAcc = (u64, i64, Option<i64>, Option<i64>);

/// `groupBy customer: count, sum, min, max of total` over `docs`, computed
/// directly: rows in group key order, the missing customer last.
fn expected_by_customer(docs: &[Value]) -> Value {
    let mut groups: BTreeMap<Option<String>, GroupAcc> = BTreeMap::new();
    for d in docs {
        let key = d
            .get("customer")
            .and_then(Value::as_str)
            .map(str::to_string);
        let g = groups.entry(key).or_insert((0, 0, None, None));
        g.0 += 1;
        if let Some(t) = d.get("total").and_then(Value::as_i64) {
            g.1 += t;
            g.2 = Some(g.2.map_or(t, |m| m.min(t)));
            g.3 = Some(g.3.map_or(t, |m| m.max(t)));
        }
    }
    let mut rows: Vec<(Option<String>, Value)> = groups
        .into_iter()
        .map(|(k, (n, sum, min, max))| {
            let row = json!({"customer": k, "count": n, "sum": {"total": sum},
                "min": {"total": min}, "max": {"total": max}});
            (k, row)
        })
        .collect();
    // Strings by code point, the null group last.
    rows.sort_by(|a, b| match (&a.0, &b.0) {
        (None, None) => std::cmp::Ordering::Equal,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (Some(_), None) => std::cmp::Ordering::Less,
        (Some(x), Some(y)) => x.cmp(y),
    });
    Value::Array(rows.into_iter().map(|(_, r)| r).collect())
}

/// `groupBy status: count`, computed directly.
fn expected_by_status(docs: &[Value]) -> Value {
    let mut n: BTreeMap<&str, u64> = BTreeMap::new();
    for d in docs {
        *n.entry(d["status"].as_str().unwrap()).or_default() += 1;
    }
    Value::Array(
        n.into_iter()
            .map(|(s, c)| json!({"status": s, "count": c}))
            .collect(),
    )
}

fn by_id(mut docs: Vec<Value>) -> Vec<Value> {
    docs.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    docs
}

/// Checks every streamed read of `tx` against `docs`, the documents it
/// should see.
fn check(c: &Collection<'_>, tx: &WriteTx<'_>, docs: &[Value]) -> Result<(), TestCaseError> {
    let spec = |s: &str, f: Value| AggregateSpec::parse(f, Some(s)).unwrap();
    let by_customer = spec(
        r#"{"groupBy":"customer","count":true,"sum":"total","min":"total","max":"total"}"#,
        json!({}),
    );
    let got = Value::Array(c.aggregate_in_tx(tx, &by_customer).unwrap());
    prop_assert_eq!(got, expected_by_customer(docs));

    // Through the status index: the index-only walk, and documents read
    // by index entry.
    let by_status = spec(r#"{"groupBy":"status","count":true}"#, json!({}));
    let got = Value::Array(c.aggregate_in_tx(tx, &by_status).unwrap());
    prop_assert_eq!(got, expected_by_status(docs));
    let paid: Vec<Value> = docs
        .iter()
        .filter(|d| d["status"] == "paid")
        .cloned()
        .collect();
    let paid_by_customer = spec(
        r#"{"groupBy":"customer","count":true,"sum":"total","min":"total","max":"total"}"#,
        json!({"status": "paid"}),
    );
    let got = Value::Array(c.aggregate_in_tx(tx, &paid_by_customer).unwrap());
    prop_assert_eq!(got, expected_by_customer(&paid));

    // A residual filter: documents are streamed and checked one by one.
    let residual = json!({"total": {"$gt": 0}});
    let want: Vec<Value> = docs
        .iter()
        .filter(|d| {
            d.get("total")
                .and_then(Value::as_i64)
                .is_some_and(|t| t > 0)
        })
        .cloned()
        .collect();
    let none = QueryOptions::default();
    prop_assert_eq!(c.count_in_tx(tx, &residual, &none).unwrap(), want.len());
    let found = c.find_in_tx(tx, &residual, &none).unwrap();
    prop_assert_eq!(by_id(found), by_id(want));

    // A full scan returns every document in id order.
    let all = c.find_in_tx(tx, &json!({}), &none).unwrap();
    prop_assert_eq!(all, by_id(docs.to_vec()));
    Ok(())
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(48))]

    #[test]
    fn streamed_reads_match_a_direct_computation(
        committed in proptest::collection::vec(
            (0usize..3, proptest::option::of(0u8..4), proptest::option::of(proptest::option::of(-20i32..20))),
            0..30,
        ),
        pending in proptest::collection::vec(
            (0usize..3, proptest::option::of(0u8..4), proptest::option::of(proptest::option::of(-20i32..20))),
            0..15,
        ),
        removed in proptest::collection::vec(any::<bool>(), 30),
        encrypted in any::<bool>(),
    ) {
        let schema = SchemaIr::compile(SCHEMA).unwrap();
        let key = EncryptionKey::from_bytes(&[11; 32]).unwrap();
        let db = Database::open_in_memory_with_key(encrypted.then_some(&key)).unwrap();
        sync_indexes(&db, &schema).unwrap();
        let c = Collection::new(&db, &schema, "o").unwrap();

        let mut docs: Vec<Value> = committed.iter().enumerate().map(|(i, g)| doc(i, g)).collect();
        if !docs.is_empty() {
            c.insert_many(&docs).unwrap();
        }
        // Committed data, read through a write transaction.
        db.write_discard(|tx| {
            check(&c, tx, &docs).map_err(|e| nookdb_core::NookError::InvalidArg { msg: e.to_string() })
        })
        .unwrap();

        // A buffered transaction: inserts after and between committed ids,
        // and removals, merged with the snapshot as it is streamed.
        let mut overlay = db.begin_overlay().unwrap();
        let fresh: Vec<Value> = pending
            .iter()
            .enumerate()
            .map(|(i, g)| {
                let mut d = doc(i, g);
                d["id"] = json!(format!("d{:03}x", i * 2));
                d
            })
            .collect();
        overlay
            .apply(|tx| {
                for d in &fresh {
                    c.insert_in_tx(tx, d)?;
                }
                for (i, _) in committed.iter().enumerate().filter(|(i, _)| removed[*i]) {
                    c.delete_in_tx(tx, &json!({"id": format!("d{i:03}")}))?;
                }
                Ok(())
            })
            .unwrap();
        docs.retain(|d| {
            let i: usize = d["id"].as_str().unwrap()[1..].parse().unwrap();
            !removed[i]
        });
        docs.extend(fresh);
        overlay
            .apply(|tx| {
                check(&c, tx, &docs)
                    .map_err(|e| nookdb_core::NookError::InvalidArg { msg: e.to_string() })
            })
            .unwrap();
    }
}
