//! Full-text search: index maintenance on every write path, ranking, query
//! syntax, filters, transactions, schema changes, backup/restore and live
//! searches.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use nookdb_core::collection::Collection;
use nookdb_core::index::sync_indexes;
use nookdb_core::live::{EmitSink, LiveEngine};
use nookdb_core::schema::ir::SchemaIr;
use nookdb_core::search::SearchOptions;
use nookdb_core::{read_backup, write_backup, Database, NookErrorKind, RestoreOptions};
use serde_json::{json, Value};

const NOTES: &str = r#"{"notes":{"idField":"id","fields":[
    {"name":"id","type":"id"},
    {"name":"title","type":"string","searchable":true},
    {"name":"body","type":"string","searchable":true,"optional":true},
    {"name":"tags","type":"array","items":{"type":"string"},"searchable":true,"optional":true},
    {"name":"done","type":"boolean","optional":true}]}}"#;

/// No results.
const NONE: [&str; 0] = [];

fn schema() -> SchemaIr {
    SchemaIr::compile(NOTES).unwrap()
}

fn open(s: &SchemaIr) -> Database {
    let db = Database::open_in_memory().unwrap();
    sync_indexes(&db, s).unwrap();
    db
}

fn opts(json: &str) -> SearchOptions {
    SearchOptions::parse(Some(json)).unwrap()
}

/// Ids of the results of `query`, best first.
fn hits(c: &Collection<'_>, query: &str) -> Vec<String> {
    hits_with(c, query, &SearchOptions::default())
}

fn hits_with(c: &Collection<'_>, query: &str, o: &SearchOptions) -> Vec<String> {
    c.search(query, o)
        .unwrap()
        .iter()
        .map(|r| r.doc["id"].as_str().unwrap().to_string())
        .collect()
}

fn sorted(mut v: Vec<String>) -> Vec<String> {
    v.sort();
    v
}

fn seed(c: &Collection<'_>) {
    for doc in [
        json!({"id":"1","title":"Local-first apps","body":"Sync your data when online. Local first is the future.","tags":["sync","offline"]}),
        json!({"id":"2","title":"Shopping list","body":"Buy milk, eggs and bread","done":true}),
        json!({"id":"3","title":"İstanbul trip","body":"Visit the Bosphorus and eat a simit in ISTANBUL","tags":["travel"]}),
        json!({"id":"4","title":"Café notes","body":"The first café opened in 1554.","tags":["history","coffee"]}),
    ] {
        c.insert(&doc).unwrap();
    }
}

#[test]
fn plain_terms_are_anded_and_case_and_accent_insensitive() {
    let s = schema();
    let db = open(&s);
    let c = Collection::new(&db, &s, "notes").unwrap();
    seed(&c);
    assert_eq!(hits(&c, "milk"), ["2"]);
    assert_eq!(hits(&c, "MILK bread"), ["2"]);
    assert_eq!(hits(&c, "milk travel"), NONE, "AND semantics");
    assert_eq!(hits(&c, "cafe"), ["4"]);
    assert_eq!(hits(&c, "CAFÉ"), ["4"]);
    assert_eq!(hits(&c, "1554"), ["4"]);
    // The term may be in any searchable field, the array included.
    assert_eq!(hits(&c, "travel bosphorus"), ["3"]);
    assert_eq!(hits(&c, ""), NONE);
    assert_eq!(hits(&c, "   "), NONE);
}

#[test]
fn turkish_i_variants_match_each_other() {
    let s = schema();
    let db = open(&s);
    let c = Collection::new(&db, &s, "notes").unwrap();
    seed(&c);
    for q in ["istanbul", "İstanbul", "ISTANBUL", "ıstanbul", "Istanbul"] {
        assert_eq!(hits(&c, q), ["3"], "{q}");
    }
    c.insert(&json!({"id":"5","title":"Işık ve ılık su"}))
        .unwrap();
    assert_eq!(hits(&c, "IŞIK"), ["5"]);
    assert_eq!(hits(&c, "isik ilik"), ["5"]);
}

