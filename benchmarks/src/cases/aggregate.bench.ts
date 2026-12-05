/**
 * aggregate.bench — nookdb `aggregate()` vs better-sqlite3 `GROUP BY`.
 *
 * Measures, over an `orders` table:
 *   - count per status (an indexed field: nookdb reads the index only)
 *   - count + sum + avg of `total` per customer (every row read)
 *   - sum of `total` per year for one status (filtered by an index)
 *
 * Uses: Collection.aggregate(spec).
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

const STATUSES = ['paid', 'open', 'void', 'refunded', 'draft'] as const;

export async function runAggregateSuite(seed: number): Promise<SuiteResult> {
  const dir = mkdtempSync(join(tmpdir(), 'nook-bench-aggregate-'));

  const nookSchema = {
    orders: s
      .collection({
        id: s.id(),
        status: s.enum(STATUSES),
        customer: s.string(),
        year: s.number().int(),
        total: s.number(),
      })
      .index('status'),
  };
  const nook = await open(join(dir, 'nook.db'), { schema: nookSchema });
  const sqlite = new Database(join(dir, 'sqlite.db'));
  sqlite.exec(
    'CREATE TABLE orders (id TEXT PRIMARY KEY, status TEXT, customer TEXT, year INTEGER, total REAL);' +
      'CREATE INDEX idx_status ON orders(status);',
  );
  const insertSql = sqlite.prepare(
    'INSERT INTO orders (id, status, customer, year, total) VALUES (?, ?, ?, ?, ?)',
  );
  const insertAll = sqlite.transaction(
    (rows: { id: string; status: string; customer: string; year: number; total: number }[]) => {
      for (const r of rows) insertSql.run(r.id, r.status, r.customer, r.year, r.total);
    },
  );

  const BATCH = 1_000;
  for (let start = 0; start < seed; start += BATCH) {
    const rows = [];
    for (let i = start; i < Math.min(seed, start + BATCH); i++) {
      rows.push({
        id: `o${String(i).padStart(7, '0')}`,
        status: STATUSES[i % STATUSES.length]!,
        customer: `c${i % 100}`,
        year: 2020 + (i % 7),
        total: Math.round(((i * 7919) % 100_000) / 10) / 10,
      });
    }
    await nook.orders.insertMany(rows);
    insertAll(rows);
  }

  const byStatus = sqlite.prepare(
    'SELECT status, COUNT(*) AS count FROM orders GROUP BY status ORDER BY status',
  );
  const byCustomer = sqlite.prepare(
    'SELECT customer, COUNT(*) AS count, SUM(total) AS sum, AVG(total) AS avg FROM orders GROUP BY customer ORDER BY customer',
  );
  const byYear = sqlite.prepare(
    'SELECT year, SUM(total) AS sum FROM orders WHERE status = ? GROUP BY year ORDER BY year',
  );

  const bench = new Bench({ time: 1500 });
  bench
    .add('nookdb · count by status', async () => {
      await nook.orders.aggregate({ groupBy: 'status', count: true });
    })
    .add('better-sqlite3 · count by status', () => {
      byStatus.all();
    })
    .add('nookdb · sum+avg by customer', async () => {
      await nook.orders.aggregate({ groupBy: 'customer', count: true, sum: 'total', avg: 'total' });
    })
    .add('better-sqlite3 · sum+avg by customer', () => {
      byCustomer.all();
    })
    .add('nookdb · filtered sum by year', async () => {
      await nook.orders.aggregate({ filter: { status: 'paid' }, groupBy: 'year', sum: 'total' });
    })
    .add('better-sqlite3 · filtered sum by year', () => {
      byYear.all('paid');
    });

  await bench.run();

  nook.close();
  sqlite.close();
  rmSync(dir, { recursive: true, force: true });

  return {
    case: 'aggregate',
    seed,
    rows: bench.tasks.map((t) => ({
      name: t.name,
      hz: t.result?.hz ?? 0,
      meanMs: t.result?.mean ?? 0, // tinybench 2.x already reports mean in ms
      samples: t.result?.samples.length ?? 0,
    })),
  };
}
