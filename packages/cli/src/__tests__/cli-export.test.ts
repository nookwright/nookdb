import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { open } from 'nookdb';
import { parseCsv } from '../csv.js';
import { cli, USERS_SCHEMA, user, withDb, type Doc } from './helpers.js';

describe('CLI: export', () => {
  let dir: string;
  let dbPath: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'nook-cli-exp-'));
    dbPath = join(dir, 'app.db');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function seed(docs: Doc[]): Promise<void> {
    await withDb(dbPath, async (db) => {
      for (const d of docs) await db.users.insert(d);
    });
  }

  it('writes a pretty JSON array to stdout by default, keys in schema order', async () => {
    await seed([user(1), user(2, { lastSeen: '2024-05-01T10:00:00.000Z' })]);
    const r = await cli(['export', dbPath, '--collection', 'users', '--schema', USERS_SCHEMA]);
    expect(r.code).toBe(0);
    expect(r.err).toBe('');
    const docs = JSON.parse(r.out) as Doc[];
    expect(docs).toEqual([user(1), user(2, { lastSeen: '2024-05-01T10:00:00.000Z' })]);
    expect(Object.keys(docs[0] ?? {})).toEqual([
      'id',
      'name',
      'email',
      'age',
      'score',
      'active',
      'role',
      'joined',
      'nick',
      'tags',
      'ratings',
    ]);
    expect(r.out).toMatch(/^\[\n {2}\{\n {4}"id": "u1",/);
  });

  it('writes an empty collection as []', async () => {
    await seed([]);
    const r = await cli(['export', dbPath, '--collection', 'users', '--schema', USERS_SCHEMA]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual([]);
  });

  it('writes one compact document per line with --format jsonl', async () => {
    await seed([user(1), user(2)]);
    const r = await cli([
      'export',
      dbPath,
      '--collection',
      'users',
      '--schema',
      USERS_SCHEMA,
      '--format',
      'jsonl',
    ]);
    expect(r.code).toBe(0);
    const lines = r.out.split('\n');
    expect(lines.at(-1)).toBe('');
    expect(lines.slice(0, -1).map((l) => JSON.parse(l) as Doc)).toEqual([user(1), user(2)]);
  });

  it('writes CSV with a header in schema order and typed cells', async () => {
    await seed([
      user(1, {
        name: 'Smith, "Al"',
        nick: '',
        tags: ['x,y', 'q"'],
        lastSeen: '2024-02-02T00:00:00.000Z',
      }),
      user(2, { name: 'two\nlines', age: undefined, score: null }),
    ]);
    const r = await cli([
      'export',
      dbPath,
      '--collection',
      'users',
      '--schema',
      USERS_SCHEMA,
      '--format',
      'csv',
    ]);
    expect(r.code).toBe(0);
    const rows = parseCsv(r.out);
    expect(rows[0]?.cells.map((c) => c.value)).toEqual([
      'id',
      'name',
      'email',
      'age',
      'score',
      'active',
      'role',
      'joined',
      'lastSeen',
      'nick',
      'tags',
      'ratings',
    ]);
    const first = rows[1]?.cells ?? [];
    expect(first.map((c) => c.value)).toEqual([
      'u1',
      'Smith, "Al"',
      'user1@example.com',
      '21',
      '1.5',
      'false',
      'user',
      '2024-01-02T00:00:00.000Z',
      '2024-02-02T00:00:00.000Z',
      '',
      '["x,y","q\\""]',
      '[1,1.5]',
    ]);
    // An empty string is quoted; a null or missing value is an empty unquoted cell.
    expect(first[9]).toEqual({ value: '', quoted: true });
    const second = rows[2]?.cells ?? [];
    expect(second[1]?.value).toBe('two\nlines');
    expect(second[3]).toEqual({ value: '', quoted: false }); // age missing
    expect(second[4]).toEqual({ value: '', quoted: false }); // score null
    expect(second[9]).toEqual({ value: '', quoted: false }); // nick null
    expect(r.out).toContain('\r\n');
  });

  it('writes to --out, infers the format from its extension and prints a summary', async () => {
    await seed([user(1), user(2), user(3)]);
    const out = join(dir, 'users.csv');
    const r = await cli([
      'export',
      dbPath,
      '--collection',
      'users',
      '--schema',
      USERS_SCHEMA,
      '--out',
      out,
    ]);
    expect(r.code).toBe(0);
    expect(r.out).toBe(`exported 3 documents from users to ${out}\n`);
    expect(parseCsv(await readFile(out, 'utf8'))).toHaveLength(4);
  });

  it('prints a machine-readable summary with --json', async () => {
    await seed([user(1)]);
    const out = join(dir, 'users.jsonl');
    const r = await cli([
      'export',
      dbPath,
      '--collection',
      'users',
      '--schema',
      USERS_SCHEMA,
      '--out',
      out,
      '--json',
    ]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({
      collection: 'users',
      format: 'jsonl',
      out,
      exported: 1,
    });
  });

  it('applies --filter', async () => {
    await seed([user(1), user(2), user(3), user(4)]);
    const r = await cli([
      'export',
      dbPath,
      '--collection',
      'users',
      '--schema',
      USERS_SCHEMA,
      '--filter',
      '{"active":true,"age":{"$gte":24}}',
    ]);
    expect(r.code).toBe(0);
    expect((JSON.parse(r.out) as Doc[]).map((d) => d.id)).toEqual(['u4']);
  });

  it('rejects a --filter that is not a JSON object', async () => {
    await seed([user(1)]);
    const r = await cli([
      'export',
      dbPath,
      '--collection',
      'users',
      '--schema',
      USERS_SCHEMA,
      '--filter',
      '{nope',
    ]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/--filter.*JSON/);
  });

  it('escapes spreadsheet formulas in CSV unless --no-escape-formulas', async () => {
    await seed([user(1, { name: '=HYPERLINK("http://example.invalid","x")', nick: '@SUM(A1)' })]);
    const base = ['export', dbPath, '--collection', 'users', '--schema', USERS_SCHEMA];
    const r = await cli([...base, '--format', 'csv']);
    expect(r.code, r.err).toBe(0);
    const header = parseCsv(r.out)[0]!.cells.map((c) => c.value);
    const row = parseCsv(r.out)[1]!.cells.map((c) => c.value);
    expect(row[header.indexOf('name')]).toBe(`'=HYPERLINK("http://example.invalid","x")`);
    expect(row[header.indexOf('nick')]).toBe("'@SUM(A1)");
    // Numbers are not text: a negative number stays a number.
    expect(row[header.indexOf('score')]).toBe('1.5');
    const plain = await cli([...base, '--format', 'csv', '--no-escape-formulas']);
    expect(plain.code, plain.err).toBe(0);
    const prow = parseCsv(plain.out)[1]!.cells.map((c) => c.value);
    expect(prow[header.indexOf('name')]).toBe('=HYPERLINK("http://example.invalid","x")');
  });

  describe('without --schema', () => {
    it('exports the stored documents of a closed file as JSON', async () => {
      await seed([user(1), user(2)]);
      const r = await cli(['export', dbPath, '--collection', 'users']);
      expect(r.code).toBe(0);
      expect(JSON.parse(r.out)).toEqual([user(1), user(2)]);
    });

    it('exports CSV with the union of keys in first-seen order', async () => {
      await withDb(dbPath, async (db) => {
        await db.notes.insert({ key: 'n1', body: 'one' });
      });
      await seed([user(1), user(2, { lastSeen: '2024-03-03T00:00:00.000Z' })]);
      const r = await cli(['export', dbPath, '--collection', 'users', '--format', 'csv']);
      expect(r.code).toBe(0);
      const rows = parseCsv(r.out);
      const header = rows[0]?.cells.map((c) => c.value) ?? [];
      expect(header).toContain('lastSeen');
      expect(header.indexOf('lastSeen')).toBe(header.length - 1);
      expect(rows[1]?.cells.at(-1)).toEqual({ value: '', quoted: false });
      expect(rows[2]?.cells.at(-1)?.value).toBe('2024-03-03T00:00:00.000Z');
    });

    it('needs --schema for --filter', async () => {
      await seed([user(1)]);
      const r = await cli(['export', dbPath, '--collection', 'users', '--filter', '{}']);
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/--filter needs --schema/);
    });

    it('fails on a collection the file does not have', async () => {
      await seed([user(1)]);
      const r = await cli(['export', dbPath, '--collection', 'ghosts']);
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/no collection "ghosts"/);
    });

    it('fails on entries that are not JSON documents', async () => {
      const raw = await open(dbPath);
      await raw.put('blobs', Buffer.from('k'), Buffer.from([0xff, 0x00, 0x01]));
      raw.close();
      const r = await cli(['export', dbPath, '--collection', 'blobs']);
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/not a JSON document/);
    });
  });

  it('fails on a collection the schema does not declare', async () => {
    await seed([user(1)]);
    const r = await cli(['export', dbPath, '--collection', 'ghosts', '--schema', USERS_SCHEMA]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/schema .*has no collection "ghosts"/);
  });

  it('fails on a missing database without creating it', async () => {
    const missing = join(dir, 'missing.db');
    const r = await cli(['export', missing, '--collection', 'users']);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/database not found/);
    await expect(stat(missing)).rejects.toThrow();
  });

  it('fails clearly on a database that is open elsewhere', async () => {
    await seed([user(1)]);
    const held = await open(dbPath);
    try {
      const r = await cli(['export', dbPath, '--collection', 'users']);
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/is locked by another process/);
    } finally {
      held.close();
    }
  });

  it('rejects an unknown --format as a usage error', async () => {
    await seed([]);
    const r = await cli(['export', dbPath, '--collection', 'users', '--format', 'xml']);
    expect(r.code).toBe(2);
  });

  it('requires --collection', async () => {
    await seed([]);
    expect((await cli(['export', dbPath])).code).toBe(2);
  });
});
