//! Creation / modification timestamps maintained by the core.

use std::fmt::Write as _;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};

use nookdb_core::collection::{Collection, UpsertOutcome};
use nookdb_core::index::sync_indexes;
use nookdb_core::planner::PlanKind;
use nookdb_core::query::QueryOptions;
use nookdb_core::schema::ir::SchemaIr;
use nookdb_core::timestamps::Clock;
use nookdb_core::{Database, NookErrorKind};
use serde_json::{json, Value};

const T0: &str = "2026-01-01T00:00:00.000Z";
const T1: &str = "2026-01-01T00:00:01.000Z";
const T2: &str = "2026-01-01T00:00:02.000Z";
const T3: &str = "2026-01-01T00:00:03.000Z";

/// Milliseconds of `T0` since the Unix epoch.
const T0_MS: u64 = 1_767_225_600_000;

/// A clock tests move by hand: it reads `T0 + n` seconds.
#[derive(Clone)]
struct Manual(Arc<AtomicU64>);

impl Manual {
    fn new() -> Self {
        Self(Arc::new(AtomicU64::new(0)))
    }
    fn set(&self, secs: u64) {
        self.0.store(secs, Ordering::SeqCst);
    }
    fn clock(&self) -> Clock {
        let secs = Arc::clone(&self.0);
        Clock::from_fn(move || {
            UNIX_EPOCH
                + Duration::from_millis(T0_MS)
                + Duration::from_secs(secs.load(Ordering::SeqCst))
        })
    }
}

fn descriptor(timestamps: &str, created: &str, updated: &str, indexes: &str) -> String {
    format!(
        r#"{{"posts":{{"idField":"id","fields":[
          {{"name":"id","type":"id"}},
          {{"name":"title","type":"string"}},
          {{"name":"n","type":"number","optional":true}},
          {{"name":"tags","type":"array","items":{{"type":"string"}},"optional":true}},
          {{"name":"{created}","type":"date"}},
          {{"name":"{updated}","type":"date"}}],
          "indexes":{indexes},
          "timestamps":{timestamps}}}}}"#
    )
}

fn default_schema() -> SchemaIr {
    SchemaIr::compile(&descriptor(
        r#"{"createdAt":"createdAt","updatedAt":"updatedAt"}"#,
        "createdAt",
        "updatedAt",
        r#"[{"field":"updatedAt","unique":false}]"#,
    ))
    .unwrap()
}

fn open() -> (tempfile::TempDir, Database) {
    let d = tempfile::tempdir().unwrap();
    let db = Database::open(d.path().join("t.db")).unwrap();
    (d, db)
}

fn get(c: &Collection<'_>, id: &str) -> Value {
    c.find_one(&json!({ "id": id })).unwrap().unwrap()
}

fn stamps(doc: &Value) -> (&str, &str) {
    (
        doc["createdAt"].as_str().unwrap(),
        doc["updatedAt"].as_str().unwrap(),
    )
}

#[test]
fn insert_sets_both_fields_to_the_same_instant() {
    let (_d, db) = open();
    let ir = default_schema();
    let t = Manual::new();
    let c = Collection::new(&db, &ir, "posts")
        .unwrap()
        .with_clock(t.clock());
    c.insert(&json!({"id": "a", "title": "A"})).unwrap();
    assert_eq!(stamps(&get(&c, "a")), (T0, T0));
}

#[test]
fn system_clock_writes_iso_strings() {
    let (_d, db) = open();
    let ir = default_schema();
    let c = Collection::new(&db, &ir, "posts").unwrap();
    c.insert(&json!({"id": "a", "title": "A"})).unwrap();
    let doc = get(&c, "a");
    let (created, updated) = stamps(&doc);
    assert_eq!(created, updated);
    assert_eq!(created.len(), 24, "{created}");
    assert!(created.ends_with('Z') && created.as_bytes()[10] == b'T');
}

