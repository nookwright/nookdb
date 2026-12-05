/**
 * search.bench — nookdb full-text search vs better-sqlite3 FTS5.
 *
 * Both sides index the same generated notes (title + body) and return the
 * 20 best matches by BM25:
 *   - one common term
 *   - a prefix (`term*`)
 *   - a phrase (`"a b"`)
 *   - two terms (AND)
 *
 * nookdb: `.searchable()` fields and `Collection.search(query, { limit })`.
 * SQLite: an FTS5 virtual table (`unicode61 remove_diacritics 2`) queried
 * with `ORDER BY bm25(...) LIMIT 20`, joined back to the rows.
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

const WORDS = [
  'local',
  'first',
  'database',
  'electron',
  'schema',
  'reactive',
  'query',
  'index',
  'storage',
  'transaction',
  'notes',
  'meeting',
  'design',
  'review',
  'release',
  'bridge',
  'renderer',
  'process',
  'window',
  'sync',
  'offline',
  'backup',
  'restore',
  'migration',
  'istanbul',
  'café',
  'project',
  'roadmap',
  'feedback',
  'performance',
  'search',
  'token',
];

/** A deterministic pseudo-random generator (xorshift32). */
function rng(seed: number): () => number {
  let x = seed || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 0x1_0000_0000;
  };
}

function sentence(next: () => number, words: number): string {
  const out: string[] = [];
  for (let i = 0; i < words; i++) out.push(WORDS[Math.floor(next() * WORDS.length)]!);
  return out.join(' ');
}

const LIMIT = 20;

export async function runSearchSuite(seed: number): Promise<SuiteResult> {
  const dir = mkdtempSync(join(tmpdir(), 'nook-bench-search-'));

  const nookSchema = {
    notes: s.collection({
      id: s.id(),
      title: s.string().searchable(),
      body: s.string().searchable(),
    }),
  };
  const nook = await open(join(dir, 'nook.db'), { schema: nookSchema });
  const sqlite = new Database(join(dir, 'sqlite.db'));
  sqlite.exec(`
    CREATE TABLE notes (rowid INTEGER PRIMARY KEY, id TEXT UNIQUE, title TEXT, body TEXT);
    CREATE VIRTUAL TABLE notes_fts USING fts5(
      title, body, content='notes', content_rowid='rowid',
      tokenize='unicode61 remove_diacritics 2'
    );
  `);
  const insertRow = sqlite.prepare(
    'INSERT INTO notes (rowid, id, title, body) VALUES (?, ?, ?, ?)',
  );
  const insertFts = sqlite.prepare('INSERT INTO notes_fts (rowid, title, body) VALUES (?, ?, ?)');
  const insertBoth = sqlite.transaction((i: number, id: string, title: string, body: string) => {
    insertRow.run(i, id, title, body);
    insertFts.run(i, title, body);
  });

  const next = rng(seed);
  const docs = Array.from({ length: seed }, (_, i) => ({
    id: `n${i}`,
    title: sentence(next, 4),
    body: sentence(next, 40),
  }));
  // Seeded in batches on the nookdb side; the measured part is the search.
  for (let i = 0; i < docs.length; i += 500) await nook.notes.insertMany(docs.slice(i, i + 500));
  docs.forEach((d, i) => insertBoth(i + 1, d.id, d.title, d.body));

  const fts = sqlite.prepare(
    `SELECT n.id, n.title, n.body, bm25(notes_fts) AS score
       FROM notes_fts JOIN notes n ON n.rowid = notes_fts.rowid
      WHERE notes_fts MATCH ? ORDER BY score LIMIT ${LIMIT}`,
  );

  const cases: Array<[string, string, string]> = [
    ['term', 'electron', 'electron'],
    ['prefix', 'rel*', 'rel*'],
    ['phrase', '"local first"', '"local first"'],
    ['AND', 'schema bridge', 'schema AND bridge'],
  ];

  const bench = new Bench({ time: 1500 });
  for (const [label, nookQuery, ftsQuery] of cases) {
    bench
      .add(`nookdb · search ${label}`, async () => {
        await nook.notes.search(nookQuery, { limit: LIMIT });
      })
      .add(`better-sqlite3 FTS5 · ${label}`, () => {
        fts.all(ftsQuery);
      });
  }

  await bench.run();

  nook.close();
  sqlite.close();
  rmSync(dir, { recursive: true, force: true });

  return {
    case: 'search',
    seed,
    rows: bench.tasks.map((t) => ({
      name: t.name,
      hz: t.result?.hz ?? 0,
      meanMs: t.result?.mean ?? 0, // tinybench 2.x already reports mean in ms
      samples: t.result?.samples.length ?? 0,
    })),
  };
}
