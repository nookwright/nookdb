# @nookdb/benchmarks

Head-to-head benchmarks comparing nookdb to [better-sqlite3](https://github.com/WiseLibs/better-sqlite3) on the same workload.

## Run

```bash
pnpm install
pnpm --filter @nookdb/benchmarks run
```

The runner writes `results.json` and prints a Markdown-friendly summary.

## Cases

| Case | What it measures |
| --- | --- |
| `insert` | Single-row, 100-row txn batch (sqlite only — nookdb TS surface has no batch tx yet), 100-row no-txn |
| `find` | Primary id, secondary index equality, full scan |
| `count` | Count under a filter |
| `transaction` | Read-modify-write loop of 100 docs |
| `live` | Initial snapshot + 1000 mutations (nookdb only) |

Each case runs across seed sizes of 1k / 10k / 100k rows.

## Methodology

- A fresh on-disk database is created per case. No shared state across cases.
- `tinybench` orchestrates each `Bench`; we report `hz` (operations/second) and `meanMs` (milliseconds per operation; tinybench 2.x already reports `mean` in ms).
- Numbers are advisory: they come from whichever machine ran the suite (recorded in `results.json`). No CI job runs the benchmarks yet. The docs landing page reads the 1k-seed rows from the committed `results.json`.
- Build the native binding in release mode (`pnpm --filter @nookdb/binding build`) before running, so the numbers reflect what ships on npm.

## Seed sizes

Default `pnpm --filter @nookdb/benchmarks run` uses a single 1,000-row seed (the dev-machine quick run, ~2 minutes). Larger seeds via env var:

```bash
NOOK_BENCH_SEEDS=1000,10000,100000 pnpm --filter @nookdb/benchmarks run
```

The seeding loop inserts records one at a time. On a dev machine, seeding 100k records takes 10+ minutes per case; that's why the local default is 1k.