#[test]
fn insert_keeps_supplied_values() {
    let (_d, db) = open();
    let ir = default_schema();
    let t = Manual::new();
    let c = Collection::new(&db, &ir, "posts")
        .unwrap()
        .with_clock(t.clock());
    let old = "2020-05-05T05:05:05.005Z";
    c.insert(&json!({"id": "a", "title": "A", "createdAt": old, "updatedAt": old}))
        .unwrap();
    c.insert(&json!({"id": "b", "title": "B", "createdAt": old}))
        .unwrap();
    assert_eq!(stamps(&get(&c, "a")), (old, old));
    assert_eq!(stamps(&get(&c, "b")), (old, T0));
    // A supplied value is still validated as a date.
    let e = c
        .insert(&json!({"id": "c", "title": "C", "createdAt": 5}))
        .unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Schema);
}

#[test]
fn insert_many_stamps_the_whole_batch_once() {
    let (_d, db) = open();
    let ir = default_schema();
    let t = Manual::new();
    let calls = Arc::new(AtomicU64::new(0));
    let counted = Arc::clone(&calls);
    let inner = t.clock();
    let clock = Clock::from_fn(move || {
        counted.fetch_add(1, Ordering::SeqCst);
        inner.now()
    });
    let c = Collection::new(&db, &ir, "posts")
        .unwrap()
        .with_clock(clock);
    let n = c
        .insert_many(&[
            json!({"id": "a", "title": "A"}),
            json!({"id": "b", "title": "B"}),
            json!({"id": "c", "title": "C", "updatedAt": T3}),
        ])
        .unwrap();
    assert_eq!(n, 3);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(stamps(&get(&c, "a")), (T0, T0));
    assert_eq!(stamps(&get(&c, "b")), (T0, T0));
    assert_eq!(stamps(&get(&c, "c")), (T0, T3));
}

#[test]
fn every_update_operator_refreshes_updated_at_and_keeps_created_at() {
    let (_d, db) = open();
    let ir = default_schema();
    let t = Manual::new();
    let c = Collection::new(&db, &ir, "posts")
        .unwrap()
        .with_clock(t.clock());
    c.insert(&json!({"id": "a", "title": "A", "n": 1, "tags": ["x"]}))
        .unwrap();

    let ops = [
        json!({"$set": {"title": "B"}}),
        json!({"title": "C"}),
        json!({"$inc": {"n": 1}}),
        json!({"$push": {"tags": "y"}}),
        json!({"$pull": {"tags": "x"}}),
        json!({"$unset": {"n": true}}),
    ];
    for (i, op) in ops.iter().enumerate() {
        let secs = u64::try_from(i).unwrap() + 1;
        t.set(secs);
        assert_eq!(c.update(&json!({"id": "a"}), op).unwrap(), 1, "{op}");
        let doc = get(&c, "a");
        let want = format!("2026-01-01T00:00:{secs:02}.000Z");
        assert_eq!(stamps(&doc), (T0, want.as_str()), "{op}");
    }
}

#[test]
fn an_update_that_changes_nothing_keeps_updated_at() {
    let (_d, db) = open();
    let ir = default_schema();
    let t = Manual::new();
    let c = Collection::new(&db, &ir, "posts")
        .unwrap()
        .with_clock(t.clock());
    c.insert(&json!({"id": "a", "title": "A", "tags": ["x"]}))
        .unwrap();
    t.set(1);
    for op in [
        json!({"$set": {"title": "A"}}),
        json!({"$pull": {"tags": "nope"}}),
        json!({"$unset": {"n": true}}),
        // Repeating the stored timestamps is allowed and changes nothing.
        json!({"$set": {"createdAt": T0, "updatedAt": T0}}),
    ] {
        assert_eq!(c.update(&json!({"id": "a"}), &op).unwrap(), 1, "{op}");
        assert_eq!(stamps(&get(&c, "a")), (T0, T0), "{op}");
    }
}

#[test]
fn created_at_is_immutable_and_updated_at_is_managed() {
    let (_d, db) = open();
    let ir = default_schema();
    let t = Manual::new();
    let c = Collection::new(&db, &ir, "posts")
        .unwrap()
        .with_clock(t.clock());
    c.insert(&json!({"id": "a", "title": "A"})).unwrap();
    t.set(1);
    for op in [
        json!({"$set": {"createdAt": T2}}),
        json!({"$unset": {"createdAt": true}}),
        json!({"$set": {"updatedAt": T2}}),
        json!({"$set": {"title": "B", "updatedAt": T2}}),
        json!({"$unset": {"updatedAt": true}}),
    ] {
        let e = c.update(&json!({"id": "a"}), &op).unwrap_err();
        assert_eq!(e.kind(), NookErrorKind::Schema, "{op}");
        assert!(e.to_string().contains("timestamp field"), "{e}");
    }
    assert_eq!(get(&c, "a")["title"], "A", "a failed update writes nothing");
    assert_eq!(stamps(&get(&c, "a")), (T0, T0));
}

