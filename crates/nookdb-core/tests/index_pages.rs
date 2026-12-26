use nookdb_core::collection::Collection;
use nookdb_core::index::engine::put_doc_entry;
use nookdb_core::index::sync_indexes;
use nookdb_core::query::QueryOptions;
use nookdb_core::schema::ir::SchemaIr;
use nookdb_core::Database;
use serde_json::{json, Value};

fn ids(rows: &[Value]) -> Vec<&str> {
    rows.iter().map(|r| r["id"].as_str().unwrap()).collect()
}

fn fixture() -> (Database, SchemaIr) {
    let db = Database::open_in_memory().unwrap();
    let schema = SchemaIr::compile(
        r#"{"rows":{"idField":"id","fields":[
          {"name":"id","type":"id"},{"name":"v","type":"number"}
        ],"indexes":[{"field":"v"}]}}"#,
    )
    .unwrap();
    sync_indexes(&db, &schema).unwrap();
    (db, schema)
}

#[test]
fn sorted_pages_skip_index_entries_before_fetching_documents() {
    let (db, schema) = fixture();
    let rows = Collection::new(&db, &schema, "rows").unwrap();
    for (id, v) in [
        ("a", 1),
        ("b", 3),
        ("c", 3),
        ("d", 1),
        ("e", 2),
        ("f", 2),
        ("g", 2),
    ] {
        rows.insert(&json!({"id":id,"v":v})).unwrap();
    }
    let page = |dir: &str| {
        QueryOptions::parse(Some(&format!(
            r#"{{"sort":[["v","{dir}"]],"offset":3,"limit":3}}"#
        )))
        .unwrap()
    };
    let all = json!({});
    for (dir, want) in [("asc", ["f", "g", "b"]), ("desc", ["f", "g", "a"])] {
        let opts = page(dir);
        assert_eq!(ids(&rows.find_with(&all, &opts).unwrap()), want);
        let plan = rows.explain_with(&all, &opts).unwrap();
        assert!(plan.sorted_by_index);
        assert_eq!(plan.examined, 3);
    }
    let subset = json!({"v":{"$in":[1,3]}});
    assert_eq!(ids(&rows.find_with(&subset, &page("desc")).unwrap()), ["d"]);
    assert_eq!(
        rows.explain_with(&subset, &page("desc")).unwrap().examined,
        1
    );

    let mut overlay = db.begin_overlay().unwrap();
    overlay
        .apply(|tx| {
            rows.delete_in_tx(tx, &json!({"id":"b"}))?;
            rows.delete_in_tx(tx, &json!({"id":"c"}))?;
            rows.insert_in_tx(tx, &json!({"id":"h","v":4}))?;
            rows.insert_in_tx(tx, &json!({"id":"i","v":0}))?;
            assert_eq!(
                ids(&rows.find_in_tx(tx, &all, &page("desc"))?),
                ["g", "a", "d"]
            );
            Ok(())
        })
        .unwrap();
}

#[test]
fn descending_scan_keeps_nulls_last_and_does_not_drop_the_final_singleton() {
    let (db, schema) = fixture();
    let rows = Collection::new(&db, &schema, "rows").unwrap();
    let index = &schema.collection("rows").unwrap().indexes[0];
    let opts = QueryOptions::parse(Some(r#"{"sort":[["v","desc"]],"limit":8}"#)).unwrap();
    let all = json!({});
    db.write(|tx| {
        for (id, v) in [("a", 1), ("b", 2), ("c", 3), ("d", 3), ("e", 4), ("f", 5)] {
            rows.insert_in_tx(tx, &json!({"id":id,"v":v}))?;
        }
        // Typed writes require this field. Older raw documents can still
        // lack it when the index is backfilled.
        for doc in [json!({"id":"h","v":null}), json!({"id":"g"})] {
            let id = doc["id"].as_str().unwrap().as_bytes();
            tx.put("rows", id, doc.to_string().as_bytes())?;
            put_doc_entry(tx, "rows", index, &doc, id)?;
        }
        let want = ["f", "e", "c", "d", "b", "a", "g", "h"];
        assert_eq!(ids(&rows.find_in_tx(tx, &all, &opts)?), want);
        Ok(())
    })
    .unwrap();
    assert_eq!(
        ids(&rows.find_with(&all, &opts).unwrap()),
        ["f", "e", "c", "d", "b", "a", "g", "h"]
    );
}
