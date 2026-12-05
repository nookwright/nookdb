//! References between documents: schema checks, integrity on write,
//! `onDelete` rules, `include` and live queries that include relations.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use nookdb_core::collection::Collection;
use nookdb_core::query::QueryOptions;
use nookdb_core::relations::{verify_references, ReferenceCheckReport};
use nookdb_core::schema::ir::{OnDelete, SchemaIr};
use nookdb_core::{Database, EmitSink, LiveEngine, NookErrorKind};
use serde_json::{json, Value};

/// users <- posts.authorId (restrict), posts.editorId (setNull, nullable),
/// comments.postId (cascade), comments.parentId (cascade, self, optional).
const BLOG: &str = r#"{
  "users":{"idField":"id","fields":[{"name":"id","type":"id"},{"name":"name","type":"string"}]},
  "posts":{"idField":"id","fields":[
    {"name":"id","type":"id"},
    {"name":"title","type":"string"},
    {"name":"authorId","type":"ref","ref":{"collection":"users"}},
    {"name":"editorId","type":"ref","nullable":true,"optional":true,
     "ref":{"collection":"users","onDelete":"setNull"}}]},
  "comments":{"idField":"id","fields":[
    {"name":"id","type":"id"},
    {"name":"postId","type":"ref","ref":{"collection":"posts","onDelete":"cascade"}},
    {"name":"parentId","type":"ref","optional":true,
     "ref":{"collection":"comments","onDelete":"cascade"}}]}
}"#;

fn blog() -> (Database, SchemaIr) {
    (
        Database::open_in_memory().unwrap(),
        SchemaIr::compile(BLOG).unwrap(),
    )
}

fn coll<'a>(db: &'a Database, ir: &'a SchemaIr, name: &str) -> Collection<'a> {
    Collection::new(db, ir, name).unwrap()
}

fn seed(db: &Database, ir: &SchemaIr) {
    let users = coll(db, ir, "users");
    users.insert(&json!({"id":"u1","name":"Ada"})).unwrap();
    users.insert(&json!({"id":"u2","name":"Bob"})).unwrap();
    let posts = coll(db, ir, "posts");
    posts
        .insert(&json!({"id":"p1","title":"one","authorId":"u1","editorId":"u2"}))
        .unwrap();
    posts
        .insert(&json!({"id":"p2","title":"two","authorId":"u1"}))
        .unwrap();
}

fn compile_err(d: &str) -> String {
    let e = SchemaIr::compile(d).unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Schema, "{e}");
    e.to_string()
}

fn ids(docs: &[Value]) -> Vec<&str> {
    docs.iter().map(|d| d["id"].as_str().unwrap()).collect()
}

fn opts(include: &[&str]) -> QueryOptions {
    QueryOptions {
        include: include.iter().map(ToString::to_string).collect(),
        ..QueryOptions::default()
    }
}

// ── schema ───────────────────────────────────────────────────────────────────

#[test]
fn compiles_references_with_relation_names_and_automatic_indexes() {
    let ir = SchemaIr::compile(BLOG).unwrap();
    let posts = ir.collection("posts").unwrap();
    let (f, r) = posts.relation("author").unwrap();
    assert_eq!(f.name, "authorId");
    assert_eq!(r.collection, "users");
    assert_eq!(r.on_delete, OnDelete::Restrict);
    assert_eq!(
        posts.relation("editor").unwrap().1.on_delete,
        OnDelete::SetNull
    );
    let indexed: Vec<_> = posts.indexes.iter().map(|i| i.fields.clone()).collect();
    assert_eq!(
        indexed,
        vec![vec!["authorId".to_string()], vec!["editorId".to_string()]]
    );
    assert!(posts.indexes.iter().all(|i| !i.unique));
    let inbound: Vec<_> = ir
        .inbound_refs("users")
        .iter()
        .map(|r| (r.collection.as_str(), r.field.as_str()))
        .collect();
    assert_eq!(inbound, vec![("posts", "authorId"), ("posts", "editorId")]);
    assert_eq!(ir.inbound_refs("comments").len(), 1);
}

