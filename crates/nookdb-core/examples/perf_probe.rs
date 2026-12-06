//! Timing probe for the core engine, without the JavaScript binding.
//!
//! Mirrors the workloads of `benchmarks/src/cases/*.bench.ts` on file
//! databases and prints the mean time of each operation:
//!
//! ```text
//! cargo run --release -p nookdb-core --example perf_probe -- [seed] [filter]
//! ```
//!
//! `seed` is the number of documents per collection (default 10000);
//! `filter` keeps only the probes whose name contains it.

// Generated test data: the casts stay far inside every type's range.
#![allow(
    clippy::cast_precision_loss,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss
)]

use std::time::{Duration, Instant};

use nookdb_core::collection::{AggregateSpec, Collection};
use nookdb_core::index::sync_indexes;
use nookdb_core::query::QueryOptions;
use nookdb_core::schema::ir::SchemaIr;
use nookdb_core::search::SearchOptions;
use nookdb_core::{Database, EncryptionKey};
use serde_json::{json, Value};

/// Runs `f` repeatedly for about `budget` and prints its mean time.
fn time(name: &str, filter: &str, mut f: impl FnMut()) {
    if !name.contains(filter) {
        return;
    }
    let budget = Duration::from_millis(800);
    f(); // warm up
    let start = Instant::now();
    let mut n = 0u32;
    while start.elapsed() < budget || n < 5 {
        f();
        n += 1;
    }
    let mean = start.elapsed() / n;
    println!("{name:<44} {:>10.1} us  (n={n})", mean.as_secs_f64() * 1e6);
}

fn open(
    dir: &std::path::Path,
    file: &str,
    schema: &SchemaIr,
    key: Option<&EncryptionKey>,
) -> Database {
    let db = Database::open_with_key(dir.join(file), key).unwrap();
    sync_indexes(&db, schema).unwrap();
    db
}

const STATUSES: [&str; 5] = ["paid", "open", "void", "refunded", "draft"];

fn aggregate(dir: &std::path::Path, seed: usize, filter: &str) {
    let schema = SchemaIr::compile(
        r#"{"orders":{"idField":"id","fields":[
        {"name":"id","type":"id"},
        {"name":"status","type":"enum","variants":["paid","open","void","refunded","draft"]},
        {"name":"customer","type":"string"},
        {"name":"year","type":"number","int":true},
        {"name":"total","type":"number"}],
        "indexes":[{"field":"status"}]}}"#,
    )
    .unwrap();
    let db = open(dir, "agg.db", &schema, None);
    let c = Collection::new(&db, &schema, "orders").unwrap();
    let docs: Vec<Value> = (0..seed)
        .map(|i| {
            json!({
                "id": format!("o{i:07}"),
                "status": STATUSES[i % 5],
                "customer": format!("c{}", i % 100),
                "year": 2020 + (i % 7),
                "total": ((i * 7919) % 100_000) as f64 / 100.0,
            })
        })
        .collect();
    for chunk in docs.chunks(1000) {
        c.insert_many(chunk).unwrap();
    }
    let spec = |s: &str, f: Value| AggregateSpec::parse(f, Some(s)).unwrap();
    let by_status = spec(r#"{"groupBy":"status","count":true}"#, json!({}));
    let by_customer = spec(
        r#"{"groupBy":"customer","count":true,"sum":"total","avg":"total"}"#,
        json!({}),
    );
    let by_year = spec(
        r#"{"groupBy":"year","sum":"total"}"#,
        json!({"status":"paid"}),
    );
    time("aggregate count by status", filter, || {
        c.aggregate_json(&by_status).unwrap();
    });
    time("aggregate sum+avg by customer", filter, || {
        c.aggregate_json(&by_customer).unwrap();
    });
    time("aggregate filtered sum by year", filter, || {
        c.aggregate_json(&by_year).unwrap();
    });
}

const WORDS: [&str; 32] = [
    "local",
    "first",
    "database",
    "electron",
    "schema",
    "reactive",
    "query",
    "index",
    "storage",
    "transaction",
    "notes",
    "meeting",
    "design",
    "review",
    "release",
    "bridge",
    "renderer",
    "process",
    "window",
    "sync",
    "offline",
    "backup",
    "restore",
    "migration",
    "istanbul",
    "café",
    "project",
    "roadmap",
    "feedback",
    "performance",
    "search",
    "token",
];

