import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { open, type SchemaShape } from 'nookdb';
import { cli, FIXTURES, type Doc } from './helpers.js';

const SCHEMA = join(FIXTURES, 'refs-schema.mjs');

interface Coll {
  find(filter?: Doc): Promise<Doc[]>;
  insert(doc: Doc): Promise<void>;
}

describe('CLI: import with references', () => {
  let dir: string;
  let dbPath: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'nook-cli-refs-'));
    dbPath = join(dir, 'app.db');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function file(name: string, content: unknown): Promise<string> {
    const p = join(dir, name);
    await writeFile(p, JSON.stringify(content));
    return p;
  }

  function importArgs(collection: string, path: string, ...extra: string[]): string[] {
    return ['import', dbPath, path, '--collection', collection, '--schema', SCHEMA, ...extra];
  }

  async function withDb<T>(fn: (db: { users: Coll; posts: Coll }) => Promise<T>): Promise<T> {
    const { schema } = (await import(SCHEMA)) as { schema: SchemaShape };
    const db = await open(dbPath, { schema });
    try {
      return await fn(db as unknown as { users: Coll; posts: Coll });
    } finally {
      db.close();
    }
  }

  it('imports documents whose references exist', async () => {
    const users = await file('users.json', [{ id: 'u1', name: 'Ada' }]);
    const posts = await file('posts.json', [{ id: 'p1', title: 't', authorId: 'u1' }]);
    expect((await cli(importArgs('users', users))).code).toBe(0);
    const r = await cli(importArgs('posts', posts));
    expect(r.code).toBe(0);
    expect(r.out).toBe('imported 1 document into posts\n');
  });

  it('names every record whose reference points nowhere, and writes nothing', async () => {
    const users = await file('users.json', [{ id: 'u1', name: 'Ada' }]);
    expect((await cli(importArgs('users', users))).code).toBe(0);
    const posts = await file('posts.json', [
      { id: 'p1', title: 'ok', authorId: 'u1' },
      { id: 'p2', title: 'lost', authorId: 'u9' },
      { id: 'p3', title: 'ok', authorId: 'u1' },
      { id: 'p4', title: 'lost', authorId: 'nobody' },
    ]);
    const r = await cli(importArgs('posts', posts, '--json'));
    expect(r.code).not.toBe(0);
    const report = JSON.parse(r.out) as {
      errors: { record: number; field?: string; message: string }[];
    };
    expect(report.errors).toEqual([
      {
        record: 2,
        field: 'authorId',
        message: 'posts "p2": field "authorId" references users "u9", which does not exist',
      },
      {
        record: 4,
        field: 'authorId',
        message: 'posts "p4": field "authorId" references users "nobody", which does not exist',
      },
    ]);
    expect(await withDb((db) => db.posts.find())).toEqual([]);
  });

  it('upserts a referenced collection in place, leaving referencing documents alone', async () => {
    await withDb(async (db) => {
      await db.users.insert({ id: 'u1', name: 'Ada' });
      await db.posts.insert({ id: 'p1', title: 't', authorId: 'u1' });
    });
    const users = await file('users.json', [
      { id: 'u1', name: 'Ada Lovelace' },
      { id: 'u2', name: 'Bob' },
    ]);
    const r = await cli(importArgs('users', users, '--mode', 'upsert'));
    expect(r.code).toBe(0);
    expect(r.out).toBe('imported 2 documents into users (1 inserted, 1 replaced)\n');
    expect(await withDb((db) => db.users.find())).toEqual([
      { id: 'u1', name: 'Ada Lovelace' },
      { id: 'u2', name: 'Bob' },
    ]);
    expect(await withDb((db) => db.posts.find())).toHaveLength(1);
  });
});