#[test]
fn relation_name_defaults_and_overrides() {
    let ir = SchemaIr::compile(
        r#"{"u":{"idField":"id","fields":[{"name":"id","type":"id"},
            {"name":"owner_id","type":"ref","ref":{"collection":"u"}},
            {"name":"parent","type":"ref","optional":true,"ref":{"collection":"u"}},
            {"name":"reviewer","type":"ref","optional":true,"ref":{"collection":"u","as":"reviewedBy"}}]}}"#,
    )
    .unwrap();
    let u = ir.collection("u").unwrap();
    assert_eq!(u.relation("owner").unwrap().0.name, "owner_id");
    assert_eq!(u.relation("parent").unwrap().0.name, "parent");
    assert_eq!(u.relation("reviewedBy").unwrap().0.name, "reviewer");
    assert!(u.relation("reviewer").is_none());
}

#[test]
fn declared_index_starting_with_the_reference_replaces_the_automatic_one() {
    let ir = SchemaIr::compile(
        r#"{"u":{"idField":"id","fields":[{"name":"id","type":"id"}]},
            "p":{"idField":"id","fields":[{"name":"id","type":"id"},
              {"name":"uId","type":"ref","ref":{"collection":"u"}},
              {"name":"at","type":"date"}],
              "indexes":[{"fields":["uId","at"],"unique":false}]}}"#,
    )
    .unwrap();
    assert_eq!(ir.collection("p").unwrap().indexes.len(), 1);
}

#[test]
fn unknown_target_names_both_collections() {
    let msg = compile_err(
        r#"{"posts":{"idField":"id","fields":[{"name":"id","type":"id"},
            {"name":"authorId","type":"ref","ref":{"collection":"users"}}]}}"#,
    );
    assert!(msg.contains("\"authorId\""), "{msg}");
    assert!(msg.contains("\"posts\""), "{msg}");
    assert!(msg.contains("\"users\""), "{msg}");
}

#[test]
fn set_null_requires_a_nullable_reference() {
    let msg = compile_err(
        r#"{"u":{"idField":"id","fields":[{"name":"id","type":"id"},
            {"name":"bossId","type":"ref","optional":true,"ref":{"collection":"u","onDelete":"setNull"}}]}}"#,
    );
    assert!(msg.contains("setNull") && msg.contains("nullable"), "{msg}");
}

#[test]
fn rejects_unknown_on_delete_arrays_of_references_and_clashing_names() {
    let msg = compile_err(
        r#"{"u":{"idField":"id","fields":[{"name":"id","type":"id"},
            {"name":"bossId","type":"ref","ref":{"collection":"u","onDelete":"nuke"}}]}}"#,
    );
    assert!(msg.contains("nuke"), "{msg}");
    let msg = compile_err(
        r#"{"u":{"idField":"id","fields":[{"name":"id","type":"id"},
            {"name":"friends","type":"array","items":{"type":"ref","ref":{"collection":"u"}}}]}}"#,
    );
    assert!(msg.contains("join collection"), "{msg}");
    let msg = compile_err(
        r#"{"u":{"idField":"id","fields":[{"name":"id","type":"id"},
            {"name":"boss","type":"string"},
            {"name":"bossId","type":"ref","ref":{"collection":"u"}}]}}"#,
    );
    assert!(msg.contains("\"boss\""), "{msg}");
    let msg = compile_err(
        r#"{"u":{"idField":"id","fields":[{"name":"id","type":"id"},
            {"name":"bossId","type":"ref","ref":{"collection":"u"}},
            {"name":"boss_id","type":"ref","ref":{"collection":"u"}}]}}"#,
    );
    assert!(msg.contains("both define relation"), "{msg}");
    let msg = compile_err(
        r#"{"u":{"idField":"id","fields":[{"name":"id","type":"id"},{"name":"x","type":"ref"}]}}"#,
    );
    assert!(msg.contains("'ref'"), "{msg}");
}

