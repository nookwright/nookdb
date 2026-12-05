//! Regression tests for bugs found by fuzzing (`fuzz/`).

use std::io::Read;

use nookdb_core::schema::ir::SchemaIr;
use nookdb_core::schema::validate::validate_document;
use nookdb_core::{read_backup, write_backup, Database, NookErrorKind, RestoreOptions};
use serde_json::json;

/// A reader that records the largest buffer it is asked to fill.
struct MaxBufReader<'a> {
    inner: &'a [u8],
    max_buf: usize,
}

impl Read for MaxBufReader<'_> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        self.max_buf = self.max_buf.max(buf.len());
        self.inner.read(buf)
    }
}

#[test]
fn restore_does_not_allocate_for_a_declared_frame_length_it_never_receives() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(dir.path().join("db")).unwrap();
    let mut file = Vec::new();
    write_backup(&db, &mut file, None).unwrap();
    // Keep the header (everything before the 4-byte sentinel and the
    // 4-byte CRC footer), then declare a 200 MiB key followed by 3 bytes.
    file.truncate(file.len() - 8);
    file.extend_from_slice(&(200u32 * 1024 * 1024).to_be_bytes());
    file.extend_from_slice(b"abc");

    let mut reader = MaxBufReader {
        inner: &file,
        max_buf: 0,
    };
    let err = read_backup(&db, &mut reader, RestoreOptions::default()).unwrap_err();
    assert_eq!(err.kind(), NookErrorKind::Corruption);
    assert!(
        reader.max_buf <= 1024 * 1024,
        "restore asked for a {} byte read buffer",
        reader.max_buf
    );
}

/// `\d`, `\w` and `\s` need the `regex` crate's `unicode-perl` feature.
/// Test builds can get that feature from a dev-dependency, so this test
/// alone does not prove the library enables it; the `validate` fuzz target
/// (built without dev-dependencies) fails at start-up if it is missing.
#[test]
fn schema_regex_accepts_perl_character_classes() {
    let ir = SchemaIr::compile(
        r#"{"c":{"idField":"id","fields":[
          {"name":"id","type":"id"},
          {"name":"code","type":"string","regex":"^\\d{3}-\\w+\\s?$"}]}}"#,
    )
    .unwrap();
    let c = ir.collection("c").unwrap();
    validate_document(c, &json!({"id":"1","code":"123-abc"})).unwrap();
    validate_document(c, &json!({"id":"1","code":"123-abc "})).unwrap();
    let err = validate_document(c, &json!({"id":"1","code":"12-abc"})).unwrap_err();
    assert_eq!(err.kind(), NookErrorKind::Schema);
}

/// A stored number must read back as the same `f64`. `serde_json`'s default
/// float parser can be off by one unit in the last place.
#[test]
fn stored_floats_read_back_bit_for_bit() {
    use nookdb_core::collection::Collection;

    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(dir.path().join("db")).unwrap();
    let ir = SchemaIr::compile(
        r#"{"c":{"idField":"id","fields":[
          {"name":"id","type":"id"},{"name":"x","type":"number"}]}}"#,
    )
    .unwrap();
    let c = Collection::new(&db, &ir, "c").unwrap();
    let x: f64 = 8.371_478_767_557_236e-144;
    c.insert(&json!({"id":"1","x":x})).unwrap();
    let back = c.find(&json!({"id":"1"})).unwrap();
    assert_eq!(back[0]["x"].as_f64().unwrap().to_bits(), x.to_bits());
}
