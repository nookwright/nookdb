/**
 * insert.bench — nookdb vs better-sqlite3 insert throughput.
 *
 * Measures:
 *   - nookdb single-row insert (one commit per insert)
 *   - better-sqlite3 single-row insert (no explicit transaction)
 *   - nookdb insertMany of 100 rows (one commit per batch)
 *   - better-sqlite3 100-row insert in one transaction
 *
 * The single-row rows come first: the docs site reads the first `nookdb`
 * and `better-sqlite3` rows of this case.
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

export async function runInsertSuite(seed: number): Promise<SuiteResult> {
  const dir = mkdtempSync(join(tmpdir(), 'nook-bench-insert-'));

  const nookSchema = {
    users: s.collection({
      id: s.id(),
      email: s.string(),
      role: s.string(),
    }),
  };
  const nook = await open(join(dir, 'nook.db'), { schema: nookSchema });

  const sqlite = new Database(join(dir, 'sqlite.db'));
  sqlite.exec('CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, role TEXT)');
  const sqliteInsert = sqlite.prepare('INSERT INTO users (id, email, role) VALUES (?, ?, ?)');
  const sqliteBatch = sqlite.transaction((rows: { id: string; email: string; role: string }[]) => {
    for (const r of rows) sqliteInsert.run(r.id, r.email, r.role);
  });
  const BATCH = 100;

  let counter = 0;
  const nextRow = () => {
    counter += 1;
    return {
      id: `u${counter}`,
      email: `u${counter}@example.com`,
      role: counter % 2 === 0 ? 'admin' : 'user',
    };
  };

  const bench = new Bench({ time: 1500 });
  bench
    .add('nookdb · single insert', async () => {
      await nook.users.insert(nextRow());
    })
    .add('better-sqlite3 · single insert', () => {
      const r = nextRow();
      sqliteInsert.run(r.id, r.email, r.role);
    })
    .add(`nookdb · insertMany (${String(BATCH)} rows)`, async () => {
      await nook.users.insertMany(Array.from({ length: BATCH }, nextRow));
    })
    .add(`better-sqlite3 · ${String(BATCH)}-row tx`, () => {
      sqliteBatch(Array.from({ length: BATCH }, nextRow));
    });

  await bench.run();

  nook.close();
  sqlite.close();
  rmSync(dir, { recursive: true, force: true });

  return {
    case: 'insert',
    seed,
    rows: bench.tasks.map((t) => ({
      name: t.name,
      hz: t.result?.hz ?? 0,
      meanMs: t.result?.mean ?? 0, // tinybench 2.x already reports mean in ms
      samples: t.result?.samples.length ?? 0,
    })),
  };
}