#[test]
fn references_change_the_schema_hash() {
    let h = |d: &str| SchemaIr::compile(d).unwrap().schema_hash();
    let base = r#"{"u":{"idField":"id","fields":[{"name":"id","type":"id"},
        {"name":"bossId","type":"string"}],"indexes":[{"field":"bossId","unique":false}]}}"#;
    let reference = r#"{"u":{"idField":"id","fields":[{"name":"id","type":"id"},
        {"name":"bossId","type":"ref","ref":{"collection":"u"}}]}}"#;
    let cascade = r#"{"u":{"idField":"id","fields":[{"name":"id","type":"id"},
        {"name":"bossId","type":"ref","ref":{"collection":"u","onDelete":"cascade"}}]}}"#;
    assert_ne!(h(base), h(reference));
    assert_ne!(h(reference), h(cascade));
}

// ── integrity on write ───────────────────────────────────────────────────────

#[test]
fn insert_with_a_missing_target_fails_and_names_both_documents() {
    let (db, ir) = blog();
    seed(&db, &ir);
    let e = coll(&db, &ir, "posts")
        .insert(&json!({"id":"p9","title":"x","authorId":"ghost"}))
        .unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Reference);
    let msg = e.to_string();
    assert!(msg.contains("posts \"p9\""), "{msg}");
    assert!(msg.contains("field \"authorId\""), "{msg}");
    assert!(msg.contains("users \"ghost\""), "{msg}");
    assert!(coll(&db, &ir, "posts")
        .find_one(&json!({"id":"p9"}))
        .unwrap()
        .is_none());
}

#[test]
fn null_and_absent_optional_references_are_not_checked() {
    let (db, ir) = blog();
    seed(&db, &ir);
    let posts = coll(&db, &ir, "posts");
    posts
        .insert(&json!({"id":"p3","title":"x","authorId":"u1","editorId":null}))
        .unwrap();
    coll(&db, &ir, "comments")
        .insert(&json!({"id":"c1","postId":"p3"}))
        .unwrap();
}

#[test]
fn update_and_upsert_check_changed_references() {
    let (db, ir) = blog();
    seed(&db, &ir);
    let posts = coll(&db, &ir, "posts");
    let e = posts
        .update(&json!({"id":"p1"}), &json!({"$set":{"authorId":"nobody"}}))
        .unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Reference);
    posts
        .update(&json!({"id":"p1"}), &json!({"$set":{"authorId":"u2"}}))
        .unwrap();
    let e = posts
        .upsert(&json!({"id":"p1","title":"one","authorId":"nobody"}))
        .unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Reference);
    let e = posts
        .upsert(&json!({"id":"p7","title":"new","authorId":"nobody"}))
        .unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Reference);
    assert_eq!(posts.count(&json!({})).unwrap(), 2);
    assert_eq!(
        posts.find_one(&json!({"id":"p1"})).unwrap().unwrap()["authorId"],
        json!("u2")
    );
}

#[test]
fn a_document_may_reference_itself() {
    let (db, ir) = blog();
    seed(&db, &ir);
    coll(&db, &ir, "comments")
        .insert(&json!({"id":"c1","postId":"p1","parentId":"c1"}))
        .unwrap();
}

#[test]
fn targets_written_earlier_in_the_same_transaction_count() {
    let (db, ir) = blog();
    let (users, posts) = (coll(&db, &ir, "users"), coll(&db, &ir, "posts"));
    db.write(|tx| {
        users.insert_in_tx(tx, &json!({"id":"u1","name":"Ada"}))?;
        posts.insert_in_tx(tx, &json!({"id":"p1","title":"t","authorId":"u1"}))
    })
    .unwrap();
    // A target deleted earlier in the transaction no longer counts.
    let e = db
        .write(|tx| {
            posts.delete_in_tx(tx, &json!({}))?;
            users.delete_in_tx(tx, &json!({"id":"u1"}))?;
            posts.insert_in_tx(tx, &json!({"id":"p2","title":"t","authorId":"u1"}))
        })
        .unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Reference);
    assert_eq!(posts.count(&json!({})).unwrap(), 1, "rolled back");
}

