//! The command layer, driven directly (no WebView): every Tauri command is a
//! thin wrapper around one of these `Engine` methods.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri_plugin_nookdb::engine::{DbLocation, Emit, Engine, RestoreOpts};
use tauri_plugin_nookdb::wire::{ChangeLogWire, OpenOptions, UndoWire};
use tauri_plugin_nookdb::{Access, Error};

const SCHEMA: &str = r#"{
  "users":{"idField":"id","fields":[{"name":"id","type":"id"},{"name":"name","type":"string"}]},
  "todos":{"idField":"id","fields":[
    {"name":"id","type":"id"},
    {"name":"title","type":"string","searchable":true},
    {"name":"done","type":"boolean"},
    {"name":"ownerId","type":"ref","optional":true,"ref":{"collection":"users"}}]}
}"#;

const OTHER_SCHEMA: &str = r#"{
  "notes":{"idField":"id","fields":[{"name":"id","type":"id"},{"name":"body","type":"string"}]}
}"#;

const MAIN: &str = "main";

fn engine() -> Engine {
    Engine::new(DbLocation::Memory, None)
}

fn connect(e: &Engine) -> u64 {
    e.open(MAIN, SCHEMA, OpenOptions::default())
        .unwrap()
        .connection
}

fn all() -> Access {
    Access::all()
}

fn todo(id: &str, title: &str, done: bool) -> String {
    json!({ "id": id, "title": title, "done": done }).to_string()
}

fn parse(json: &str) -> Value {
    serde_json::from_str(json).unwrap()
}

/// An emit function recording every message.
fn recorder() -> (Emit, Arc<Mutex<Vec<String>>>) {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let sink = seen.clone();
    let emit: Emit = Box::new(move |msg: &str| {
        sink.lock().unwrap().push(msg.to_string());
        true
    });
    (emit, seen)
}

fn wait_until(what: &str, cond: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !cond() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn kind(err: &Error) -> &'static str {
    err.kind()
}