#[test]
fn prefix_phrase_and_exclusion() {
    let s = schema();
    let db = open(&s);
    let c = Collection::new(&db, &s, "notes").unwrap();
    seed(&c);
    assert_eq!(sorted(hits(&c, "fir*")), ["1", "4"]);
    assert_eq!(hits(&c, "bosph*"), ["3"]);
    assert_eq!(hits(&c, "zzz*"), NONE);
    // Phrase: adjacent, in order.
    assert_eq!(hits(&c, "\"local first\""), ["1"]);
    assert_eq!(hits(&c, "\"first local\""), NONE);
    assert_eq!(hits(&c, "\"first ca*\""), ["4"]);
    // A hyphenated word is a phrase.
    assert_eq!(hits(&c, "local-first"), ["1"]);
    // Exclusion.
    assert_eq!(hits(&c, "first -cafe"), ["1"]);
    assert_eq!(hits(&c, "first -\"local first\""), ["4"]);
    assert_eq!(hits(&c, "-milk"), NONE, "no positive clause");
    // Phrases never span two array items.
    c.insert(&json!({"id":"9","title":"x","tags":["alpha","beta"]}))
        .unwrap();
    assert_eq!(hits(&c, "alpha beta"), ["9"]);
    assert_eq!(hits(&c, "\"alpha beta\""), NONE);
}

#[test]
fn bm25_ranks_rarer_denser_and_shorter_matches_higher() {
    let s = schema();
    let db = open(&s);
    let c = Collection::new(&db, &s, "notes").unwrap();
    c.insert(&json!({"id":"a","title":"nook"})).unwrap();
    c.insert(&json!({"id":"b","title":"nook database for desktop apps written in rust"}))
        .unwrap();
    c.insert(&json!({"id":"c","title":"nook nook nook database"}))
        .unwrap();
    c.insert(&json!({"id":"d","title":"unrelated"})).unwrap();
    let got = hits(&c, "nook");
    assert_eq!(got.len(), 3);
    assert_eq!(
        got[2], "b",
        "the longest document with one occurrence is last: {got:?}"
    );
    // Equal documents tie and fall back to id order.
    c.insert(&json!({"id":"e2","title":"same words"})).unwrap();
    c.insert(&json!({"id":"e1","title":"same words"})).unwrap();
    assert_eq!(hits(&c, "same"), ["e1", "e2"]);
    // A rare term outweighs a common one.
    let r = c
        .search("nook database", &SearchOptions::default())
        .unwrap();
    assert!(r.windows(2).all(|w| w[0].score >= w[1].score));
    assert!(r.iter().all(|h| h.score > 0.0));
}