#[test]
fn targets_in_an_overlay_count() {
    let (db, ir) = blog();
    let (users, posts) = (coll(&db, &ir, "users"), coll(&db, &ir, "posts"));
    let mut overlay = db.begin_overlay().unwrap();
    overlay
        .apply(|tx| users.insert_in_tx(tx, &json!({"id":"u1","name":"Ada"})))
        .unwrap();
    overlay
        .apply(|tx| posts.insert_in_tx(tx, &json!({"id":"p1","title":"t","authorId":"u1"})))
        .unwrap();
    let e = overlay
        .apply(|tx| posts.insert_in_tx(tx, &json!({"id":"p2","title":"t","authorId":"u9"})))
        .unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Reference);
}

#[test]
fn insert_many_checks_after_the_whole_batch_and_names_the_document() {
    let (db, ir) = blog();
    seed(&db, &ir);
    let comments = coll(&db, &ir, "comments");
    // A child may come before its parent within one batch.
    comments
        .insert_many(&[
            json!({"id":"c2","postId":"p1","parentId":"c1"}),
            json!({"id":"c1","postId":"p1"}),
        ])
        .unwrap();
    let e = comments
        .insert_many(&[
            json!({"id":"c3","postId":"p1"}),
            json!({"id":"c4","postId":"nope"}),
        ])
        .unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Reference);
    assert!(e.to_string().contains("document 1: "), "{e}");
    assert_eq!(comments.count(&json!({})).unwrap(), 2);
}

// ── onDelete ─────────────────────────────────────────────────────────────────

#[test]
fn restrict_blocks_deleting_a_referenced_document() {
    let (db, ir) = blog();
    seed(&db, &ir);
    let e = coll(&db, &ir, "users")
        .delete(&json!({"id":"u1"}))
        .unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Reference);
    let msg = e.to_string();
    assert!(msg.contains("users \"u1\""), "{msg}");
    assert!(
        msg.contains("posts \"p1\"") || msg.contains("posts \"p2\""),
        "{msg}"
    );
    assert!(msg.contains("restrict"), "{msg}");
    assert_eq!(coll(&db, &ir, "users").count(&json!({})).unwrap(), 2);
    // Once nothing references it, the delete goes through.
    coll(&db, &ir, "posts")
        .delete(&json!({"authorId":"u1"}))
        .unwrap();
    assert_eq!(
        coll(&db, &ir, "users").delete(&json!({"id":"u1"})).unwrap(),
        1
    );
}

#[test]
fn restrict_allows_deleting_referrers_together_with_the_target() {
    let (db, ir) = blog();
    seed(&db, &ir);
    let (users, posts) = (coll(&db, &ir, "users"), coll(&db, &ir, "posts"));
    db.write(|tx| {
        posts.delete_in_tx(tx, &json!({}))?;
        users.delete_in_tx(tx, &json!({}))
    })
    .unwrap();
    assert_eq!(users.count(&json!({})).unwrap(), 0);
}

