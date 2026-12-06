import { writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInsertSuite } from './cases/insert.bench.js';
import { runFindSuite } from './cases/find.bench.js';
import { runCountSuite } from './cases/count.bench.js';
import { runTransactionSuite } from './cases/transaction.bench.js';
import { runLiveSuite } from './cases/live.bench.js';
import { runAggregateSuite } from './cases/aggregate.bench.js';
import { runSearchSuite } from './cases/search.bench.js';
import { runEncryptionSuite } from './cases/encryption.bench.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const RESULTS = join(HERE, '..', 'results.json');

interface SuiteResult {
  case: string;
  seed: number;
  rows: Array<{ name: string; hz: number; meanMs: number; samples: number }>;
}

// Seed sizes. The default `[1_000]` is the dev-machine quick run (<2 min).
// Larger runs set NOOK_BENCH_SEEDS (results.json uses 1000,10000) for the
// canonical numbers. Local users wanting larger seeds can do the same:
//   NOOK_BENCH_SEEDS=1000,10000 pnpm --filter @nookdb/benchmarks run run
function parseSeeds(): readonly number[] {
  const raw = process.env.NOOK_BENCH_SEEDS;
  if (!raw) return [1_000] as const;
  return raw
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
}

const SUITES: Record<string, (seed: number) => Promise<SuiteResult>> = {
  insert: runInsertSuite,
  find: runFindSuite,
  count: runCountSuite,
  transaction: runTransactionSuite,
  live: runLiveSuite,
  aggregate: runAggregateSuite,
  search: runSearchSuite,
  encryption: runEncryptionSuite,
};

// NOOK_BENCH_CASES=aggregate,count runs only those cases. A partial run
// prints its numbers but leaves results.json alone, so it never replaces
// the full canonical run with a subset.
function parseCases(): string[] | undefined {
  const raw = process.env.NOOK_BENCH_CASES;
  if (!raw) return undefined;
  const cases = raw
    .split(',')
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
  for (const c of cases) {
    if (!(c in SUITES))
      throw new Error(`unknown benchmark case '${c}' (cases: ${Object.keys(SUITES).join(', ')})`);
  }
  return cases;
}

async function main() {
  const seeds = parseSeeds();
  const only = parseCases();
  const results: SuiteResult[] = [];
  for (const seed of seeds) {
    for (const [name, run] of Object.entries(SUITES)) {
      if (only === undefined || only.includes(name)) results.push(await run(seed));
    }
  }

  const payload = {
    machine: { platform: process.platform, arch: process.arch, node: process.version },
    timestamp: new Date().toISOString(),
    results,
  };

  if (only === undefined) {
    writeFileSync(RESULTS, JSON.stringify(payload, null, 2));
    console.log(`\nWrote ${RESULTS}`);
  } else {
    console.log(`\nPartial run (${only.join(', ')}): ${RESULTS} left unchanged.`);
  }

  for (const s of results) {
    console.log(`\n## ${s.case} (seed=${s.seed})`);
    for (const r of s.rows) {
      console.log(
        `  ${r.name.padEnd(28)} ${r.hz.toFixed(1).padStart(10)} hz   ${r.meanMs.toFixed(3).padStart(8)} ms/op   n=${r.samples}`,
      );
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
