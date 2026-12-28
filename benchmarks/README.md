# @nookdb/benchmarks

Head-to-head benchmarks comparing nookdb to [better-sqlite3](https://github.com/WiseLibs/better-sqlite3) on the same workload.

## Run

```bash
pnpm install
pnpm --filter @nookdb/benchmarks run run
```

The runner writes `results.json` and prints a Markdown-friendly summary.

## Cases

| Case          | What it measures                                                                                                                  |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `insert`      | Single-row insert (one commit each); 100-row batch (`insertMany` / one sqlite transaction)                                        |
| `find`        | Primary id, secondary index equality, first row, full scan                                                                        |
| `count`       | Count under a filter                                                                                                              |
| `transaction` | Read-modify-write loop of 100 docs: one commit per op, and inside one `db.transaction`                                            |
| `live`        | One insert, then wait for the live query's emission (nookdb only)                                                                 |
| `aggregate`   | `GROUP BY` count on an indexed field, count + sum + avg per customer (every row), filtered sum per year                           |
| `search`      | Full-text search, top 20 by BM25: one term, a prefix, a phrase, two terms (vs an FTS5 table with `unicode61 remove_diacritics 2`) |

Each case runs across seed sizes of 1k / 10k / 100k rows.

## Methodology

- A fresh on-disk database is created per case. No shared state across cases.
- Tinybench 6 runs at least 10 iterations without a warmup so writes start from the seeded database. Each row reports the sample count, mean latency in milliseconds (`meanMs`) and operations per second (`hz`, calculated as `1000 / meanMs`).
- Numbers are advisory: they come from whichever machine ran the suite (recorded in `results.json`). No CI job runs the benchmarks yet. The docs landing page reads the 1k-seed rows from the committed `results.json`.
- Build the native binding in release mode (`pnpm --filter @nookdb/binding build`) before running, so the numbers reflect what ships on npm.

## Running some cases

`NOOK_BENCH_CASES` runs only the listed cases. A partial run prints its numbers and leaves `results.json` unchanged:

```bash
NOOK_BENCH_CASES=aggregate NOOK_BENCH_SEEDS=10000 pnpm --filter @nookdb/benchmarks run run
```

## Seed sizes

Default `pnpm --filter @nookdb/benchmarks run run` uses a single 1,000-row seed (the dev-machine quick run, ~2 minutes). Larger seeds via env var:

```bash
NOOK_BENCH_SEEDS=1000,10000,100000 pnpm --filter @nookdb/benchmarks run run
```

The seeding loop inserts records one at a time. On a dev machine, seeding 100k records takes 10+ minutes per case; that's why the local default is 1k.