#[test]
fn set_null_clears_the_reference_in_the_same_transaction() {
    let (db, ir) = blog();
    seed(&db, &ir);
    let posts = coll(&db, &ir, "posts");
    posts
        .update(&json!({"id":"p2"}), &json!({"$set":{"authorId":"u2"}}))
        .unwrap();
    // u2 is p2's author (restrict) and p1's editor (setNull): restricted.
    assert_eq!(
        coll(&db, &ir, "users")
            .delete(&json!({"id":"u2"}))
            .unwrap_err()
            .kind(),
        NookErrorKind::Reference
    );
    assert_eq!(
        posts.find_one(&json!({"id":"p1"})).unwrap().unwrap()["editorId"],
        json!("u2"),
        "a failed delete changes nothing"
    );
    posts
        .update(&json!({"id":"p2"}), &json!({"$set":{"authorId":"u1"}}))
        .unwrap();
    assert_eq!(
        coll(&db, &ir, "users").delete(&json!({"id":"u2"})).unwrap(),
        1
    );
    let p1 = posts.find_one(&json!({"id":"p1"})).unwrap().unwrap();
    assert_eq!(p1["editorId"], Value::Null);
    assert_eq!(
        posts.count(&json!({"editorId":"u2"})).unwrap(),
        0,
        "index updated"
    );
}

#[test]
fn cascade_chains_across_collections_and_down_a_tree() {
    let (db, ir) = blog();
    seed(&db, &ir);
    let comments = coll(&db, &ir, "comments");
    comments
        .insert_many(&[
            json!({"id":"c1","postId":"p1"}),
            json!({"id":"c2","postId":"p1","parentId":"c1"}),
            json!({"id":"c3","postId":"p2","parentId":"c2"}),
            json!({"id":"c4","postId":"p2"}),
        ])
        .unwrap();
    // Deleting p1 removes c1 and c2 (postId), then c3 (parentId -> c2).
    assert_eq!(
        coll(&db, &ir, "posts").delete(&json!({"id":"p1"})).unwrap(),
        1
    );
    assert_eq!(ids(&comments.find(&json!({})).unwrap()), vec!["c4"]);
    // Within one collection the count includes cascaded documents.
    comments
        .insert_many(&[
            json!({"id":"c5","postId":"p2","parentId":"c4"}),
            json!({"id":"c6","postId":"p2","parentId":"c5"}),
        ])
        .unwrap();
    assert_eq!(comments.delete(&json!({"id":"c4"})).unwrap(), 3);
}

#[test]
fn cascade_stops_at_restrict_and_rolls_everything_back() {
    let d = r#"{
      "a":{"idField":"id","fields":[{"name":"id","type":"id"}]},
      "b":{"idField":"id","fields":[{"name":"id","type":"id"},
        {"name":"aId","type":"ref","ref":{"collection":"a","onDelete":"cascade"}}]},
      "c":{"idField":"id","fields":[{"name":"id","type":"id"},
        {"name":"bId","type":"ref","ref":{"collection":"b"}}]}}"#;
    let (db, ir) = (
        Database::open_in_memory().unwrap(),
        SchemaIr::compile(d).unwrap(),
    );
    coll(&db, &ir, "a").insert(&json!({"id":"a1"})).unwrap();
    coll(&db, &ir, "b")
        .insert(&json!({"id":"b1","aId":"a1"}))
        .unwrap();
    coll(&db, &ir, "c")
        .insert(&json!({"id":"c1","bId":"b1"}))
        .unwrap();
    let e = coll(&db, &ir, "a").delete(&json!({})).unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Reference);
    assert!(
        e.to_string().contains("cannot delete b \"b1\": c \"c1\""),
        "{e}"
    );
    assert_eq!(coll(&db, &ir, "b").count(&json!({})).unwrap(), 1);
}

#[test]
fn cascade_cycles_terminate() {
    // a <-> b cascade into each other; a document of each references the other.
    let d = r#"{
      "a":{"idField":"id","fields":[{"name":"id","type":"id"},
        {"name":"bId","type":"ref","nullable":true,"ref":{"collection":"b","onDelete":"cascade"}}]},
      "b":{"idField":"id","fields":[{"name":"id","type":"id"},
        {"name":"aId","type":"ref","ref":{"collection":"a","onDelete":"cascade"}}]}}"#;
    let (db, ir) = (
        Database::open_in_memory().unwrap(),
        SchemaIr::compile(d).unwrap(),
    );
    let (a, b) = (coll(&db, &ir, "a"), coll(&db, &ir, "b"));
    a.insert(&json!({"id":"a1","bId":null})).unwrap();
    b.insert(&json!({"id":"b1","aId":"a1"})).unwrap();
    a.update(&json!({"id":"a1"}), &json!({"$set":{"bId":"b1"}}))
        .unwrap();
    a.insert(&json!({"id":"a2","bId":"b1"})).unwrap();
    assert_eq!(a.delete(&json!({"id":"a1"})).unwrap(), 2);
    assert_eq!(
        a.count(&json!({})).unwrap() + b.count(&json!({})).unwrap(),
        0
    );
}

