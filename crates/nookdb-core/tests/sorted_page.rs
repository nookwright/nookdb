//! Bounded sorting must recover rows from the original storage snapshot.
use nookdb_core::{collection::Collection, query::QueryOptions, schema::ir::SchemaIr, Database};
use serde_json::json;

#[test]
fn limited_sort_uses_the_storage_key_and_keeps_original_json_in_a_write_transaction() {
    let db = Database::open_in_memory().unwrap();
    let schema = SchemaIr::compile(
        r#"{"rows":{"idField":"id","fields":[
        {"name":"id","type":"id"},{"name":"score","type":"number"}
    ],"indexes":[]}}"#,
    )
    .unwrap();
    let rows = Collection::new(&db, &schema, "rows").unwrap();
    let opts =
        QueryOptions::parse(Some(r#"{"sort":[["score","desc"]],"limit":1,"offset":1}"#)).unwrap();
    let filter = json!({"score":{"$gte":2}});
    // A raw write may use a key independent of the ID in the JSON.
    let expected = r#"{ "score": 2, "id": "x" }"#;
    db.write(|tx| {
        tx.put("rows", b"a", br#"{"id":"a","score":3}"#)?;
        tx.put("rows", b"b", expected.as_bytes())?;
        tx.put("rows", b"x", br#"{"id":"x","score":1}"#)?;
        assert_eq!(
            rows.find_json_in_tx(tx, &filter, &opts)?,
            format!("[{expected}]")
        );
        Ok(())
    })
    .unwrap();
    assert_eq!(
        rows.find_json_with(&filter, &opts).unwrap(),
        format!("[{expected}]")
    );
}
