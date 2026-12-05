#![no_main]

use std::sync::OnceLock;

use libfuzzer_sys::fuzz_target;
use nookdb_core::fuzzing::FilterHarness;

static HARNESS: OnceLock<FilterHarness> = OnceLock::new();

fuzz_target!(|data: &[u8]| HARNESS.get_or_init(FilterHarness::new).run(data));