#[test]
fn delete_many_applies_rules_to_every_victim() {
    let (db, ir) = blog();
    seed(&db, &ir);
    coll(&db, &ir, "comments")
        .insert_many(&[
            json!({"id":"c1","postId":"p1"}),
            json!({"id":"c2","postId":"p2"}),
        ])
        .unwrap();
    assert_eq!(coll(&db, &ir, "posts").delete(&json!({})).unwrap(), 2);
    assert_eq!(coll(&db, &ir, "comments").count(&json!({})).unwrap(), 0);
}

// ── include ──────────────────────────────────────────────────────────────────

#[test]
fn include_adds_related_documents() {
    let (db, ir) = blog();
    seed(&db, &ir);
    let posts = coll(&db, &ir, "posts");
    let got = posts
        .find_with(&json!({}), &opts(&["author", "editor"]))
        .unwrap();
    assert_eq!(got[0]["author"], json!({"id":"u1","name":"Ada"}));
    assert_eq!(got[0]["editor"], json!({"id":"u2","name":"Bob"}));
    assert_eq!(got[0]["authorId"], json!("u1"), "the id stays");
    assert_eq!(got[1]["editor"], Value::Null, "absent reference -> null");
    let json: Value = serde_json::from_str(
        &posts
            .find_json_with(&json!({"id":"p2"}), &opts(&["author"]))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(json[0]["author"]["name"], json!("Ada"));
    let one = posts
        .find_one_with(&json!({"id":"p1"}), &opts(&["author"]))
        .unwrap()
        .unwrap();
    assert_eq!(one["author"]["name"], json!("Ada"));
    let one: Value = serde_json::from_str(
        &posts
            .find_one_json_with(&json!({"id":"p1"}), &opts(&["editor"]))
            .unwrap()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(one["editor"]["name"], json!("Bob"));
    // count ignores include.
    assert_eq!(posts.count_with(&json!({}), &opts(&["author"])).unwrap(), 2);
}

#[test]
fn include_of_a_relation_named_like_its_field_replaces_the_id() {
    let ir2 = SchemaIr::compile(
        r#"{"n":{"idField":"id","fields":[{"name":"id","type":"id"},
            {"name":"parent","type":"ref","optional":true,"ref":{"collection":"n"}}]}}"#,
    )
    .unwrap();
    let db2 = Database::open_in_memory().unwrap();
    let n = coll(&db2, &ir2, "n");
    n.insert(&json!({"id":"a"})).unwrap();
    n.insert(&json!({"id":"b","parent":"a"})).unwrap();
    let b = n
        .find_one_with(&json!({"id":"b"}), &opts(&["parent"]))
        .unwrap()
        .unwrap();
    assert_eq!(b["parent"], json!({"id":"a"}));
}

#[test]
fn include_rejects_unknown_relations() {
    let (db, ir) = blog();
    let e = coll(&db, &ir, "posts")
        .find_with(&json!({}), &opts(&["authorId"]))
        .unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::InvalidArg);
    assert!(e.to_string().contains("author, editor"), "{e}");
    let e = coll(&db, &ir, "users")
        .find_with(&json!({}), &opts(&["x"]))
        .unwrap_err();
    assert!(e.to_string().contains("no references"), "{e}");
}