#[test]
fn filter_fields_limit_and_offset() {
    let s = schema();
    let db = open(&s);
    let c = Collection::new(&db, &s, "notes").unwrap();
    seed(&c);
    c.insert(&json!({"id":"5","title":"first draft","done":true}))
        .unwrap();
    let all = hits(&c, "first");
    assert_eq!(sorted(all.clone()), ["1", "4", "5"]);
    assert_eq!(
        hits_with(&c, "first", &opts(r#"{"filter":{"done":true}}"#)),
        ["5"]
    );
    assert_eq!(
        sorted(hits_with(
            &c,
            "first",
            &opts(r#"{"filter":{"done":{"$ne":true}}}"#)
        )),
        ["1", "4"]
    );
    assert_eq!(hits_with(&c, "first", &opts(r#"{"limit":1}"#)), all[..1]);
    assert_eq!(
        hits_with(&c, "first", &opts(r#"{"offset":1,"limit":5}"#)),
        all[1..]
    );
    assert_eq!(hits_with(&c, "first", &opts(r#"{"limit":0}"#)), NONE);
    // Restrict to one field.
    assert_eq!(
        sorted(hits_with(&c, "first", &opts(r#"{"fields":["title"]}"#))),
        ["1", "5"]
    );
    assert_eq!(
        hits_with(&c, "offline", &opts(r#"{"fields":["title","body"]}"#)),
        NONE
    );
    assert_eq!(
        hits_with(&c, "offline", &opts(r#"{"fields":["tags"]}"#)),
        ["1"]
    );

    let e = c.search("x", &opts(r#"{"fields":["done"]}"#)).unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::InvalidArg);
    assert!(e.to_string().contains("not searchable"), "{e}");
    let e = c
        .search("x", &opts(r#"{"filter":{"done":{"$bogus":1}}}"#))
        .unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::InvalidArg);
}

#[test]
fn explain_reports_terms_candidates_and_reads() {
    let s = schema();
    let db = open(&s);
    let c = Collection::new(&db, &s, "notes").unwrap();
    seed(&c);
    let plan = c
        .explain_search("fir* -cafe", &opts(r#"{"limit":1,"fields":["body"]}"#))
        .unwrap();
    assert_eq!(plan.fields, ["body"]);
    assert_eq!(plan.clauses[0].clause, "fir*");
    assert_eq!(plan.clauses[0].fields[0].terms, ["first"]);
    assert_eq!(plan.clauses[0].fields[0].docs, 2);
    assert!(plan.clauses[1].negated);
    assert_eq!((plan.candidates, plan.examined, plan.returned), (1, 1, 1));
    assert!(!plan.filtered);
    let j = plan.to_json();
    assert_eq!(j["kind"], "search");
    assert_eq!(j["clauses"][0]["fields"][0]["terms"][0], "first");
}

#[test]
fn every_write_path_maintains_the_index() {
    let s = schema();
    let db = open(&s);
    let c = Collection::new(&db, &s, "notes").unwrap();
    // insertMany
    c.insert_many(&[
        json!({"id":"a","title":"apple pie"}),
        json!({"id":"b","title":"banana bread"}),
    ])
    .unwrap();
    assert_eq!(hits(&c, "apple"), ["a"]);
    // update with operators: old terms go, new terms come.
    c.update(&json!({"id":"a"}), &json!({"$set":{"title":"cherry tart"}}))
        .unwrap();
    assert_eq!(hits(&c, "apple"), NONE);
    assert_eq!(hits(&c, "cherry"), ["a"]);
    // $push onto the searchable array.
    c.update(&json!({"id":"b"}), &json!({"$push":{"tags":"baking"}}))
        .unwrap();
    assert_eq!(hits(&c, "baking"), ["b"]);
    // $unset of an optional searchable field.
    c.update(&json!({"id":"b"}), &json!({"$unset":{"tags":true}}))
        .unwrap();
    assert_eq!(hits(&c, "baking"), NONE);
    // upsert: insert, then replace.
    c.upsert(&json!({"id":"c","title":"date loaf"})).unwrap();
    assert_eq!(hits(&c, "date"), ["c"]);
    c.upsert(&json!({"id":"c","title":"elderberry jam"}))
        .unwrap();
    assert_eq!(hits(&c, "date"), NONE);
    assert_eq!(hits(&c, "elderberry"), ["c"]);
    // delete
    c.delete(&json!({"id":"c"})).unwrap();
    assert_eq!(hits(&c, "elderberry"), NONE);
    assert_eq!(hits(&c, "bread"), ["b"]);
    // A failed write leaves the index untouched.
    c.insert(&json!({"id":"a","title":"fig"})).unwrap_err();
    assert_eq!(hits(&c, "fig"), NONE);
    // Statistics stay exact: deleting everything empties them, so a fresh
    // insert scores like the first document of an empty collection.
    c.delete(&json!({})).unwrap();
    c.insert(&json!({"id":"z","title":"solo"})).unwrap();
    let fresh_db = open(&s);
    let fresh = Collection::new(&fresh_db, &s, "notes").unwrap();
    fresh.insert(&json!({"id":"z","title":"solo"})).unwrap();
    let opt = SearchOptions::default();
    assert_eq!(
        c.search("solo", &opt).unwrap()[0].score,
        fresh.search("solo", &opt).unwrap()[0].score
    );
}

#[test]
fn a_search_inside_a_transaction_sees_its_own_writes() {
    let s = schema();
    let db = open(&s);
    let c = Collection::new(&db, &s, "notes").unwrap();
    c.insert(&json!({"id":"old","title":"stale entry"}))
        .unwrap();
    let opt = SearchOptions::default();
    // A redb write transaction.
    db.write(|tx| {
        c.insert_in_tx(tx, &json!({"id":"new","title":"pending entry"}))?;
        c.delete_in_tx(tx, &json!({"id":"old"}))?;
        let got: Vec<Value> = c
            .search_in_tx(tx, "entry", &opt)?
            .into_iter()
            .map(|r| r.doc)
            .collect();
        assert_eq!(got, vec![json!({"id":"new","title":"pending entry"})]);
        Ok(())
    })
    .unwrap();
    // The buffered transactions behind `db.transaction`.
    let mut o = db.begin_overlay().unwrap();
    o.apply(|tx| c.insert_in_tx(tx, &json!({"id":"x","title":"overlay only"})))
        .unwrap();
    let json = o
        .apply(|tx| c.search_json_in_tx(tx, "overlay", &opt))
        .unwrap();
    assert!(json.contains("\"x\""), "{json}");
    assert_eq!(hits(&c, "overlay"), NONE, "not committed yet");
    db.commit_overlay(Some(o), |_| Ok(())).unwrap();
    assert_eq!(hits(&c, "overlay"), ["x"]);
}

#[test]
fn sync_builds_and_drops_search_indexes_on_schema_change() {
    let plain = SchemaIr::compile(&NOTES.replace(r#","searchable":true"#, "")).unwrap();
    let s = schema();
    assert_ne!(plain.schema_hash(), s.schema_hash());
    let db = open(&plain);
    let c = Collection::new(&db, &plain, "notes").unwrap();
    c.insert(&json!({"id":"1","title":"written before","tags":["early"]}))
        .unwrap();
    let e = c.search("before", &SearchOptions::default()).unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Schema);

    // The field becomes searchable: existing documents are indexed.
    let report = sync_indexes(&db, &s).unwrap();
    let mut built = report.search_built;
    built.sort();
    assert_eq!(
        built,
        [
            ("notes".into(), "body".into()),
            ("notes".into(), "tags".into()),
            ("notes".into(), "title".into())
        ]
    );
    assert!(sync_indexes(&db, &s).unwrap().is_noop());
    let c = Collection::new(&db, &s, "notes").unwrap();
    assert_eq!(hits(&c, "before"), ["1"]);
    assert_eq!(hits(&c, "early"), ["1"]);

    // Only `title` stays searchable: the other two indexes are dropped.
    let title_only = SchemaIr::compile(&NOTES.replace(r#","searchable":true"#, "").replace(
        r#""title","type":"string""#,
        r#""title","type":"string","searchable":true"#,
    ))
    .unwrap();
    let report = sync_indexes(&db, &title_only).unwrap();
    let mut dropped = report.search_dropped;
    dropped.sort();
    assert_eq!(
        dropped,
        [
            ("notes".into(), "body".into()),
            ("notes".into(), "tags".into())
        ]
    );
    let c = Collection::new(&db, &title_only, "notes").unwrap();
    assert_eq!(hits(&c, "before"), ["1"]);
    let e = c
        .search("early", &opts(r#"{"fields":["tags"]}"#))
        .unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::InvalidArg);
}

#[test]
fn a_build_after_incremental_writes_keeps_exact_statistics() {
    // Writes made without a sync still index the document; the later build
    // must not count them twice.
    let s = schema();
    let db = Database::open_in_memory().unwrap();
    let c = Collection::new(&db, &s, "notes").unwrap();
    c.insert(&json!({"id":"1","title":"twice"})).unwrap();
    sync_indexes(&db, &s).unwrap();
    let fresh = open(&s);
    let f = Collection::new(&fresh, &s, "notes").unwrap();
    f.insert(&json!({"id":"1","title":"twice"})).unwrap();
    let o = SearchOptions::default();
    assert_eq!(
        c.search("twice", &o).unwrap(),
        f.search("twice", &o).unwrap()
    );
}

#[test]
fn backup_restore_rebuilds_the_search_index() {
    let s = schema();
    let src = open(&s);
    seed(&Collection::new(&src, &s, "notes").unwrap());
    let mut bytes = Vec::new();
    write_backup(&src, &mut bytes, Some(s.schema_hash())).unwrap();

    let dst = open(&s);
    read_backup(&dst, &mut bytes.as_slice(), RestoreOptions::default()).unwrap();
    let report = sync_indexes(&dst, &s).unwrap();
    assert_eq!(report.search_built.len(), 3);
    let before = Collection::new(&src, &s, "notes").unwrap();
    let after = Collection::new(&dst, &s, "notes").unwrap();
    let none = SearchOptions::default();
    for q in ["first", "istanbul", "fir* -cafe", "\"local first\""] {
        assert_eq!(
            before.search(q, &none).unwrap(),
            after.search(q, &none).unwrap(),
            "{q}"
        );
    }
    // Overwriting restore into a populated database.
    let c = Collection::new(&dst, &s, "notes").unwrap();
    c.insert(&json!({"id":"extra","title":"gone after restore"}))
        .unwrap();
    let o2 = RestoreOptions {
        allow_overwrite: true,
        ..RestoreOptions::default()
    };
    read_backup(&dst, &mut bytes.as_slice(), o2).unwrap();
    sync_indexes(&dst, &s).unwrap();
    assert_eq!(hits(&c, "gone"), NONE);
    assert_eq!(hits(&c, "milk"), ["2"]);
}

#[test]
fn searchable_is_only_allowed_on_text() {
    for bad in [
        r#"{"c":{"idField":"id","fields":[{"name":"id","type":"id"},{"name":"n","type":"number","searchable":true}]}}"#,
        r#"{"c":{"idField":"id","fields":[{"name":"id","type":"id"},{"name":"n","type":"array","items":{"type":"number"},"searchable":true}]}}"#,
        r#"{"c":{"idField":"id","fields":[{"name":"id","type":"id"},{"name":"n","type":"array","items":{"type":"string","searchable":true}}]}}"#,
    ] {
        let e = SchemaIr::compile(bad).unwrap_err();
        assert_eq!(e.kind(), NookErrorKind::Schema, "{bad}");
    }
}

#[test]
fn cjk_queries_match_adjacent_characters() {
    let s = schema();
    let db = open(&s);
    let c = Collection::new(&db, &s, "notes").unwrap();
    c.insert(&json!({"id":"1","title":"東京タワーに行く"}))
        .unwrap();
    c.insert(&json!({"id":"2","title":"京都と東北"})).unwrap();
    assert_eq!(hits(&c, "東京"), ["1"]);
    assert_eq!(sorted(hits(&c, "東 京")), ["1", "2"]);
    assert_eq!(hits(&c, "タワー"), ["1"]);
}

// ── live ─────────────────────────────────────────────────────────────────────

#[derive(Default)]
struct VecSink(Mutex<Vec<String>>);
impl EmitSink for VecSink {
    fn emit(&self, envelope_json: &str) {
        self.0.lock().unwrap().push(envelope_json.to_string());
    }
    fn is_closed(&self) -> bool {
        false
    }
}

fn wait_until(f: impl Fn() -> bool) {
    let start = Instant::now();
    while !f() {
        assert!(start.elapsed() < Duration::from_secs(5), "timed out");
        std::thread::sleep(Duration::from_millis(2));
    }
}

fn live_ids(envelope: &str) -> Vec<String> {
    let v: Value = serde_json::from_str(envelope).unwrap();
    assert_eq!(v["ok"], true, "{envelope}");
    v["value"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| {
            assert!(h["score"].as_f64().unwrap() > 0.0);
            h["doc"]["id"].as_str().unwrap().to_string()
        })
        .collect()
}

#[test]
fn live_search_emits_only_when_results_change() {
    let s = Arc::new(schema());
    let db = Arc::new(open(&s));
    let c = Collection::new(&db, &s, "notes").unwrap();
    c.insert(&json!({"id":"1","title":"nook basics"})).unwrap();
    let engine = LiveEngine::new(db.clone(), s.clone());
    let sink = Arc::new(VecSink::default());
    let (_sub, initial) = engine.register_search(
        "notes",
        "nook*".to_string(),
        opts(r#"{"filter":{"done":{"$ne":true}}}"#),
        sink.clone(),
    );
    assert_eq!(live_ids(&initial), ["1"]);

    // A matching insert emits.
    c.insert(&json!({"id":"2","title":"nookdb"})).unwrap();
    wait_until(|| sink.0.lock().unwrap().len() == 1);
    assert_eq!(sorted(live_ids(&sink.0.lock().unwrap()[0])), ["1", "2"]);

    // Unrelated writes shift the collection statistics (and so the scores)
    // but not the results: nothing is emitted. A later matching write is
    // the next emission, which proves the unrelated ones were processed.
    c.insert(&json!({"id":"3","title":"other words"})).unwrap();
    c.insert(&json!({"id":"4","title":"nook done","done":true}))
        .unwrap();
    c.update(&json!({"id":"1"}), &json!({"$set":{"done":true}}))
        .unwrap();
    wait_until(|| sink.0.lock().unwrap().len() == 2);
    assert_eq!(live_ids(&sink.0.lock().unwrap()[1]), ["2"]);
    c.insert(&json!({"id":"5","title":"zzz"})).unwrap();
    c.insert(&json!({"id":"6","title":"nook again"})).unwrap();
    wait_until(|| sink.0.lock().unwrap().len() == 3);
    assert_eq!(sorted(live_ids(&sink.0.lock().unwrap()[2])), ["2", "6"]);
}

#[test]
fn live_search_on_a_collection_without_searchable_fields_reports_an_error() {
    let s = Arc::new(
        SchemaIr::compile(r#"{"c":{"idField":"id","fields":[{"name":"id","type":"id"}]}}"#)
            .unwrap(),
    );
    let db = Arc::new(open(&s));
    let engine = LiveEngine::new(db, s);
    let (_sub, initial) = engine.register_search(
        "c",
        "x".to_string(),
        SearchOptions::default(),
        Arc::new(VecSink::default()),
    );
    assert!(
        initial.contains("\"ok\":false") && initial.contains("[schema]"),
        "{initial}"
    );
}

// ── search == naive scan ─────────────────────────────────────────────────────

mod naive {
    use super::*;
    use nookdb_core::search::tokenize::tokenize;
    use proptest::prelude::*;

    const WORDS: &[&str] = &[
        "nook",
        "nookdb",
        "local",
        "first",
        "İstanbul",
        "istanbul",
        "café",
        "cafe",
        "sync",
        "data",
        "2024",
        "ışık",
        "ISIK",
        "note",
        "notes",
    ];

    fn text() -> impl Strategy<Value = String> {
        proptest::collection::vec(proptest::sample::select(WORDS), 0..8).prop_map(|w| w.join(" "))
    }

    /// The documents whose title or body contains every query term
    /// (exact or prefix), computed by tokenizing every document.
    fn scan(docs: &[(String, String)], terms: &[(String, bool)]) -> Vec<String> {
        let mut out: Vec<String> = docs
            .iter()
            .enumerate()
            .filter(|(_, (t, b))| {
                let mut tokens = tokenize(t);
                tokens.extend(tokenize(b));
                terms.iter().all(|(q, prefix)| {
                    tokens.iter().any(|tok| {
                        if *prefix {
                            tok.starts_with(q.as_str())
                        } else {
                            tok == q
                        }
                    })
                })
            })
            .map(|(i, _)| format!("d{i}"))
            .collect();
        out.sort();
        out
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(64))]
        #[test]
        fn search_matches_a_naive_scan(
            docs in proptest::collection::vec((text(), text()), 0..12),
            query in proptest::collection::vec((proptest::sample::select(WORDS), any::<bool>()), 1..3),
            deleted in proptest::collection::vec(any::<bool>(), 12),
        ) {
            let s = schema();
            let db = open(&s);
            let c = Collection::new(&db, &s, "notes").unwrap();
            for (i, (t, b)) in docs.iter().enumerate() {
                c.insert(&json!({"id": format!("d{i}"), "title": t, "body": b})).unwrap();
            }
            // Delete some documents again: the index must forget them.
            let mut live = Vec::new();
            for (i, d) in docs.iter().enumerate() {
                if deleted[i] {
                    c.delete(&json!({"id": format!("d{i}")})).unwrap();
                    live.push((String::new(), String::new()));
                } else {
                    live.push(d.clone());
                }
            }
            let terms: Vec<(String, bool)> = query
                .iter()
                .map(|(w, p)| {
                    let t = tokenize(w).remove(0);
                    let t = if *p { t.chars().take(3).collect() } else { t };
                    (t, *p)
                })
                .collect();
            let text: Vec<String> = terms
                .iter()
                .map(|(t, p)| if *p { format!("{t}*") } else { t.clone() })
                .collect();
            let got = sorted(hits(&c, &text.join(" ")));
            prop_assert_eq!(got, scan(&live, &terms));
        }
    }
}

/// users <- posts.authorId (cascade), posts.editorId (setNull); post titles
/// and bodies are searchable.
const BLOG: &str = r#"{
  "users":{"idField":"id","fields":[{"name":"id","type":"id"},{"name":"name","type":"string"}]},
  "posts":{"idField":"id","fields":[
    {"name":"id","type":"id"},
    {"name":"title","type":"string","searchable":true},
    {"name":"authorId","type":"ref","ref":{"collection":"users","onDelete":"cascade"}},
    {"name":"editorId","type":"ref","nullable":true,"optional":true,
     "ref":{"collection":"users","onDelete":"setNull"}}]}
}"#;

#[test]
fn a_cascade_delete_removes_the_referencing_documents_from_the_search_index() {
    let s = SchemaIr::compile(BLOG).unwrap();
    let db = open(&s);
    let users = Collection::new(&db, &s, "users").unwrap();
    let posts = Collection::new(&db, &s, "posts").unwrap();
    users.insert(&json!({"id":"u1","name":"Ada"})).unwrap();
    users.insert(&json!({"id":"u2","name":"Bob"})).unwrap();
    posts
        .insert(&json!({"id":"p1","title":"local first notes","authorId":"u1"}))
        .unwrap();
    posts
        .insert(&json!({"id":"p2","title":"local first sync","authorId":"u1","editorId":"u2"}))
        .unwrap();
    posts
        .insert(&json!({"id":"p3","title":"local first apps","authorId":"u2","editorId":"u1"}))
        .unwrap();
    assert_eq!(sorted(hits(&posts, "local")), ["p1", "p2", "p3"]);

    // Deleting u1 cascades to p1 and p2 and sets p3's editor to null.
    assert_eq!(users.delete(&json!({"id":"u1"})).unwrap(), 1);
    assert_eq!(hits(&posts, "local"), ["p3"]);
    assert_eq!(hits(&posts, "notes"), NONE);
    assert_eq!(hits(&posts, "sync"), NONE);
    let p3 = posts.search("apps", &SearchOptions::default()).unwrap();
    assert_eq!(p3.len(), 1);
    assert_eq!(p3[0].doc["editorId"], Value::Null);

    // The statistics forgot the cascaded documents too: the survivor scores
    // like the only document of a fresh collection.
    let fresh_db = open(&s);
    let fresh_users = Collection::new(&fresh_db, &s, "users").unwrap();
    let fresh = Collection::new(&fresh_db, &s, "posts").unwrap();
    fresh_users
        .insert(&json!({"id":"u2","name":"Bob"}))
        .unwrap();
    fresh
        .insert(&json!({"id":"p3","title":"local first apps","authorId":"u2","editorId":null}))
        .unwrap();
    let opt = SearchOptions::default();
    assert_eq!(
        posts.search("local", &opt).unwrap()[0].score,
        fresh.search("local", &opt).unwrap()[0].score
    );
}

#[test]
fn search_refuses_include() {
    let s = SchemaIr::compile(BLOG).unwrap();
    let e = SearchOptions::parse(Some(r#"{"include":["author"]}"#)).unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::InvalidArg);
    assert!(e.to_string().contains("include"), "{e}");
    let e = SearchOptions::parse_live(Some(r#"{"query":"x","include":["author"]}"#)).unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::InvalidArg);
    // The schema itself is fine with references and searchable fields.
    assert_eq!(
        s.collection("posts").unwrap().searchable_fields().count(),
        1
    );
}

#[test]
fn searchable_fields_coexist_with_timestamps() {
    let s = SchemaIr::compile(
        r#"{"notes":{"idField":"id","fields":[
          {"name":"id","type":"id"},
          {"name":"title","type":"string","searchable":true},
          {"name":"createdAt","type":"date"},
          {"name":"updatedAt","type":"date"}],
          "timestamps":{"createdAt":"createdAt","updatedAt":"updatedAt"}}}"#,
    )
    .unwrap();
    let db = open(&s);
    let c = Collection::new(&db, &s, "notes").unwrap();
    c.insert(&json!({"id":"1","title":"first draft"})).unwrap();
    c.update(&json!({"id":"1"}), &json!({"$set":{"title":"final copy"}}))
        .unwrap();
    assert_eq!(hits(&c, "draft"), NONE);
    let found = c.search("final", &SearchOptions::default()).unwrap();
    assert_eq!(found.len(), 1);
    assert!(found[0].doc["createdAt"].is_string());
    assert!(found[0].doc["updatedAt"].is_string());
    // Dates are not text: a timestamp value is not a search term.
    let year = found[0].doc["createdAt"].as_str().unwrap()[..4].to_string();
    assert_eq!(hits(&c, &year), NONE);
}
