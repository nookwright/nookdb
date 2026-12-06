import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cli, USERS_SCHEMA, user, withDb, type Doc } from './helpers.js';

/** Documents exercising every field type and the awkward values of each. */
const DOCS: Doc[] = [
  user(1),
  user(2, {
    name: 'Comma, "quote" and\r\nCRLF',
    nick: '',
    lastSeen: '2025-12-31T23:59:59.999Z',
    score: null,
    tags: [],
    ratings: [],
  }),
  user(3, {
    name: ' leading and trailing ',
    nick: 'null',
    age: undefined,
    score: -0.000123,
    tags: ['', 'x,y', '"', 'line\nbreak', '[1]'],
    ratings: [1e21, -5, 0.1],
  }),
  user(4, { name: 'ünïcødé 漢字 😀', nick: 'true', score: 42, tags: ['🙂'] }),
  user(5, { name: '123', nick: '  ', score: 0, active: true }),
  // Spreadsheet formulas: escaped in CSV, given back exactly by import.
  user(6, { name: '=HYPERLINK("http://example.invalid","x")', nick: "'=already escaped" }),
  user(7, { name: '@SUM(1+1)', nick: "''plain", tags: ['=1+1', '-x'] }),
  user(8, { name: '+1', nick: '\tTab', score: -3 }),
  user(9, { name: '-', nick: "'" }),
];

/** `DOCS` as the database returns them (keys set to `undefined` dropped). */
const STORED = JSON.parse(JSON.stringify(DOCS)) as Doc[];

describe('CLI: export → import round trip', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'nook-cli-rt-'));
    await withDb(join(dir, 'src.db'), async (db) => {
      for (const d of DOCS) await db.users.insert(d);
      await db.notes.insert({ key: 'n1', body: 'hello, "world"', done: true });
      await db.notes.insert({ key: 'n2', body: '' });
    });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  for (const format of ['json', 'jsonl', 'csv'] as const) {
    for (const withSchema of [true, false]) {
      it(`yields identical documents through ${format} (export ${withSchema ? 'with' : 'without'} --schema)`, async () => {
        const out = join(dir, `users.${format}`);
        const exp = await cli([
          'export',
          join(dir, 'src.db'),
          '--collection',
          'users',
          '--out',
          out,
          ...(withSchema ? ['--schema', USERS_SCHEMA] : []),
        ]);
        expect(exp.code, exp.err).toBe(0);
        const dest = join(dir, 'dest.db');
        const imp = await cli([
          'import',
          dest,
          out,
          '--collection',
          'users',
          '--schema',
          USERS_SCHEMA,
        ]);
        expect(imp.code, imp.err).toBe(0);
        expect(await withDb(dest, (db) => db.users.find())).toEqual(STORED);
      });
    }

    it(`round-trips a custom id field and booleans through ${format}`, async () => {
      const out = join(dir, `notes.${format}`);
      const args = ['--collection', 'notes', '--schema', USERS_SCHEMA];
      expect((await cli(['export', join(dir, 'src.db'), '--out', out, ...args])).code).toBe(0);
      const dest = join(dir, 'dest.db');
      expect((await cli(['import', dest, out, ...args])).code).toBe(0);
      expect(await withDb(dest, (db) => db.notes.find())).toEqual([
        { key: 'n1', body: 'hello, "world"', done: true },
        { key: 'n2', body: '', done: false },
      ]);
    });
  }
});