#[test]
fn include_inside_a_write_transaction_sees_its_writes() {
    let (db, ir) = blog();
    let (users, posts) = (coll(&db, &ir, "users"), coll(&db, &ir, "posts"));
    let got = db
        .write_discard(|tx| {
            users.insert_in_tx(tx, &json!({"id":"u1","name":"Ada"}))?;
            posts.insert_in_tx(tx, &json!({"id":"p1","title":"t","authorId":"u1"}))?;
            posts.find_in_tx(tx, &json!({}), &opts(&["author"]))
        })
        .unwrap();
    assert_eq!(got[0]["author"]["name"], json!("Ada"));
}

// ── existing data ────────────────────────────────────────────────────────────

#[test]
fn verify_references_checks_new_references_once() {
    let plain = r#"{
      "users":{"idField":"id","fields":[{"name":"id","type":"id"}]},
      "posts":{"idField":"id","fields":[{"name":"id","type":"id"},{"name":"authorId","type":"string"}]}}"#;
    let with_ref = r#"{
      "users":{"idField":"id","fields":[{"name":"id","type":"id"}]},
      "posts":{"idField":"id","fields":[{"name":"id","type":"id"},
        {"name":"authorId","type":"ref","ref":{"collection":"users"}}]}}"#;
    let db = Database::open_in_memory().unwrap();
    let old = SchemaIr::compile(plain).unwrap();
    coll(&db, &old, "users")
        .insert(&json!({"id":"u1"}))
        .unwrap();
    coll(&db, &old, "posts")
        .insert(&json!({"id":"p1","authorId":"u1"}))
        .unwrap();
    coll(&db, &old, "posts")
        .insert(&json!({"id":"p2","authorId":"gone"}))
        .unwrap();

    let new = SchemaIr::compile(with_ref).unwrap();
    let e = verify_references(&db, &new).unwrap_err();
    assert_eq!(e.kind(), NookErrorKind::Reference);
    let msg = e.to_string();
    assert!(msg.contains("1 stored document references"), "{msg}");
    assert!(
        msg.contains("posts \"p2\": field \"authorId\" references users \"gone\""),
        "{msg}"
    );

    // Repair, then verify: recorded once, a no-op afterwards.
    coll(&db, &old, "posts")
        .delete(&json!({"id":"p2"}))
        .unwrap();
    let report = verify_references(&db, &new).unwrap();
    assert_eq!(
        report.verified,
        vec![("posts".to_string(), "authorId".to_string())]
    );
    assert_eq!(
        verify_references(&db, &new).unwrap(),
        ReferenceCheckReport::default()
    );
    // Dropping the reference forgets it.
    assert_eq!(verify_references(&db, &old).unwrap().dropped, 1);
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

fn wait_for(sink: &VecSink, n: usize) {
    let start = Instant::now();
    while sink.0.lock().unwrap().len() < n {
        assert!(
            start.elapsed() < Duration::from_secs(5),
            "live emission timed out"
        );
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn live_query_with_include_re_emits_when_an_included_document_changes() {
    let (db, ir) = blog();
    seed(&db, &ir);
    let (db, ir) = (Arc::new(db), Arc::new(ir));
    let engine = LiveEngine::new(db.clone(), ir.clone());
    let sink = Arc::new(VecSink::default());
    let (_sub, initial) =
        engine.register("posts", json!({"id":"p2"}), opts(&["author"]), sink.clone());
    assert!(initial.contains("\"Ada\""), "{initial}");
    let users = Collection::new(&db, &ir, "users").unwrap();
    // A user the result does not include: recomputed, unchanged, not emitted.
    users
        .update(&json!({"id":"u2"}), &json!({"$set":{"name":"Bobby"}}))
        .unwrap();
    users
        .update(&json!({"id":"u1"}), &json!({"$set":{"name":"Ada L."}}))
        .unwrap();
    wait_for(&sink, 1);
    let got = sink.0.lock().unwrap().clone();
    assert_eq!(got.len(), 1, "{got:?}");
    assert!(got[0].contains("Ada L."), "{got:?}");
}