#[test]
fn mutations_reject_non_object_filters_without_changing_documents() {
    let e = engine();
    connect(&e);
    e.insert(&all(), "todos", &todo("t1", "milk", false))
        .unwrap();
    for filter in ["null", "[]", "false", "1", r#""text""#] {
        let update = e.update(&all(), "todos", filter, r#"{"done":true}"#);
        let delete = e.delete_many(&all(), "todos", filter);
        assert_eq!(kind(&update.unwrap_err()), "invalid_arg", "{filter}");
        assert_eq!(kind(&delete.unwrap_err()), "invalid_arg", "{filter}");
    }
    assert_eq!(
        e.count(&all(), "todos", r#"{"done":false}"#, None).unwrap(),
        1
    );
}

#[test]
fn tx_mutations_reject_non_object_filters_without_recording_writes() {
    let e = engine();
    let c = connect(&e);
    let tx = e.begin_tx(MAIN, c, true).unwrap();
    e.tx_insert(MAIN, &all(), tx, "todos", &todo("t1", "milk", false))
        .unwrap();
    for filter in ["null", "[]", "false", "1", r#""text""#] {
        let update = e.tx_update(MAIN, &all(), tx, "todos", filter, r#"{"done":true}"#);
        let delete = e.tx_delete_many(MAIN, &all(), tx, "todos", filter);
        assert_eq!(kind(&update.unwrap_err()), "invalid_arg", "{filter}");
        assert_eq!(kind(&delete.unwrap_err()), "invalid_arg", "{filter}");
    }
    e.commit_tx(MAIN, tx).unwrap();
    assert_eq!(
        e.count(&all(), "todos", r#"{"done":false}"#, None).unwrap(),
        1
    );
}

#[test]
fn collection_operations_round_trip() {
    let e = engine();
    connect(&e);
    e.insert(&all(), "todos", &todo("t1", "milk", false))
        .unwrap();
    assert_eq!(
        e.insert_many(
            &all(),
            "todos",
            &format!(
                "[{},{}]",
                todo("t2", "eggs", true),
                todo("t3", "bread", false)
            ),
        )
        .unwrap(),
        2
    );
    let rows = parse(
        &e.find(
            &all(),
            "todos",
            r#"{"done":false}"#,
            Some(r#"{"sort":[["title","asc"]]}"#),
        )
        .unwrap(),
    );
    assert_eq!(
        rows,
        json!([
            { "id": "t3", "title": "bread", "done": false },
            { "id": "t1", "title": "milk", "done": false },
        ])
    );
    assert_eq!(e.count(&all(), "todos", "{}", None).unwrap(), 3);
    let one = e
        .find_one(&all(), "todos", r#"{"id":"t2"}"#, None)
        .unwrap()
        .unwrap();
    assert_eq!(parse(&one)["title"], "eggs");
    assert_eq!(
        e.update(
            &all(),
            "todos",
            r#"{"id":"t1"}"#,
            r#"{"$set":{"done":true}}"#
        )
        .unwrap(),
        1
    );
    assert_eq!(
        e.upsert(&all(), "todos", &todo("t4", "jam", false))
            .unwrap(),
        "inserted"
    );
    assert_eq!(
        e.upsert(&all(), "todos", &todo("t4", "jam!", false))
            .unwrap(),
        "replaced"
    );
    assert_eq!(
        e.delete_many(&all(), "todos", r#"{"done":true}"#).unwrap(),
        2
    );
    assert_eq!(e.count(&all(), "todos", "{}", None).unwrap(), 2);

    let hits = parse(&e.search(&all(), "todos", "jam", None).unwrap());
    assert_eq!(hits[0]["doc"]["id"], "t4");
    let rows = parse(
        &e.aggregate(
            &all(),
            "todos",
            "{}",
            r#"{"groupBy":["done"],"count":true}"#,
        )
        .unwrap(),
    );
    assert_eq!(rows, json!([{ "done": false, "count": 2 }]));
    let plan = parse(&e.explain(&all(), "todos", r#"{"id":"t3"}"#, None).unwrap());
    assert_eq!(plan["returned"], 1);
    assert_eq!(
        parse(&e.explain_search(&all(), "todos", "jam", None).unwrap())["kind"],
        "search"
    );
    assert!(parse(
        &e.explain_aggregate(&all(), "todos", "{}", r#"{"count":true}"#)
            .unwrap()
    )
    .is_object());
}

#[test]
fn core_errors_keep_their_kind_and_serialize_with_the_prefix() {
    let e = engine();
    connect(&e);
    let err = e
        .insert(&all(), "todos", r#"{"id":"x","title":1,"done":false}"#)
        .unwrap_err();
    assert_eq!(kind(&err), "schema");
    let wire = serde_json::to_value(&err).unwrap();
    assert!(wire.as_str().unwrap().starts_with("[schema] "), "{wire}");

    e.insert(&all(), "todos", &todo("t1", "a", false)).unwrap();
    let err = e
        .insert(&all(), "todos", &todo("t1", "b", false))
        .unwrap_err();
    assert_eq!(kind(&err), "conflict");

    let err = e
        .insert_many(
            &all(),
            "todos",
            &format!("[{},{}]", todo("t9", "a", false), "{}"),
        )
        .unwrap_err();
    assert!(err.to_string().contains("document 1: "), "{err}");

    let err = e
        .insert(
            &all(),
            "todos",
            &json!({"id":"t5","title":"x","done":false,"ownerId":"nope"}).to_string(),
        )
        .unwrap_err();
    assert_eq!(kind(&err), "reference");
}

#[test]
fn nothing_runs_before_a_webview_connects() {
    let e = engine();
    assert_eq!(
        kind(&e.find(&all(), "todos", "{}", None).unwrap_err()),
        "closed"
    );
    assert!(e.database().is_none());
}

#[test]
fn later_connections_share_the_database_but_not_another_schema() {
    let e = engine();
    let c1 = connect(&e);
    e.insert(&all(), "todos", &todo("t1", "a", false)).unwrap();
    let c2 = e
        .open("second", SCHEMA, OpenOptions::default())
        .unwrap()
        .connection;
    assert_ne!(c1, c2);
    assert_eq!(e.count(&all(), "todos", "{}", None).unwrap(), 1);
    assert_eq!(e.connection_count(), 2);

    let err = e
        .open("third", OTHER_SCHEMA, OpenOptions::default())
        .unwrap_err();
    assert_eq!(kind(&err), "schema");
    let err = e
        .open(
            "third",
            SCHEMA,
            OpenOptions {
                change_log: Some(ChangeLogWire::default()),
                undo: None,
            },
        )
        .unwrap_err();
    assert_eq!(kind(&err), "invalid_arg");
}

#[test]
fn a_pinned_schema_refuses_any_other() {
    let pinned = tauri_plugin_nookdb::engine::Engine::new(
        DbLocation::Memory,
        Some(nookdb_core::schema::ir::SchemaIr::compile(SCHEMA).unwrap()),
    );
    let err = pinned
        .open(MAIN, OTHER_SCHEMA, OpenOptions::default())
        .unwrap_err();
    assert_eq!(kind(&err), "schema");
    // Whitespace and key order do not change the schema hash.
    let compact: String = SCHEMA.split_whitespace().collect();
    pinned.open(MAIN, &compact, OpenOptions::default()).unwrap();
}

#[test]
fn a_file_database_is_created_and_persists() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("nested").join("app.db");
    {
        let e = Engine::new(DbLocation::File(path.clone()), None);
        connect(&e);
        e.insert(&all(), "todos", &todo("t1", "persisted", false))
            .unwrap();
        e.shutdown();
        assert_eq!(
            kind(&e.count(&all(), "todos", "{}", None).unwrap_err()),
            "closed"
        );
    }
    let e = Engine::new(DbLocation::File(path), None);
    connect(&e);
    assert_eq!(e.count(&all(), "todos", "{}", None).unwrap(), 1);
}

#[test]
fn transactions_commit_atomically_and_see_their_own_writes() {
    let e = engine();
    let c = connect(&e);
    let tx = e.begin_tx(MAIN, c, true).unwrap();
    e.tx_insert(MAIN, &all(), tx, "todos", &todo("t1", "a", false))
        .unwrap();
    assert_eq!(
        e.tx_insert_many(
            MAIN,
            &all(),
            tx,
            "todos",
            &format!("[{}]", todo("t2", "b", true))
        )
        .unwrap(),
        1
    );
    assert_eq!(
        e.tx_count(MAIN, &all(), tx, "todos", "{}", None).unwrap(),
        2
    );
    assert_eq!(
        e.count(&all(), "todos", "{}", None).unwrap(),
        0,
        "not committed yet"
    );
    assert_eq!(
        e.tx_update(
            MAIN,
            &all(),
            tx,
            "todos",
            r#"{"id":"t1"}"#,
            r#"{"done":true}"#
        )
        .unwrap(),
        1
    );
    let rows = parse(
        &e.tx_find(MAIN, &all(), tx, "todos", r#"{"done":true}"#, None)
            .unwrap(),
    );
    assert_eq!(rows.as_array().unwrap().len(), 2);
    assert!(e
        .tx_find_one(MAIN, &all(), tx, "todos", r#"{"id":"t2"}"#, None)
        .unwrap()
        .is_some());
    assert_eq!(
        e.tx_upsert(MAIN, &all(), tx, "todos", &todo("t2", "b2", true))
            .unwrap(),
        "replaced"
    );
    assert_eq!(
        e.tx_delete_many(MAIN, &all(), tx, "todos", r#"{"id":"t1"}"#)
            .unwrap(),
        1
    );
    assert_eq!(
        parse(&e.tx_search(MAIN, &all(), tx, "todos", "b2", None).unwrap())[0]["doc"]["id"],
        "t2"
    );
    assert_eq!(
        parse(
            &e.tx_aggregate(MAIN, &all(), tx, "todos", "{}", r#"{"count":true}"#)
                .unwrap()
        ),
        json!([{ "count": 1 }])
    );
    // A failing write leaves the transaction as it was.
    assert_eq!(
        kind(
            &e.tx_insert(MAIN, &all(), tx, "todos", &todo("t2", "dup", false))
                .unwrap_err()
        ),
        "conflict"
    );
    e.commit_tx(MAIN, tx).unwrap();
    let rows = parse(&e.find(&all(), "todos", "{}", None).unwrap());
    assert_eq!(rows, json!([{ "id": "t2", "title": "b2", "done": true }]));
    assert_eq!(kind(&e.commit_tx(MAIN, tx).unwrap_err()), "transaction");
}

#[test]
fn rollback_discards_and_transactions_belong_to_their_webview() {
    let e = engine();
    let c = connect(&e);
    let tx = e.begin_tx(MAIN, c, true).unwrap();
    e.tx_insert(MAIN, &all(), tx, "todos", &todo("t1", "a", false))
        .unwrap();
    // Another webview cannot reach this transaction or connection.
    assert_eq!(
        kind(
            &e.tx_insert("intruder", &all(), tx, "todos", &todo("t2", "b", false))
                .unwrap_err()
        ),
        "transaction"
    );
    assert_eq!(
        kind(&e.commit_tx("intruder", tx).unwrap_err()),
        "transaction"
    );
    assert_eq!(
        kind(&e.begin_tx("intruder", c, true).unwrap_err()),
        "closed"
    );
    e.rollback_tx(MAIN, tx).unwrap();
    assert_eq!(kind(&e.rollback_tx(MAIN, tx).unwrap_err()), "transaction");
    assert_eq!(e.count(&all(), "todos", "{}", None).unwrap(), 0);
}

#[test]
fn closing_a_connection_discards_its_transactions() {
    let e = engine();
    let c = connect(&e);
    let tx = e.begin_tx(MAIN, c, true).unwrap();
    e.tx_insert(MAIN, &all(), tx, "todos", &todo("t1", "a", false))
        .unwrap();
    e.close(MAIN, c).unwrap();
    assert_eq!(kind(&e.commit_tx(MAIN, tx).unwrap_err()), "transaction");
    assert_eq!(e.connection_count(), 0);
    // The database stays open for the next connection (a reloaded page).
    let c2 = connect(&e);
    assert_ne!(c, c2);
    assert_eq!(e.count(&all(), "todos", "{}", None).unwrap(), 0);
}

#[test]
fn migrations_record_versions_with_their_writes() {
    let e = engine();
    let c = connect(&e);
    assert_eq!(e.migrate_plan(&[2, 1]).unwrap(), vec![1, 2]);
    let tx = e.begin_tx(MAIN, c, false).unwrap();
    e.tx_insert(MAIN, &all(), tx, "todos", &todo("seed", "seed", false))
        .unwrap();
    e.tx_record_migration(MAIN, tx, 1).unwrap();
    e.commit_tx(MAIN, tx).unwrap();
    let status = e.migrate_status().unwrap();
    assert_eq!((status.current_version, status.applied_count), (1, 1));
    assert_eq!(e.migrate_list_applied().unwrap(), vec![1]);
    assert_eq!(e.migrate_list_pending(&[1, 2]).unwrap(), vec![2]);
    e.migrate_run(&[2]).unwrap();
    assert_eq!(e.migrate_plan(&[1, 2]).unwrap(), Vec::<u32>::new());
    // A failing migration body leaves no ledger record.
    let tx = e.begin_tx(MAIN, c, false).unwrap();
    e.tx_record_migration(MAIN, tx, 3).unwrap();
    e.rollback_tx(MAIN, tx).unwrap();
    assert_eq!(e.migrate_list_pending(&[3]).unwrap(), vec![3]);
    e.verify_references().unwrap();
    assert_eq!(e.count(&all(), "todos", "{}", None).unwrap(), 1);
}

#[test]
fn live_queries_emit_on_commit_and_stop_when_cancelled() {
    let e = engine();
    let c = connect(&e);
    let (emit, seen) = recorder();
    let reg = e
        .live(
            MAIN,
            &all(),
            c,
            "todos",
            r#"{"done":false}"#,
            None,
            None,
            emit,
        )
        .unwrap();
    assert_eq!(parse(&reg.initial_json), json!({ "ok": true, "value": [] }));
    e.insert(&all(), "todos", &todo("t1", "a", false)).unwrap();
    wait_until("the first emission", || !seen.lock().unwrap().is_empty());
    let first = parse(&seen.lock().unwrap()[0]);
    assert_eq!(first["value"][0]["id"], "t1");

    e.live_cancel("intruder", &reg.subscription_id);
    assert_eq!(
        e.subscription_count(),
        1,
        "another webview cannot cancel it"
    );
    e.live_cancel(MAIN, &reg.subscription_id);
    assert_eq!(e.subscription_count(), 0);
    let before = seen.lock().unwrap().len();
    e.insert(&all(), "todos", &todo("t2", "b", false)).unwrap();
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(seen.lock().unwrap().len(), before);
}

#[test]
fn live_query_kinds() {
    let e = engine();
    let c = connect(&e);
    e.insert(&all(), "todos", &todo("t1", "apple pie", false))
        .unwrap();
    let (emit, _) = recorder();
    let count = e
        .live(MAIN, &all(), c, "todos", "{}", None, Some("count"), emit)
        .unwrap();
    assert_eq!(parse(&count.initial_json)["value"], 1);
    let (emit, _) = recorder();
    let one = e
        .live(
            MAIN,
            &all(),
            c,
            "todos",
            r#"{"id":"t1"}"#,
            None,
            Some("one"),
            emit,
        )
        .unwrap();
    assert_eq!(parse(&one.initial_json)["value"]["title"], "apple pie");
    let (emit, _) = recorder();
    let agg = e
        .live(
            MAIN,
            &all(),
            c,
            "todos",
            "{}",
            Some(r#"{"groupBy":["done"],"count":true}"#),
            Some("aggregate"),
            emit,
        )
        .unwrap();
    assert_eq!(
        parse(&agg.initial_json)["value"],
        json!([{ "done": false, "count": 1 }])
    );
    let (emit, seen) = recorder();
    let search = e
        .live(
            MAIN,
            &all(),
            c,
            "todos",
            "{}",
            Some(r#"{"query":"pie"}"#),
            Some("search"),
            emit,
        )
        .unwrap();
    assert_eq!(parse(&search.initial_json)["value"][0]["doc"]["id"], "t1");
    e.insert(&all(), "todos", &todo("t2", "cherry pie", false))
        .unwrap();
    wait_until("the search emission", || !seen.lock().unwrap().is_empty());

    let (emit, _) = recorder();
    let err = e
        .live(MAIN, &all(), c, "todos", "{}", None, Some("bogus"), emit)
        .unwrap_err();
    assert_eq!(kind(&err), "invalid_arg");
}

#[test]
fn a_reloaded_page_releases_its_subscriptions_and_transactions() {
    let e = engine();
    let c = connect(&e);
    let other = e
        .open("other", SCHEMA, OpenOptions::default())
        .unwrap()
        .connection;
    let (emit, _) = recorder();
    e.live(MAIN, &all(), c, "todos", "{}", None, None, emit)
        .unwrap();
    let (emit, _) = recorder();
    e.live("other", &all(), other, "todos", "{}", None, None, emit)
        .unwrap();
    let tx = e.begin_tx(MAIN, c, true).unwrap();
    assert_eq!(e.subscription_count(), 2);

    e.release_owner(MAIN);
    assert_eq!(
        e.subscription_count(),
        1,
        "the other webview keeps its query"
    );
    assert_eq!(e.connection_count(), 1);
    assert_eq!(kind(&e.commit_tx(MAIN, tx).unwrap_err()), "transaction");
    // A live query on a released connection is refused.
    let (emit, _) = recorder();
    assert_eq!(
        kind(
            &e.live(MAIN, &all(), c, "todos", "{}", None, None, emit)
                .unwrap_err()
        ),
        "closed"
    );
}

#[test]
fn an_undeliverable_subscription_stops_receiving() {
    let e = engine();
    let c = connect(&e);
    let calls = Arc::new(Mutex::new(0_u32));
    let counter = calls.clone();
    let emit: Emit = Box::new(move |_| {
        *counter.lock().unwrap() += 1;
        false
    });
    e.live(MAIN, &all(), c, "todos", "{}", None, None, emit)
        .unwrap();
    e.insert(&all(), "todos", &todo("t1", "a", false)).unwrap();
    wait_until("the failed delivery", || *calls.lock().unwrap() == 1);
    e.insert(&all(), "todos", &todo("t2", "b", false)).unwrap();
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(*calls.lock().unwrap(), 1);
}

#[test]
fn the_scope_restricts_collections() {
    let e = engine();
    let c = connect(&e);
    let todos_only = Access::only(["todos"]);
    e.insert(&todos_only, "todos", &todo("t1", "a", false))
        .unwrap();
    let err = e
        .insert(&todos_only, "users", r#"{"id":"u1","name":"Ada"}"#)
        .unwrap_err();
    assert_eq!(kind(&err), "forbidden");
    assert!(serde_json::to_value(&err)
        .unwrap()
        .as_str()
        .unwrap()
        .starts_with("[forbidden] "));
    e.insert(&all(), "users", r#"{"id":"u1","name":"Ada"}"#)
        .unwrap();

    // Including a relation reads its collection too.
    let err = e
        .find(&todos_only, "todos", "{}", Some(r#"{"include":["owner"]}"#))
        .unwrap_err();
    assert_eq!(kind(&err), "forbidden");
    let (emit, _) = recorder();
    assert_eq!(
        kind(
            &e.live(
                MAIN,
                &todos_only,
                c,
                "todos",
                "{}",
                Some(r#"{"include":["owner"]}"#),
                None,
                emit
            )
            .unwrap_err()
        ),
        "forbidden"
    );
    e.find(&all(), "todos", "{}", Some(r#"{"include":["owner"]}"#))
        .unwrap();

    let deny_users = Access::all().deny(["users"]);
    assert_eq!(
        kind(&e.count(&deny_users, "users", "{}", None).unwrap_err()),
        "forbidden"
    );
    assert_eq!(e.list_collection_names(&deny_users).unwrap(), vec!["todos"]);
    assert_eq!(
        e.list_collection_names(&all()).unwrap(),
        vec!["todos", "users"]
    );

    let tx = e.begin_tx(MAIN, c, true).unwrap();
    assert_eq!(
        kind(
            &e.tx_insert(MAIN, &todos_only, tx, "users", r#"{"id":"u2","name":"B"}"#)
                .unwrap_err()
        ),
        "forbidden"
    );
    assert_eq!(
        kind(
            &e.tx_count(MAIN, &todos_only, tx, "users", "{}", None)
                .unwrap_err()
        ),
        "forbidden"
    );

    let dir = tempfile::tempdir().unwrap();
    let err = e
        .backup(&todos_only, &dir.path().join("x.nbkp"))
        .unwrap_err();
    assert_eq!(kind(&err), "forbidden");
}

#[test]
fn backup_and_restore_round_trip() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("snap.nbkp");
    let e = engine();
    connect(&e);
    e.insert(&all(), "todos", &todo("t1", "kept", false))
        .unwrap();
    let stats = e.backup(&all(), &file).unwrap();
    assert!(stats.entry_count >= 1);
    e.delete_many(&all(), "todos", "{}").unwrap();
    e.insert(&all(), "todos", &todo("t2", "replaced", false))
        .unwrap();

    // A non-empty database is only overwritten on request.
    let err = e
        .restore(&all(), &file, RestoreOpts::default())
        .unwrap_err();
    assert_eq!(kind(&err), "conflict", "{err}");
    // The message reads as one sentence (no runs of indentation inside it).
    assert!(!err.to_string().contains("  "), "{err}");
    let restored = e
        .restore(
            &all(),
            &file,
            RestoreOpts {
                allow_overwrite: true,
                skip_schema_check: false,
            },
        )
        .unwrap();
    assert!(restored.entry_count >= 1);
    let rows = parse(&e.find(&all(), "todos", "{}", None).unwrap());
    assert_eq!(
        rows,
        json!([{ "id": "t1", "title": "kept", "done": false }])
    );
}

/// The value of the last envelope `seen` received, if any.
fn last_value(seen: &Arc<Mutex<Vec<String>>>) -> Option<Value> {
    seen.lock().unwrap().last().map(|m| {
        let env = parse(m);
        assert_eq!(env["ok"], true, "live query failed: {m}");
        env["value"].clone()
    })
}

#[test]
fn live_queries_follow_a_restore_and_keep_running_after_it() {
    let dir = tempfile::tempdir().unwrap();
    let snap = dir.path().join("snap.nbkp");
    let e = Engine::new(DbLocation::File(dir.path().join("app.db")), None);
    let c = connect(&e);
    e.insert(&all(), "todos", &todo("t1", "kept", false))
        .unwrap();
    e.backup(&all(), &snap).unwrap();
    // After the backup: a todo the restore drops, and a user only the
    // current database has (the backup holds no users at all).
    e.insert(&all(), "todos", &todo("t2", "dropped", false))
        .unwrap();
    e.insert(
        &all(),
        "users",
        &json!({ "id": "u1", "name": "Ada" }).to_string(),
    )
    .unwrap();

    let (emit, todos) = recorder();
    let list = e
        .live(MAIN, &all(), c, "todos", "{}", None, None, emit)
        .unwrap();
    assert_eq!(
        parse(&list.initial_json)["value"].as_array().unwrap().len(),
        2
    );
    let (emit, count) = recorder();
    e.live(MAIN, &all(), c, "todos", "{}", None, Some("count"), emit)
        .unwrap();
    let (emit, users) = recorder();
    let u = e
        .live(MAIN, &all(), c, "users", "{}", None, None, emit)
        .unwrap();
    assert_eq!(parse(&u.initial_json)["value"].as_array().unwrap().len(), 1);
    let (emit, search) = recorder();
    e.live(
        MAIN,
        &all(),
        c,
        "todos",
        "{}",
        Some(r#"{"query":"dropped"}"#),
        Some("search"),
        emit,
    )
    .unwrap();

    e.restore(
        &all(),
        &snap,
        RestoreOpts {
            allow_overwrite: true,
            skip_schema_check: false,
        },
    )
    .unwrap();

    let kept = json!([{ "id": "t1", "title": "kept", "done": false }]);
    wait_until("the list to show the restored todos", || {
        last_value(&todos).as_ref() == Some(&kept)
    });
    wait_until("the count to follow the restore", || {
        last_value(&count) == Some(json!(1))
    });
    wait_until("a collection the backup lacks to empty", || {
        last_value(&users) == Some(json!([]))
    });
    wait_until("the search index to follow the restore", || {
        last_value(&search) == Some(json!([]))
    });

    // The subscriptions keep running on the restored data.
    e.insert(&all(), "todos", &todo("t3", "after", false))
        .unwrap();
    wait_until("the list to show a write made after the restore", || {
        last_value(&todos).is_some_and(|v| v.as_array().is_some_and(|a| a.len() == 2))
    });
    wait_until("the count to follow a write made after the restore", || {
        last_value(&count) == Some(json!(2))
    });
}

#[test]
fn change_log_undo_and_commit_pings() {
    let e = engine();
    let opts = OpenOptions {
        change_log: Some(ChangeLogWire::default()),
        undo: Some(UndoWire {
            collections: Some(vec!["todos".into()]),
            limit: None,
        }),
    };
    let info = e.open(MAIN, SCHEMA, opts.clone()).unwrap();
    assert!(info.change_log);
    let c = info.connection;
    // Undo starts after the migrations: `connectNook` verifies references
    // once they ran.
    e.insert(&all(), "todos", &todo("t0", "before", false))
        .unwrap();
    assert!(!e.undo_state().unwrap().can_undo);
    e.verify_references().unwrap();

    let (emit, pings) = recorder();
    let state = e.watch_commits(MAIN, c, emit).unwrap();
    assert!(!state.can_undo);
    e.insert(&all(), "todos", &todo("t1", "a", false)).unwrap();
    wait_until("a commit ping", || !pings.lock().unwrap().is_empty());
    assert_eq!(
        parse(&pings.lock().unwrap()[0]),
        json!({ "canUndo": true, "canRedo": false })
    );
    assert!(e.undo_state().unwrap().can_undo);

    let out = parse(&e.undo(&all()).unwrap());
    assert_eq!(out["status"], "applied");
    assert_eq!(out["state"], json!({ "canUndo": false, "canRedo": true }));
    assert_eq!(e.count(&all(), "todos", r#"{"id":"t1"}"#, None).unwrap(), 0);
    let out = parse(&e.redo(&all()).unwrap());
    assert_eq!(out["status"], "applied");
    assert_eq!(e.count(&all(), "todos", r#"{"id":"t1"}"#, None).unwrap(), 1);
    // Undo reaches the undoable collections only.
    assert_eq!(
        kind(&e.undo(&Access::only(["users"])).unwrap_err()),
        "forbidden"
    );
    e.undo(&Access::only(["todos"])).unwrap();
    let cleared = e.clear_undo(&all()).unwrap();
    assert!(!cleared.can_undo && !cleared.can_redo);

    let page = parse(&e.change_log_read(&all(), 0, 10, None).unwrap());
    let entries = page["entries"].as_array().unwrap();
    assert!(entries.len() >= 3, "{page}");
    assert_eq!(entries[0]["collection"], "todos");
    // A restricted scope reads only the collections it allows.
    assert_eq!(
        kind(
            &e.change_log_read(&Access::only(["todos"]), 0, 10, None)
                .unwrap_err()
        ),
        "forbidden"
    );
    e.change_log_read(&Access::only(["todos"]), 0, 10, Some(vec!["todos".into()]))
        .unwrap();

    e.unwatch_commits(MAIN, c);
    let before = pings.lock().unwrap().len();
    e.insert(&all(), "todos", &todo("t9", "z", false)).unwrap();
    std::thread::sleep(Duration::from_millis(50));
    assert_eq!(pings.lock().unwrap().len(), before);

    // A page reload reconnects with the same options.
    e.open(MAIN, SCHEMA, opts).unwrap();
}

#[test]
fn the_change_log_is_off_unless_requested() {
    let e = engine();
    connect(&e);
    assert_eq!(
        kind(&e.change_log_read(&all(), 0, 10, None).unwrap_err()),
        "invalid_arg"
    );
    assert_eq!(kind(&e.undo(&all()).unwrap_err()), "invalid_arg");
}

#[test]
fn undo_collections_must_be_in_the_schema() {
    let e = engine();
    let err = e
        .open(
            MAIN,
            SCHEMA,
            OpenOptions {
                change_log: None,
                undo: Some(UndoWire {
                    collections: Some(vec!["nope".into()]),
                    limit: None,
                }),
            },
        )
        .unwrap_err();
    assert_eq!(kind(&err), "invalid_arg");
}

const CASCADE_SCHEMA: &str = r#"{
  "lists":{"idField":"id","fields":[{"name":"id","type":"id"},{"name":"name","type":"string"}]},
  "items":{"idField":"id","fields":[
    {"name":"id","type":"id"},
    {"name":"listId","type":"ref","ref":{"collection":"lists","onDelete":"cascade"}}]},
  "notes":{"idField":"id","fields":[
    {"name":"id","type":"id"},
    {"name":"itemId","type":"ref","optional":true,"nullable":true,"ref":{"collection":"items","onDelete":"setNull"}}]}
}"#;

#[test]
fn a_restricted_delete_cannot_reach_other_collections_through_references() {
    let e = engine();
    let c = e
        .open(MAIN, CASCADE_SCHEMA, OpenOptions::default())
        .unwrap()
        .connection;
    e.insert(&all(), "lists", r#"{"id":"l1","name":"a"}"#)
        .unwrap();
    e.insert(&all(), "items", r#"{"id":"i1","listId":"l1"}"#)
        .unwrap();
    e.insert(&all(), "notes", r#"{"id":"n1","itemId":"i1"}"#)
        .unwrap();

    // Deleting a list cascades into items, which null notes: a window
    // allowed only `lists` (or `lists` + `items`) must not do that.
    for scope in [Access::only(["lists"]), Access::only(["lists", "items"])] {
        assert_eq!(
            kind(&e.delete_many(&scope, "lists", "{}").unwrap_err()),
            "forbidden"
        );
        let tx = e.begin_tx(MAIN, c, true).unwrap();
        assert_eq!(
            kind(
                &e.tx_delete_many(MAIN, &scope, tx, "lists", "{}")
                    .unwrap_err()
            ),
            "forbidden"
        );
        e.rollback_tx(MAIN, tx).unwrap();
    }
    assert_eq!(
        kind(
            &e.delete_many(&Access::all().deny(["notes"]), "lists", "{}")
                .unwrap_err()
        ),
        "forbidden"
    );
    assert_eq!(e.count(&all(), "items", "{}", None).unwrap(), 1);
    assert_eq!(
        parse(&e.find(&all(), "notes", "{}", None).unwrap()),
        json!([{ "id": "n1", "itemId": "i1" }])
    );

    // Every collection the delete reaches is allowed: it runs.
    let reach = Access::only(["lists", "items", "notes"]);
    assert_eq!(e.delete_many(&reach, "lists", "{}").unwrap(), 1);
    assert_eq!(e.count(&all(), "items", "{}", None).unwrap(), 0);
    // A collection nothing references is deletable on its own.
    assert_eq!(
        e.delete_many(&Access::only(["notes"]), "notes", "{}")
            .unwrap(),
        1
    );
}

#[test]
fn a_webview_cannot_hold_unbounded_transactions_or_subscriptions() {
    use tauri_plugin_nookdb::engine::{
        MAX_CONNECTIONS_PER_WEBVIEW, MAX_SUBSCRIPTIONS_PER_WEBVIEW, MAX_TRANSACTIONS_PER_WEBVIEW,
    };
    let e = engine();
    let c = connect(&e);
    for _ in 0..MAX_TRANSACTIONS_PER_WEBVIEW {
        e.begin_tx(MAIN, c, true).unwrap();
    }
    assert_eq!(kind(&e.begin_tx(MAIN, c, true).unwrap_err()), "invalid_arg");
    // The quota is per webview.
    let other = e.open("other", SCHEMA, OpenOptions::default()).unwrap();
    let tx = e.begin_tx("other", other.connection, true).unwrap();
    e.rollback_tx("other", tx).unwrap();

    for _ in 0..MAX_SUBSCRIPTIONS_PER_WEBVIEW {
        let (emit, _) = recorder();
        e.live(MAIN, &all(), c, "todos", "{}", None, Some("count"), emit)
            .unwrap();
    }
    let (emit, _) = recorder();
    assert_eq!(
        kind(
            &e.live(MAIN, &all(), c, "todos", "{}", None, Some("count"), emit)
                .unwrap_err()
        ),
        "invalid_arg"
    );

    // Connections: `connect` above holds one already.
    for _ in 1..MAX_CONNECTIONS_PER_WEBVIEW {
        connect(&e);
    }
    assert_eq!(
        kind(&e.open(MAIN, SCHEMA, OpenOptions::default()).unwrap_err()),
        "invalid_arg"
    );
    // A reload releases them all.
    e.release_owner(MAIN);
    let c = connect(&e);
    e.begin_tx(MAIN, c, true).unwrap();
}

#[test]
fn a_change_log_page_is_capped() {
    use tauri_plugin_nookdb::engine::MAX_CHANGE_LOG_PAGE;
    let e = engine();
    e.open(
        MAIN,
        SCHEMA,
        OpenOptions {
            change_log: Some(ChangeLogWire::default()),
            undo: None,
        },
    )
    .unwrap();
    let docs: Vec<Value> = (0..=MAX_CHANGE_LOG_PAGE)
        .map(|i| json!({ "id": format!("t{i}"), "title": "x", "done": false }))
        .collect();
    e.insert_many(&all(), "todos", &Value::Array(docs).to_string())
        .unwrap();
    let page = parse(&e.change_log_read(&all(), 0, usize::MAX, None).unwrap());
    assert_eq!(
        page["entries"].as_array().unwrap().len(),
        MAX_CHANGE_LOG_PAGE
    );
}

#[test]
fn a_backup_never_overwrites_the_database_file() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("app.db");
    let e = Engine::new(DbLocation::File(file.clone()), None);
    e.open(MAIN, SCHEMA, OpenOptions::default()).unwrap();
    e.insert(&all(), "todos", &todo("t1", "kept", false))
        .unwrap();
    assert_eq!(kind(&e.backup(&all(), &file).unwrap_err()), "invalid_arg");
    assert_eq!(e.count(&all(), "todos", "{}", None).unwrap(), 1);
}

#[test]
fn suspend_discards_only_the_owners_pending_transactions() {
    let e = engine();
    let c = connect(&e);
    let second = connect(&e);
    let other = e
        .open("other", SCHEMA, OpenOptions::default())
        .unwrap()
        .connection;
    let first_tx = e.begin_tx(MAIN, c, true).unwrap();
    let second_tx = e.begin_tx(MAIN, second, true).unwrap();
    let other_tx = e.begin_tx("other", other, true).unwrap();
    e.suspend_owner(MAIN);
    e.suspend_owner(MAIN);
    for tx in [first_tx, second_tx] {
        assert_eq!(kind(&e.commit_tx(MAIN, tx).unwrap_err()), "transaction");
    }
    e.commit_tx("other", other_tx).unwrap();
    assert_eq!(e.connection_count(), 3);
}

#[test]
fn suspend_keeps_live_queries_and_commit_watchers_on_the_same_connection() {
    let e = engine();
    let c = connect(&e);
    let (emit, seen) = recorder();
    e.live(MAIN, &all(), c, "todos", "{}", None, None, emit)
        .unwrap();
    let (emit, pings) = recorder();
    e.watch_commits(MAIN, c, emit).unwrap();
    let pending = e.begin_tx(MAIN, c, true).unwrap();
    e.tx_insert(MAIN, &all(), pending, "todos", &todo("pending", "a", false))
        .unwrap();
    e.suspend_owner(MAIN);
    assert_eq!(
        kind(&e.commit_tx(MAIN, pending).unwrap_err()),
        "transaction"
    );
    let fresh = e.begin_tx(MAIN, c, true).unwrap();
    e.tx_insert(MAIN, &all(), fresh, "todos", &todo("fresh", "b", false))
        .unwrap();
    e.commit_tx(MAIN, fresh).unwrap();
    wait_until("resumed live query", || {
        last_value(&seen).is_some_and(|v| v[0]["id"] == "fresh")
    });
    wait_until("resumed watcher", || !pings.lock().unwrap().is_empty());
    e.release_owner(MAIN);
    assert_eq!(e.connection_count(), 0);
    assert_eq!(e.subscription_count(), 0);
}

fn prepare_restart(e: &Engine) -> u64 {
    let c = connect(e);
    let saved = e.begin_tx(MAIN, c, true).unwrap();
    e.tx_insert(MAIN, &all(), saved, "todos", &todo("saved", "a", false))
        .unwrap();
    e.commit_tx(MAIN, saved).unwrap();
    let pending = e.begin_tx(MAIN, c, true).unwrap();
    e.tx_insert(MAIN, &all(), pending, "todos", &todo("pending", "b", false))
        .unwrap();
    pending
}

#[test]
fn suspend_and_restart_keep_only_committed_writes() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("app.db");
    {
        let e = Engine::new(DbLocation::File(path.clone()), None);
        let pending = prepare_restart(&e);
        e.suspend_owner(MAIN);
        assert_eq!(
            kind(&e.commit_tx(MAIN, pending).unwrap_err()),
            "transaction"
        );
        e.shutdown();
    }
    assert_only_saved_survived(path);
}

fn assert_only_saved_survived(path: std::path::PathBuf) {
    let e = Engine::new(DbLocation::File(path), None);
    connect(&e);
    assert_eq!(e.count(&all(), "todos", "{}", None).unwrap(), 1);
    assert_eq!(
        e.count(&all(), "todos", r#"{"id":"saved"}"#, None).unwrap(),
        1
    );
}

#[test]
fn process_kill_keeps_only_committed_writes() {
    const CHILD_DIR: &str = "NOOKDB_TAURI_KILL_TEST_DIR";
    if let Some(dir) = std::env::var_os(CHILD_DIR) {
        let dir = std::path::PathBuf::from(dir);
        let e = Engine::new(DbLocation::File(dir.join("app.db")), None);
        prepare_restart(&e);
        std::fs::write(dir.join("ready"), []).unwrap();
        // Bound the child's lifetime even if the parent test process dies.
        std::thread::sleep(Duration::from_secs(60));
        panic!("parent did not kill the writer");
    }

    let dir = tempfile::tempdir().unwrap();
    let ready = dir.path().join("ready");
    let mut child = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "process_kill_keeps_only_committed_writes",
            "--nocapture",
        ])
        .env(CHILD_DIR, dir.path())
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(20);
    while !ready.exists() && Instant::now() < deadline {
        if let Ok(Some(status)) = child.try_wait() {
            panic!("writer exited before kill: {status}");
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    let prepared = ready.exists();
    let killed = child.kill();
    let status = child.wait().unwrap();
    killed.unwrap();
    assert!(prepared, "writer never signaled readiness");
    assert!(!status.success());
    assert_only_saved_survived(dir.path().join("app.db"));
}