fn search(dir: &std::path::Path, seed: usize, filter: &str) {
    let schema = SchemaIr::compile(
        r#"{"notes":{"idField":"id","fields":[
        {"name":"id","type":"id"},
        {"name":"title","type":"string","searchable":true},
        {"name":"body","type":"string","searchable":true}]}}"#,
    )
    .unwrap();
    let db = open(dir, "search.db", &schema, None);
    let c = Collection::new(&db, &schema, "notes").unwrap();
    let mut x: u32 = u32::try_from(seed).unwrap_or(1).max(1);
    let mut next = move || {
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        f64::from(x) / 4_294_967_296.0
    };
    let mut sentence = |n: usize| {
        (0..n)
            .map(|_| WORDS[(next() * 32.0) as usize])
            .collect::<Vec<_>>()
            .join(" ")
    };
    let docs: Vec<Value> = (0..seed)
        .map(|i| json!({"id": format!("n{i}"), "title": sentence(4), "body": sentence(40)}))
        .collect();
    for chunk in docs.chunks(500) {
        c.insert_many(chunk).unwrap();
    }
    let opts = SearchOptions::parse(Some(r#"{"limit":20}"#)).unwrap();
    for (label, q) in [
        ("term", "electron"),
        ("prefix", "rel*"),
        ("phrase", "\"local first\""),
        ("AND", "schema bridge"),
    ] {
        time(&format!("search {label}"), filter, || {
            c.search_json(q, &opts).unwrap();
        });
    }
}

fn users(dir: &std::path::Path, seed: usize, filter: &str) {
    let schema = SchemaIr::compile(
        r#"{"users":{"idField":"id","fields":[
        {"name":"id","type":"id"},{"name":"email","type":"string"},{"name":"role","type":"string"}],
        "indexes":[{"field":"role"}]}}"#,
    )
    .unwrap();
    let key = EncryptionKey::from_bytes(&[7u8; 32]).unwrap();
    for (label, key) in [("plain", None), ("encrypted", Some(&key))] {
        let db = open(dir, &format!("users-{label}.db"), &schema, key);
        let c = Collection::new(&db, &schema, "users").unwrap();
        let row = |i: usize, role: &str| json!({"id": format!("u{i}"), "email": format!("u{i}@example.com"), "role": role});
        let seeded: Vec<Value> = (0..seed)
            .map(|i| row(i, if i % 5 == 0 { "admin" } else { "user" }))
            .collect();
        for chunk in seeded.chunks(1000) {
            c.insert_many(chunk).unwrap();
        }
        let target = json!({"id": format!("u{}", seed / 2)});
        let none = QueryOptions::default();
        time(&format!("{label} find by id"), filter, || {
            c.find_json_with(&target, &none).unwrap();
        });
        time(&format!("{label} find by indexed role"), filter, || {
            c.find_json_with(&json!({"role":"admin"}), &none).unwrap();
        });
        time(&format!("{label} full scan"), filter, || {
            c.find_json_with(&json!({}), &none).unwrap();
        });
        time(&format!("{label} count by role"), filter, || {
            c.count(&json!({"role":"admin"})).unwrap();
        });
        let mut counter = seed;
        time(&format!("{label} single insert"), filter, || {
            counter += 1;
            c.insert(&row(counter, "user")).unwrap();
        });
        time(&format!("{label} insertMany 100"), filter, || {
            let batch: Vec<Value> = (0..100)
                .map(|_| {
                    counter += 1;
                    row(counter, "user")
                })
                .collect();
            c.insert_many(&batch).unwrap();
        });
        // Ids in a scattered order, as tokens are on an encrypted database:
        // every document lands on another page. Then the same, with each
        // batch sorted by id first.
        for sorted in [false, true] {
            let name = if sorted {
                format!("{label} insertMany 100 scattered ids, sorted")
            } else {
                format!("{label} insertMany 100 scattered ids")
            };
            time(&name, filter, || {
                let mut ids: Vec<usize> = (0..100)
                    .map(|_| {
                        counter += 1;
                        counter.wrapping_mul(0x9E37_79B9_7F4A_7C15)
                    })
                    .collect();
                if sorted {
                    ids.sort_by_key(|i| format!("u{i}"));
                }
                let batch: Vec<Value> = ids.into_iter().map(|i| row(i, "user")).collect();
                c.insert_many(&batch).unwrap();
            });
        }
        // The same batch rolled back: the work before the commit alone.
        time(
            &format!("{label} insertMany 100 (no commit)"),
            filter,
            || {
                let batch: Vec<Value> = (0..100)
                    .map(|_| {
                        counter += 1;
                        row(counter, "user")
                    })
                    .collect();
                db.write_discard(|tx| c.insert_many_in_tx(tx, &batch))
                    .unwrap();
            },
        );
    }
}

fn main() {
    let mut args = std::env::args().skip(1);
    let seed: usize = args.next().and_then(|s| s.parse().ok()).unwrap_or(10_000);
    let filter = args.next().unwrap_or_default();
    let dir = tempfile::tempdir().unwrap();
    println!("seed = {seed}");
    aggregate(dir.path(), seed, &filter);
    search(dir.path(), seed, &filter);
    users(dir.path(), seed, &filter);
}
