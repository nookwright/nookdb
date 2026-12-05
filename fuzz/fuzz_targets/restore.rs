#![no_main]

use std::sync::OnceLock;

use libfuzzer_sys::fuzz_target;
use nookdb_core::fuzzing::RestoreHarness;

static HARNESS: OnceLock<RestoreHarness> = OnceLock::new();

fuzz_target!(|data: &[u8]| HARNESS.get_or_init(RestoreHarness::new).run(data));
