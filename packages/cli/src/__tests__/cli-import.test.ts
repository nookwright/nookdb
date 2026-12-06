import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { open } from 'nookdb';
import { cli, FIXTURES, USERS_SCHEMA, user, withDb, type Doc } from './helpers.js';

const CSV_HEADER = 'id,name,email,age,score,active,role,joined,lastSeen,nick,tags,ratings';

describe('CLI: import', () => {
  let dir: string;
  let dbPath: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'nook-cli-imp-'));
    dbPath = join(dir, 'app.db');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function file(name: string, content: string): Promise<string> {
    const p = join(dir, name);
    await writeFile(p, content);
    return p;
  }

  async function users(): Promise<Doc[]> {
    return withDb(dbPath, (db) => db.users.find());
  }

  function importArgs(path: string, ...extra: string[]): string[] {
    return ['import', dbPath, path, '--collection', 'users', '--schema', USERS_SCHEMA, ...extra];
  }

  it('imports a JSON array and prints a summary', async () => {
    const src = await file('users.json', JSON.stringify([user(1), user(2)]));
    const r = await cli(importArgs(src));
    expect(r.code).toBe(0);
    expect(r.out).toBe('imported 2 documents into users\n');
    expect(await users()).toEqual([user(1), user(2)]);
  });

  it('prints a machine-readable summary with --json', async () => {
    const src = await file('users.json', JSON.stringify([user(1)]));
    const r = await cli(importArgs(src, '--json'));
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({
      collection: 'users',
      format: 'json',
      mode: 'insert',
      dryRun: false,
      imported: 1,
      inserted: 1,
      replaced: 0,
    });
  });

  it('imports JSON Lines, skipping blank lines', async () => {
    const src = await file(
      'users.jsonl',
      `${JSON.stringify(user(1))}\n\n${JSON.stringify(user(2))}\n`,
    );
    const r = await cli(importArgs(src));
    expect(r.code).toBe(0);
    expect(await users()).toEqual([user(1), user(2)]);
  });

  it('imports CSV, converting cells with the schema field types', async () => {
    const src = await file(
      'users.csv',
      `${CSV_HEADER}\n` +
        'u1,Al,al@example.com, 31 ,2.5,TRUE,admin,2024-01-01T00:00:00.000Z,,,"[""x""]","[1,2]"\n' +
        'u2,Bo,bo@example.com,,,false,user,2024-01-02T00:00:00.000Z,2024-06-01T00:00:00.000Z,"",[],[]\n',
    );
    const r = await cli(importArgs(src));
    expect(r.code).toBe(0);
    expect(await users()).toEqual([
      {
        id: 'u1',
        name: 'Al',
        email: 'al@example.com',
        age: 31,
        score: 2.5,
        active: true,
        role: 'admin',
        joined: '2024-01-01T00:00:00.000Z',
        nick: null,
        tags: ['x'],
        ratings: [1, 2],
      },
      {
        id: 'u2',
        name: 'Bo',
        email: 'bo@example.com',
        score: null,
        active: false,
        role: 'user',
        joined: '2024-01-02T00:00:00.000Z',
        lastSeen: '2024-06-01T00:00:00.000Z',
        nick: '',
        tags: [],
        ratings: [],
      },
    ]);
  });

  it('accepts columns in any order and fills defaults and generated ids for empty cells', async () => {
    const src = await file('notes.csv', 'done,body,key\n,first,n1\ntrue,second,\n');
    const r = await cli(['import', dbPath, src, '--collection', 'notes', '--schema', USERS_SCHEMA]);
    expect(r.code).toBe(0);
    const notes = await withDb(dbPath, (db) => db.notes.find());
    expect(notes).toHaveLength(2);
    expect(notes).toContainEqual({ key: 'n1', body: 'first', done: false });
    const second = notes.find((n) => n.body === 'second');
    expect(second?.done).toBe(true);
    expect(second?.key).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('handles CSV quoting: BOM, CRLF, commas, quotes and line breaks in cells', async () => {
    const src = await file(
      'users.csv',
      `﻿${CSV_HEADER}\r\n` +
        'u1,"Smith, ""Al""",a@x.io,,1,true,user,2024-01-01T00:00:00.000Z,,"line1\r\nline2","[""a,b""]",[]\r\n',
    );
    const r = await cli(importArgs(src));
    expect(r.code).toBe(0);
    const [doc] = await users();
    expect(doc?.name).toBe('Smith, "Al"');
    expect(doc?.nick).toBe('line1\r\nline2');
    expect(doc?.tags).toEqual(['a,b']);
  });

  it('drops the apostrophe export puts before a formula, unless --no-escape-formulas', async () => {
    const row = (id: string): string =>
      `${id},'=1+1,${id}@x.io,,1,true,user,2024-01-01T00:00:00.000Z,,'hello,[],[]\r\n`;
    const src = await file('users.csv', `${CSV_HEADER}\r\n${row('u1')}`);
    expect((await cli(importArgs(src))).code).toBe(0);
    const [doc] = await users();
    expect(doc?.name).toBe('=1+1');
    expect(doc?.nick).toBe("'hello");
    const keep = await file('keep.csv', `${CSV_HEADER}\r\n${row('u2')}`);
    expect((await cli(importArgs(keep, '--no-escape-formulas'))).code).toBe(0);
    const kept = (await users()).find((d) => d.id === 'u2');
    expect(kept?.name).toBe("'=1+1");
  });

  it('infers the format from the extension and needs --format otherwise', async () => {
    const src = await file('users.data', JSON.stringify([user(1)]));
    const bad = await cli(importArgs(src));
    expect(bad.code).toBe(1);
    expect(bad.err).toMatch(/cannot tell the format of .*users\.data.*--format/);
    const ok = await cli(importArgs(src, '--format', 'json'));
    expect(ok.code).toBe(0);
    expect(await users()).toEqual([user(1)]);
  });

  it('reads the schema from a migrations module, including one on its default export', async () => {
    const src = await file('notes.json', JSON.stringify([{ id: 'n1', title: 'Hi' }]));
    for (const mod of ['migrations.mjs', 'migrations-default.mjs']) {
      const r = await cli([
        'import',
        join(dir, `${mod}.db`),
        src,
        '--collection',
        'notes',
        '--schema',
        join(FIXTURES, mod),
      ]);
      expect(r.code, r.err).toBe(0);
      expect(r.out).toBe('imported 1 document into notes\n');
    }
  });

  it('fails on a module without a schema export', async () => {
    const src = await file('users.json', '[]');
    const r = await cli([
      'import',
      dbPath,
      src,
      '--collection',
      'users',
      '--schema',
      join(FIXTURES, 'no-schema.mjs'),
    ]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/must export `schema`/);
  });

  it('requires --schema', async () => {
    const src = await file('users.json', '[]');
    const r = await cli(['import', dbPath, src, '--collection', 'users']);
    expect(r.code).toBe(2);
  });

  it('imports nothing from an empty file or a header-only CSV', async () => {
    for (const [name, content] of [
      ['a.json', ''],
      ['b.jsonl', ''],
      ['c.csv', ''],
      ['d.csv', `${CSV_HEADER}\r\n`],
      ['e.json', '[]'],
    ] as const) {
      const r = await cli(importArgs(await file(name, content)));
      expect(r.code, name).toBe(0);
      expect(r.out, name).toBe('imported 0 documents into users\n');
    }
  });

  it('fails on a missing input file', async () => {
    const r = await cli(importArgs(join(dir, 'nope.json')));
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/cannot read .*nope\.json/);
  });

  it('fails clearly on a database that is open elsewhere', async () => {
    const src = await file('users.json', JSON.stringify([user(1)]));
    const held = await open(dbPath);
    try {
      const r = await cli(importArgs(src));
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/is locked by another process/);
    } finally {
      held.close();
    }
  });

  describe('validation', () => {
    it('names the record, field and reason, and writes nothing', async () => {
      const noName = user(2);
      delete noName.name;
      const src = await file(
        'users.json',
        JSON.stringify([user(1), noName, user(3, { age: 'old' })]),
      );
      const r = await cli(importArgs(src));
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/nothing was written/);
      expect(r.err).toMatch(/record 2: .*field "name"/);
      expect(r.err).toMatch(/record 3: field "age" must be a number/);
      expect(await users()).toEqual([]);
    });

    it('reports CSV conversion errors with record and line numbers', async () => {
      const src = await file(
        'users.csv',
        `${CSV_HEADER}\n` +
          'u1,"multi\nline",a@x.io,,1,true,user,2024-01-01T00:00:00.000Z,,,[],[]\n' +
          'u2,B,b@x.io,abc,1,yes,user,2024-01-01T00:00:00.000Z,,,[],[]\n' +
          'u3,C,c@x.io,,1,true,boss,2024-01-01T00:00:00.000Z,,,"[1",[]\n',
      );
      const r = await cli(importArgs(src));
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/record 2 \(line 4\): field "age": expected a number, got "abc"/);
      expect(r.err).toMatch(
        /record 2 \(line 4\): field "active": expected true or false, got "yes"/,
      );
      expect(r.err).toMatch(/record 3 \(line 5\): field "tags": expected a JSON array/);
      expect(r.err).toMatch(
        /record 3 \(line 5\): field "role": expected one of "admin", "user", got "boss"/,
      );
      expect(await users()).toEqual([]);
    });

    it('reports a row with the wrong number of cells', async () => {
      const src = await file('users.csv', `${CSV_HEADER}\nu1,A\n`);
      const r = await cli(importArgs(src));
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/record 1 \(line 2\): expected 12 cells, got 2/);
    });

    it('reports CSV syntax errors with the line number', async () => {
      const src = await file('users.csv', `${CSV_HEADER}\nu1,"open\n`);
      const r = await cli(importArgs(src));
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/line 2: unterminated quoted cell/);
    });

    it('rejects unknown columns, or drops them with --ignore-unknown', async () => {
      const content = `${CSV_HEADER},shoe\nu1,A,a@x.io,,1,true,user,2024-01-01T00:00:00.000Z,,,[],[],42\n`;
      const src = await file('users.csv', content);
      const bad = await cli(importArgs(src));
      expect(bad.code).toBe(1);
      expect(bad.err).toMatch(/unknown column "shoe".*--ignore-unknown/);
      const ok = await cli(importArgs(src, '--ignore-unknown'));
      expect(ok.code).toBe(0);
      expect((await users())[0]).not.toHaveProperty('shoe');
    });

    it('rejects unknown fields in JSON, or drops them with --ignore-unknown', async () => {
      const src = await file('users.json', JSON.stringify([user(1, { shoe: 42 })]));
      const bad = await cli(importArgs(src));
      expect(bad.code).toBe(1);
      expect(bad.err).toMatch(/record 1: unknown field "shoe"/);
      const ok = await cli(importArgs(src, '--ignore-unknown'));
      expect(ok.code).toBe(0);
      expect(await users()).toEqual([user(1)]);
    });

    it('rejects a CSV header that lacks a required column', async () => {
      const src = await file('users.csv', 'id,name\nu1,A\n');
      const r = await cli(importArgs(src));
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/missing column "email"/);
    });

    it('rejects duplicate CSV header names', async () => {
      const src = await file('users.csv', `${CSV_HEADER},name\n`);
      const r = await cli(importArgs(src));
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/duplicate column "name"/);
    });

    it('rejects records that are not objects and invalid JSON', async () => {
      const notArray = await cli(importArgs(await file('a.json', '{"id":"x"}')));
      expect(notArray.err).toMatch(/must hold a JSON array/);
      const invalid = await cli(importArgs(await file('b.json', '[{')));
      expect(invalid.err).toMatch(/invalid JSON/);
      const items = await cli(importArgs(await file('c.json', JSON.stringify([user(1), 5]))));
      expect(items.err).toMatch(/record 2: not a JSON object/);
      const lines = await cli(
        importArgs(await file('d.jsonl', `${JSON.stringify(user(1))}\n{oops\n`)),
      );
      expect(lines.err).toMatch(/record 2 \(line 2\): invalid JSON/);
      expect(await users()).toEqual([]);
    });

    it('reports duplicate ids with both record numbers', async () => {
      const src = await file(
        'users.json',
        JSON.stringify([user(1), user(2), user(3, { id: 'u1' })]),
      );
      const r = await cli(importArgs(src));
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/record 3: duplicate id "u1" \(also in record 1\)/);
    });

    it('reports duplicate values of a unique index with both record numbers', async () => {
      const src = await file(
        'users.json',
        JSON.stringify([user(1), user(2, { email: 'user1@example.com' })]),
      );
      const r = await cli(importArgs(src));
      expect(r.code).toBe(1);
      expect(r.err).toMatch(
        /record 2: duplicate value for unique index on "email" \(also in record 1\)/,
      );
    });

    it('reports a record whose id already exists in insert mode', async () => {
      await withDb(dbPath, (db) => db.users.insert(user(1)));
      const src = await file('users.json', JSON.stringify([user(2), user(1, { name: 'New' })]));
      const r = await cli(importArgs(src));
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/record 2: .*"u1" already exists/);
      expect(await users()).toEqual([user(1)]);
    });

    it('stops after 20 errors', async () => {
      const docs = Array.from({ length: 30 }, (_, i) => user(i, { age: 'x' }));
      const src = await file('users.json', JSON.stringify(docs));
      const r = await cli(importArgs(src));
      expect(r.code).toBe(1);
      expect(r.err.match(/^ {2}record /gm)).toHaveLength(20);
      expect(r.err).toMatch(/stopped after 20 errors/);
    });

    it('rolls back everything when the last of many records is invalid', async () => {
      const docs = Array.from({ length: 500 }, (_, i) => user(i));
      docs.push(user(500, { role: 'boss' }));
      const src = await file('users.json', JSON.stringify(docs));
      const r = await cli(importArgs(src));
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/record 501: field "role" not a valid variant/);
      expect(await users()).toEqual([]);
    });

    it('prints the errors as JSON with --json', async () => {
      const src = await file('users.json', JSON.stringify([user(1, { age: 'x' })]));
      const r = await cli(importArgs(src, '--json'));
      expect(r.code).toBe(1);
      expect(JSON.parse(r.out)).toEqual({
        collection: 'users',
        format: 'json',
        mode: 'insert',
        dryRun: false,
        imported: 0,
        errors: [{ record: 1, field: 'age', message: 'field "age" must be a number' }],
        truncated: false,
      });
    });
  });

  describe('--mode upsert', () => {
    it('replaces documents with the same id and inserts the rest', async () => {
      await withDb(dbPath, async (db) => {
        await db.users.insert(user(1));
        await db.users.insert(user(2));
      });
      const src = await file('users.json', JSON.stringify([user(1, { name: 'Renamed' }), user(3)]));
      const r = await cli(importArgs(src, '--mode', 'upsert'));
      expect(r.code).toBe(0);
      expect(r.out).toBe('imported 2 documents into users (1 inserted, 1 replaced)\n');
      expect(await users()).toEqual([user(1, { name: 'Renamed' }), user(2), user(3)]);
    });

    it('lets records swap a unique value', async () => {
      await withDb(dbPath, async (db) => {
        await db.users.insert(user(1));
        await db.users.insert(user(2));
      });
      const src = await file(
        'users.json',
        JSON.stringify([
          user(1, { email: 'user2@example.com' }),
          user(2, { email: 'user1@example.com' }),
        ]),
      );
      const r = await cli(importArgs(src, '--mode', 'upsert'));
      expect(r.code).toBe(0);
      expect((await users()).map((u) => u.email)).toEqual([
        'user2@example.com',
        'user1@example.com',
      ]);
    });

    it('a record taking the unique value of a document outside the file is refused', async () => {
      await withDb(dbPath, async (db) => {
        await db.users.insert(user(1));
        await db.users.insert(user(2));
      });
      const src = await file(
        'users.json',
        JSON.stringify([user(1, { email: 'user2@example.com' })]),
      );
      const r = await cli(importArgs(src, '--mode', 'upsert'));
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/record 1/);
      expect(r.err).toMatch(/email/);
      expect((await users()).map((u) => u.email)).toEqual([
        'user1@example.com',
        'user2@example.com',
      ]);
    });

    it('two records with the same id are refused, naming the second', async () => {
      const src = await file('users.json', JSON.stringify([user(1), user(1, { name: 'Again' })]));
      const r = await cli(importArgs(src, '--mode', 'upsert'));
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/record 2/);
      expect(await users()).toEqual([]);
    });
  });

  describe('--dry-run', () => {
    it('validates without writing', async () => {
      const src = await file('users.json', JSON.stringify([user(1), user(2)]));
      const r = await cli(importArgs(src, '--dry-run'));
      expect(r.code).toBe(0);
      expect(r.out).toBe('validated 2 documents for users (dry run, nothing written)\n');
      expect(await users()).toEqual([]);
    });

    it('reports errors found by the database', async () => {
      await withDb(dbPath, (db) => db.users.insert(user(1)));
      const src = await file('users.json', JSON.stringify([user(1), user(2, { role: 'boss' })]));
      const r = await cli(importArgs(src, '--dry-run'));
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/record 1: .*already exists/);
      expect(r.err).toMatch(/record 2: field "role" not a valid variant/);
    });
  });

  it('imports 10,000 CSV records in one transaction', async () => {
    const lines = [CSV_HEADER];
    for (let i = 0; i < 10_000; i++) {
      lines.push(
        `u${i},User ${i},u${i}@example.com,${i % 90},${i / 4},${i % 2 === 0},user,2024-01-01T00:00:00.000Z,,,"[""t""]",[${i}]`,
      );
    }
    const src = await file('big.csv', lines.join('\n'));
    const started = performance.now();
    const r = await cli(importArgs(src));
    const ms = performance.now() - started;
    expect(r.code).toBe(0);
    expect(r.out).toBe('imported 10000 documents into users\n');
    console.warn(`imported 10,000 CSV records in ${Math.round(ms)} ms`);
    expect(await withDb(dbPath, async (db) => (await db.users.find()).length)).toBe(10_000);
  }, 120_000);
});