#[test]
fn upsert_insert_and_replace() {
    let (_d, db) = open();
    let ir = default_schema();
    let t = Manual::new();
    let c = Collection::new(&db, &ir, "posts")
        .unwrap()
        .with_clock(t.clock());

    assert_eq!(
        c.upsert(&json!({"id": "a", "title": "A"})).unwrap(),
        UpsertOutcome::Inserted
    );
    assert_eq!(stamps(&get(&c, "a")), (T0, T0));

    // Replacing without timestamps keeps createdAt, refreshes updatedAt.
    t.set(1);
    assert_eq!(
        c.upsert(&json!({"id": "a", "title": "B"})).unwrap(),
        UpsertOutcome::Replaced
    );
    assert_eq!(stamps(&get(&c, "a")), (T0, T1));

    // A whole document read earlier (stale updatedAt) is accepted: the
    // supplied updatedAt is ignored.
    t.set(2);
    let mut doc = get(&c, "a");
    doc["title"] = json!("C");
    doc["updatedAt"] = json!("1999-01-01T00:00:00.000Z");
    assert_eq!(c.upsert(&doc).unwrap(), UpsertOutcome::Replaced);
    assert_eq!(stamps(&get(&c, "a")), (T0, T2));

    // A replacement that changes nothing does not touch updatedAt.
    t.set(3);
    c.upsert(&json!({"id": "a", "title": "C"})).unwrap();
    assert_eq!(stamps(&get(&c, "a")), (T0, T2));

    // createdAt cannot be replaced.
    let e = c
        .upsert(&json!({"id": "a", "title": "D", "createdAt": T3}))
        .unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Schema);
    assert_eq!(get(&c, "a")["title"], "C");
}

#[test]
fn writes_inside_a_transaction_are_stamped() {
    let (_d, db) = open();
    let ir = default_schema();
    let t = Manual::new();
    let c = Collection::new(&db, &ir, "posts")
        .unwrap()
        .with_clock(t.clock());
    db.write(|tx| {
        c.insert_in_tx(tx, &json!({"id": "a", "title": "A"}))?;
        c.insert_many_in_tx(tx, &[json!({"id": "b", "title": "B"})])?;
        c.upsert_in_tx(tx, &json!({"id": "c", "title": "C"}))?;
        Ok(())
    })
    .unwrap();
    t.set(1);
    db.write(|tx| c.update_in_tx(tx, &json!({}), &json!({"$set": {"title": "Z"}})))
        .unwrap();
    for id in ["a", "b", "c"] {
        assert_eq!(stamps(&get(&c, id)), (T0, T1), "{id}");
    }
}

#[test]
fn renamed_and_single_fields() {
    let (_d, db) = open();
    let ir = SchemaIr::compile(&descriptor(
        r#"{"createdAt":"created","updatedAt":"modified"}"#,
        "created",
        "modified",
        "[]",
    ))
    .unwrap();
    let t = Manual::new();
    let c = Collection::new(&db, &ir, "posts")
        .unwrap()
        .with_clock(t.clock());
    c.insert(&json!({"id": "a", "title": "A"})).unwrap();
    t.set(1);
    c.update(&json!({"id": "a"}), &json!({"title": "B"}))
        .unwrap();
    let doc = get(&c, "a");
    assert_eq!(doc["created"], T0);
    assert_eq!(doc["modified"], T1);
    assert!(doc.get("createdAt").is_none());

    // Only an updated field: the other date field is an ordinary field.
    let ir = SchemaIr::compile(&descriptor(
        r#"{"updatedAt":"modified"}"#,
        "publishedAt",
        "modified",
        "[]",
    ))
    .unwrap();
    let (_d2, db2) = open();
    let c = Collection::new(&db2, &ir, "posts")
        .unwrap()
        .with_clock(t.clock());
    let e = c.insert(&json!({"id": "a", "title": "A"})).unwrap_err();
    assert!(e.to_string().contains("publishedAt"), "{e}");
    c.insert(&json!({"id": "a", "title": "A", "publishedAt": T0}))
        .unwrap();
    t.set(2);
    c.update(&json!({"id": "a"}), &json!({"$set": {"publishedAt": T3}}))
        .unwrap();
    let doc = get(&c, "a");
    assert_eq!(
        (doc["publishedAt"].as_str(), doc["modified"].as_str()),
        (Some(T3), Some(T2))
    );
}

