/**
 * transaction.bench — read-modify-write loop comparison.
 *
 * Measures a loop of 100 read-modify-write operations:
 *   - nookdb: sequential awaits (findOne → delete → insert), each op its
 *             own commit. Kept so the numbers stay comparable with earlier
 *             results.
 *   - nookdb: the same 100 read-modify-writes (findOne → update) inside one
 *             `db.transaction(cb)`: one commit for all of them.
 *   - better-sqlite3: db.transaction(fn)() wrapping the same 100 ops
 */

import { Bench } from 'tinybench';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open, s } from 'nookdb';

export interface SuiteResult {
  case: string;
  seed: number;
  rows: Array<{ name: string; hz: number; meanMs: number; samples: number }>;
}

export async function runTransactionSuite(seed: number): Promise<SuiteResult> {
  const dir = mkdtempSync(join(tmpdir(), 'nook-bench-tx-'));

  const nookSchema = {
    counters: s.collection({ id: s.id(), value: s.number() }),
  };
  const nook = await open(join(dir, 'nook.db'), { schema: nookSchema });
  const sqlite = new Database(join(dir, 'sqlite.db'));
  sqlite.exec('CREATE TABLE counters (id TEXT PRIMARY KEY, value INTEGER)');
  const sqliteInsert = sqlite.prepare('INSERT INTO counters (id, value) VALUES (?, ?)');
  const sqliteSelect = sqlite.prepare('SELECT value FROM counters WHERE id = ?');
  const sqliteUpdate = sqlite.prepare('UPDATE counters SET value = ? WHERE id = ?');

  // Seed exactly 100 counters (seed param is unused for this case — the
  // transaction workload is fixed at N=100 to keep each bench iteration
  // predictable regardless of which seed the runner passes in).
  const N = 100;
  for (let i = 0; i < N; i++) {
    await nook.counters.insert({ id: `c${i}`, value: 0 });
    sqliteInsert.run(`c${i}`, 0);
  }

  const sqliteTx = sqlite.transaction(() => {
    for (let i = 0; i < N; i++) {
      const cur = sqliteSelect.get(`c${i}`) as { value: number };
      sqliteUpdate.run(cur.value + 1, `c${i}`);
    }
  });

  const bench = new Bench({ time: 2000 });
  bench
    // Sequential awaits + delete+insert, each op committing on its own.
    // Kept this way so the numbers stay comparable with results.json.
    .add('nookdb · 100-doc RMW (sequential awaits)', async () => {
      for (let i = 0; i < N; i++) {
        const cur = await nook.counters.findOne({ id: `c${i}` });
        if (cur === null) continue;
        await nook.counters.delete({ id: `c${i}` });
        await nook.counters.insert({ id: `c${i}`, value: cur.value + 1 });
      }
    })
    .add('better-sqlite3 · 100-doc RMW tx', () => {
      sqliteTx();
    })
    .add('nookdb · 100-doc RMW in db.transaction', async () => {
      await nook.transaction(async (tx) => {
        for (let i = 0; i < N; i++) {
          const cur = await tx.counters.findOne({ id: `c${i}` });
          if (cur === null) continue;
          await tx.counters.update({ id: `c${i}` }, { value: cur.value + 1 });
        }
      });
    });

  await bench.run();

  nook.close();
  sqlite.close();
  rmSync(dir, { recursive: true, force: true });

  return {
    case: 'transaction',
    seed,
    rows: bench.tasks.map((t) => ({
      name: t.name,
      hz: t.result?.hz ?? 0,
      meanMs: t.result?.mean ?? 0, // tinybench 2.x already reports mean in ms
      samples: t.result?.samples.length ?? 0,
    })),
  };
}
