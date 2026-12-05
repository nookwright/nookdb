#![no_main]

use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| nookdb_core::fuzzing::schema_compile(data));
