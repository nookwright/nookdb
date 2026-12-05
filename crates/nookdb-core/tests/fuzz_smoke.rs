//! Runs the fuzz harnesses (`nookdb_core::fuzzing`) on stable Rust, so the
//! normal test suite exercises them without libFuzzer.
//!
//! Each target is fed:
//! - every file in `fuzz/corpus/<target>/` and `fuzz/regressions/<target>/`,
//! - byte-level mutations of those files, and
//! - pseudo-random inputs from a fixed seed (reproducible run to run).
//!
//! Set `NOOK_FUZZ_SMOKE_ITERS` to scale the random input count (default 1).

use std::fs;
use std::path::{Path, PathBuf};

use nookdb_core::fuzzing;

/// `SplitMix64`: small, seedable, good enough to drive the harnesses.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn below(&mut self, n: usize) -> usize {
        usize::try_from(self.next() % u64::try_from(n).unwrap()).unwrap()
    }

    fn bytes(&mut self, max_len: usize) -> Vec<u8> {
        let len = self.below(max_len + 1);
        (0..len).map(|_| self.next().to_le_bytes()[0]).collect()
    }

    /// Flips, overwrites, inserts or truncates a few bytes of `input`.
    fn mutate(&mut self, input: &[u8]) -> Vec<u8> {
        let mut out = input.to_vec();
        for _ in 0..=self.below(4) {
            match self.below(4) {
                0 if !out.is_empty() => {
                    let i = self.below(out.len());
                    out[i] ^= 1 << self.below(8);
                }
                1 if !out.is_empty() => {
                    let i = self.below(out.len());
                    out[i] = self.next().to_le_bytes()[0];
                }
                2 => {
                    let i = self.below(out.len() + 1);
                    out.insert(i, self.next().to_le_bytes()[0]);
                }
                _ if !out.is_empty() => {
                    let len = self.below(out.len());
                    out.truncate(len);
                }
                _ => {}
            }
        }
        out
    }
}

fn fuzz_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fuzz")
}

/// Every corpus and regression file for `target`. Missing directories (as
/// in the published crate) yield nothing.
fn stored_inputs(target: &str) -> Vec<(PathBuf, Vec<u8>)> {
    let mut out = Vec::new();
    for kind in ["corpus", "regressions"] {
        let Ok(entries) = fs::read_dir(fuzz_dir().join(kind).join(target)) else {
            continue;
        };
        let mut paths: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
        paths.sort();
        for p in paths.into_iter().filter(|p| p.is_file()) {
            let bytes = fs::read(&p).unwrap();
            out.push((p, bytes));
        }
    }
    out
}

fn scale() -> usize {
    std::env::var("NOOK_FUZZ_SMOKE_ITERS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(1)
}

/// Drives `run` with the stored inputs, `mutations` mutations of them and
/// `random` random inputs of up to `max_len` bytes.
fn drive(
    target: &str,
    seed: u64,
    random: usize,
    mutations: usize,
    max_len: usize,
    run: impl Fn(&[u8]),
) {
    let stored = stored_inputs(target);
    for (path, bytes) in &stored {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run(bytes)));
        assert!(
            result.is_ok(),
            "{target}: stored input {} panicked",
            path.display()
        );
    }
    let mut rng = Rng(seed);
    if !stored.is_empty() {
        for _ in 0..mutations * scale() {
            let (_, base) = &stored[rng.below(stored.len())];
            let input = rng.mutate(base);
            run(&input);
        }
    }
    for _ in 0..random * scale() {
        let input = rng.bytes(max_len);
        run(&input);
    }
}

#[test]
fn fuzz_smoke_codec() {
    drive("codec", 1, 20_000, 2_000, 96, fuzzing::codec);
}

#[test]
fn fuzz_smoke_filter() {
    let h = fuzzing::FilterHarness::new();
    drive("filter", 2, 600, 300, 2048, |d| h.run(d));
}

#[test]
fn fuzz_smoke_restore() {
    let h = fuzzing::RestoreHarness::new();
    drive("restore", 3, 3_000, 300, 256, |d| h.run(d));
}

#[test]
fn fuzz_smoke_schema_compile() {
    drive(
        "schema_compile",
        4,
        4_000,
        1_000,
        512,
        fuzzing::schema_compile,
    );
}

#[test]
fn fuzz_smoke_validate() {
    drive("validate", 5, 6_000, 1_000, 512, fuzzing::validate);
}

/// Rewrites the `.nbkp` seed files in `fuzz/corpus/restore/` with the real
/// backup writer. Run after a backup format change:
/// `cargo test -p nookdb-core --test fuzz_smoke -- --ignored`.
#[test]
#[ignore = "regenerates committed seed files"]
fn write_restore_seeds() {
    use nookdb_core::{write_backup, Database};

    let out = fuzz_dir().join("corpus").join("restore");
    fs::create_dir_all(&out).unwrap();
    let dir = tempfile::tempdir().unwrap();

    let empty = Database::open(dir.path().join("empty.db")).unwrap();
    let mut buf = Vec::new();
    write_backup(&empty, &mut buf, None).unwrap();
    fs::write(out.join("empty.nbkp"), &buf).unwrap();

    let db = Database::open(dir.path().join("docs.db")).unwrap();
    db.write(|tx| {
        tx.put("users", b"1", br#"{"id":"1","name":"Al","role":"admin"}"#)?;
        tx.put("users", b"2", br#"{"id":"2","name":"Bo","role":"user"}"#)?;
        tx.put("posts", b"p1", br#"{"id":"p1","title":"hi"}"#)?;
        Ok(())
    })
    .unwrap();
    buf.clear();
    write_backup(&db, &mut buf, None).unwrap();
    fs::write(out.join("three-entries.nbkp"), &buf).unwrap();
    buf.clear();
    write_backup(&db, &mut buf, Some([0x11; 32])).unwrap();
    fs::write(out.join("with-schema-hash.nbkp"), &buf).unwrap();
}