#[test]
fn a_sorted_query_on_updated_at_reads_the_index() {
    let (_d, db) = open();
    let ir = default_schema();
    let t = Manual::new();
    let c = Collection::new(&db, &ir, "posts")
        .unwrap()
        .with_clock(t.clock());
    for (i, id) in ["a", "b", "c"].iter().enumerate() {
        t.set(u64::try_from(i).unwrap());
        c.insert(&json!({"id": id, "title": id})).unwrap();
    }
    t.set(9);
    c.update(&json!({"id": "a"}), &json!({"title": "again"}))
        .unwrap();

    let opts = QueryOptions::parse(Some(r#"{"sort":[["updatedAt","desc"]],"limit":2}"#)).unwrap();
    let recent: Vec<String> = c
        .find_with(&json!({}), &opts)
        .unwrap()
        .iter()
        .map(|d| d["id"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(recent, ["a", "c"]);
    let plan = c.explain_with(&json!({}), &opts).unwrap();
    assert_eq!(plan.index.as_deref(), Some(&["updatedAt".to_string()][..]));
    assert!(plan.sorted_by_index);
    assert_ne!(plan.kind, PlanKind::Scan);

    // A range on the index ("changed since").
    let since = c
        .explain_with(
            &json!({"updatedAt": {"$gte": T2}}),
            &QueryOptions::default(),
        )
        .unwrap();
    assert_eq!(since.returned, 2);
    assert_eq!(since.examined, 2);
}

#[test]
fn documents_from_before_timestamps_get_them_on_their_first_change() {
    let (_d, db) = open();
    let plain = SchemaIr::compile(
        r#"{"posts":{"idField":"id","fields":[
          {"name":"id","type":"id"},{"name":"title","type":"string"}],"indexes":[]}}"#,
    )
    .unwrap();
    let c = Collection::new(&db, &plain, "posts").unwrap();
    c.insert(&json!({"id": "old", "title": "A"})).unwrap();
    c.insert(&json!({"id": "older", "title": "B"})).unwrap();
    c.insert(&json!({"id": "same", "title": "C"})).unwrap();

    // Reopen with timestamps and an index on updatedAt.
    let ir = SchemaIr::compile(&descriptor(
        r#"{"createdAt":"createdAt","updatedAt":"updatedAt"}"#,
        "createdAt",
        "updatedAt",
        r#"[{"field":"updatedAt","unique":false}]"#,
    ))
    .unwrap();
    sync_indexes(&db, &ir).unwrap();
    let t = Manual::new();
    let c = Collection::new(&db, &ir, "posts")
        .unwrap()
        .with_clock(t.clock());
    // Reads return stored documents as they are.
    assert!(get(&c, "old").get("createdAt").is_none());
    assert_eq!(
        c.count(&json!({"createdAt": {"$exists": false}})).unwrap(),
        3
    );

    t.set(1);
    // An ordinary change fills both fields.
    c.update(&json!({"id": "old"}), &json!({"title": "A2"}))
        .unwrap();
    assert_eq!(stamps(&get(&c, "old")), (T1, T1));
    // A backfill may set createdAt once.
    let backfill = "2019-01-01T00:00:00.000Z";
    c.update(
        &json!({"id": "older"}),
        &json!({"$set": {"createdAt": backfill}}),
    )
    .unwrap();
    assert_eq!(stamps(&get(&c, "older")), (backfill, T1));
    // An update that changes nothing leaves it as it was.
    c.update(&json!({"id": "same"}), &json!({"title": "C"}))
        .unwrap();
    assert!(get(&c, "same").get("updatedAt").is_none());
    // Once set, createdAt is immutable again.
    let e = c
        .update(&json!({"id": "older"}), &json!({"$set": {"createdAt": T2}}))
        .unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Schema);

    // The documented backfill: one update over every document still
    // missing the field.
    t.set(2);
    let n = c
        .update(
            &json!({"createdAt": {"$exists": false}}),
            &json!({"$set": {"createdAt": T0}}),
        )
        .unwrap();
    assert_eq!(n, 1);
    assert_eq!(stamps(&get(&c, "same")), (T0, T2));
    assert_eq!(
        c.count(&json!({"createdAt": {"$exists": false}})).unwrap(),
        0
    );
}

