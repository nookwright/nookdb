/**
 * encryption.bench — the cost of encryption at rest: the same operations on
 * an unencrypted database and on one opened with `encryption: { key }`.
 *
 * Measures, for each database:
 *   - find by id
 *   - find by an indexed field (keyed-hash equality index when encrypted)
 *   - full scan
 *   - single-row insert (one commit per insert)
 *   - insertMany of 100 rows (one commit per batch)
 */

import { Bench } from 'tinybench';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open, s } from 'nookdb';

export interface SuiteResult {
  case: string;
  seed: number;
  rows: Array<{ name: string; hz: number; meanMs: number; samples: number }>;
}

const schema = {
  users: s.collection({ id: s.id(), email: s.string(), role: s.string() }).index('role'),
};

export async function runEncryptionSuite(seed: number): Promise<SuiteResult> {
  const dir = mkdtempSync(join(tmpdir(), 'nook-bench-encryption-'));
  const plain = await open(join(dir, 'plain.db'), { schema });
  const enc = await open(join(dir, 'enc.db'), { schema, encryption: { key: randomBytes(32) } });

  for (let i = 0; i < seed; i++) {
    const row = { id: `u${i}`, email: `u${i}@example.com`, role: i % 5 === 0 ? 'admin' : 'user' };
    await plain.users.insert(row);
    await enc.users.insert(row);
  }

  let counter = seed;
  const nextRow = () => {
    counter += 1;
    return { id: `u${counter}`, email: `u${counter}@example.com`, role: 'user' };
  };
  const BATCH = 100;
  const batch = () => Array.from({ length: BATCH }, nextRow);
  const targetId = `u${Math.floor(seed / 2)}`;

  // Reads first, while both collections hold exactly `seed` documents;
  // the inserts that follow grow them by different amounts.
  const bench = new Bench({ time: 1500 });
  for (const [label, db] of [
    ['plain', plain],
    ['encrypted', enc],
  ] as const) {
    bench
      .add(`${label} · find by id`, async () => {
        await db.users.find({ id: targetId });
      })
      .add(`${label} · find by indexed role`, async () => {
        await db.users.find({ role: 'admin' });
      })
      .add(`${label} · full scan`, async () => {
        await db.users.find();
      });
  }
  for (const [label, db] of [
    ['plain', plain],
    ['encrypted', enc],
  ] as const) {
    bench
      .add(`${label} · single insert`, async () => {
        await db.users.insert(nextRow());
      })
      .add(`${label} · insertMany ${BATCH}`, async () => {
        await db.users.insertMany(batch());
      });
  }

  await bench.run();

  plain.close();
  enc.close();
  rmSync(dir, { recursive: true, force: true });

  return {
    case: 'encryption',
    seed,
    rows: bench.tasks.map((t) => ({
      name: t.name,
      hz: t.result?.hz ?? 0,
      meanMs: t.result?.mean ?? 0,
      samples: t.result?.samples.length ?? 0,
    })),
  };
}