#[test]
fn schema_rejects_bad_timestamp_declarations() {
    let field = |name: &str, extra: &str| format!(r#"{{"name":"{name}","type":"date"{extra}}}"#);
    let make = |fields: &[String], ts: &str| {
        format!(
            r#"{{"c":{{"idField":"id","fields":[{{"name":"id","type":"id"}},{}],"indexes":[],"timestamps":{ts}}}}}"#,
            fields.join(",")
        )
    };
    let both = r#"{"createdAt":"c","updatedAt":"u"}"#;
    for (d, why) in [
        (make(&[field("c", "")], both), "undeclared"),
        (
            make(&[field("c", ""), field("u", r#","optional":true"#)], both),
            "optional",
        ),
        (
            make(&[field("c", ""), field("u", r#","nullable":true"#)], both),
            "nullable",
        ),
        (
            make(
                &[
                    field("c", ""),
                    r#"{"name":"u","type":"string"}"#.to_string(),
                ],
                both,
            ),
            "not a date",
        ),
        (
            make(&[field("c", "")], r#"{"createdAt":"c","updatedAt":"c"}"#),
            "same field",
        ),
        (make(&[field("c", "")], "{}"), "no field"),
        (
            make(&[field("c", "")], r#"{"createdAt":null,"updatedAt":null}"#),
            "both disabled",
        ),
    ] {
        let e = SchemaIr::compile(&d).unwrap_err();
        assert_eq!(e.kind(), NookErrorKind::Schema, "{why}");
    }
}

#[test]
fn timestamps_change_the_schema_hash_deterministically() {
    let h = |d: &str| SchemaIr::compile(d).unwrap().schema_hash();
    let plain = r#"{"posts":{"idField":"id","fields":[
          {"name":"id","type":"id"},{"name":"createdAt","type":"date"},
          {"name":"updatedAt","type":"date"}],"indexes":[]}}"#;
    let with = |ts: &str| {
        format!(
            r#"{{"posts":{{"idField":"id","fields":[
          {{"name":"id","type":"id"}},{{"name":"createdAt","type":"date"}},
          {{"name":"updatedAt","type":"date"}}],"indexes":[],"timestamps":{ts}}}}}"#
        )
    };
    let both = with(r#"{"createdAt":"createdAt","updatedAt":"updatedAt"}"#);
    let reversed = with(r#"{"updatedAt":"updatedAt","createdAt":"createdAt"}"#);
    let only_updated = with(r#"{"updatedAt":"updatedAt"}"#);
    let swapped = with(r#"{"createdAt":"updatedAt","updatedAt":"createdAt"}"#);
    assert_eq!(h(&both), h(&reversed), "key order does not matter");
    assert_ne!(h(plain), h(&both));
    assert_ne!(h(&both), h(&only_updated));
    assert_ne!(h(&both), h(&swapped));
}

#[test]
fn schema_hash_with_timestamps_is_pinned() {
    // Backup headers persist this digest and restore compares it across
    // releases. If this fails, the hash format drifted.
    let d = r#"{"posts":{"idField":"id","fields":[
          {"name":"id","type":"id"},{"name":"title","type":"string"},
          {"name":"created","type":"date"},{"name":"updatedAt","type":"date"}],
          "indexes":[{"field":"updatedAt","unique":false}],
          "timestamps":{"createdAt":"created","updatedAt":"updatedAt"}}}"#;
    let hex = SchemaIr::compile(d)
        .unwrap()
        .schema_hash()
        .iter()
        .fold(String::new(), |mut s, b| {
            write!(s, "{b:02x}").unwrap();
            s
        });
    assert_eq!(
        hex,
        "60f32134f79a807409cdf8a7e17ba5b8b52d1dfe3bc01cc7876e01e246acda0c"
    );
}
