import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Database, NookInvalidArgError, NookStorageError, open, s } from 'nookdb';
import { createNookMcpServer, type NookMcpServer, type NookMcpServerOptions } from '../index.js';

const schema = {
  users: s
    .collection({
      id: s.id(),
      name: s.string(),
      age: s.number().int().min(0),
      role: s.enum(['admin', 'user'] as const),
      tags: s.array(s.string()).optional(),
    })
    .index('age')
    .uniqueIndex('name'),
  posts: s.collection({ id: s.id(), title: s.string() }),
};

const USERS = [
  { id: 'u1', name: 'ada', age: 36, role: 'admin' as const, tags: ['math'] },
  { id: 'u2', name: 'bob', age: 17, role: 'user' as const },
  { id: 'u3', name: 'cy', age: 25, role: 'user' as const, tags: ['art', 'math'] },
  { id: 'u4', name: 'dee', age: 52, role: 'user' as const },
  { id: 'u5', name: 'eve', age: 29, role: 'admin' as const },
];

interface ToolText {
  isError?: boolean;
  content: { type: string; text: string }[];
}

let dir: string;
let dbPath: string;
let handle: NookMcpServer | undefined;
let client: Client | undefined;

async function seed(): Promise<void> {
  const db = await open(dbPath, { schema });
  for (const u of USERS) await db.users.insert(u);
  db.close();
}

async function connect(options: Partial<NookMcpServerOptions> = {}): Promise<Client> {
  handle = await createNookMcpServer({ path: dbPath, ...options });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await handle.server.connect(serverTransport);
  client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(clientTransport);
  return client;
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolText> {
  if (client === undefined) throw new Error('not connected');
  return (await client.callTool({ name, arguments: args })) as ToolText;
}

/** Calls a tool that must succeed and returns its parsed JSON payload. */
async function ok<T = Record<string, unknown>>(
  name: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const res = await call(name, args);
  const text = res.content[0]?.text ?? '';
  expect(res.isError, text).not.toBe(true);
  return JSON.parse(text) as T;
}

/** Calls a tool that must fail and returns its error text. */
async function fails(name: string, args: Record<string, unknown> = {}): Promise<string> {
  const res = await call(name, args);
  expect(res.isError).toBe(true);
  return res.content[0]?.text ?? '';
}

async function toolNames(): Promise<string[]> {
  if (client === undefined) throw new Error('not connected');
  const { tools } = await client.listTools();
  return tools.map((t) => t.name).sort();
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'nook-mcp-'));
  dbPath = join(dir, 'app.db');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await client?.close();
  await handle?.close();
  client = undefined;
  handle = undefined;
  await rm(dir, { recursive: true, force: true });
});

describe('typed, read-only (default)', () => {
  beforeEach(seed);

  it('lists only the read tools, each with a description and input schema', async () => {
    await connect({ schema });
    expect(await toolNames()).toEqual([
      'aggregate',
      'count',
      'describe_schema',
      'explain',
      'find',
      'list_collections',
    ]);
    const { tools } = await client!.listTools();
    for (const t of tools) {
      expect(t.description?.length ?? 0).toBeGreaterThan(40);
      expect(t.inputSchema.type).toBe('object');
      expect(t.annotations?.readOnlyHint).toBe(true);
    }
  });

  it('refuses write tools when not started with write access', async () => {
    await connect({ schema });
    const text = await fails('delete', { collection: 'users', all: true });
    expect(text).toMatch(/not found/i);
    expect(await fails('insert', { collection: 'users', documents: [{ name: 'x' }] })).toMatch(
      /not found/i,
    );
    expect(await ok('count', { collection: 'users' })).toMatchObject({ count: 5 });
  });

  it('lists collections with document counts', async () => {
    await connect({ schema });
    const res = await ok<{ collections: { name: string; documents: number }[] }>(
      'list_collections',
    );
    expect(res.collections).toEqual([
      { name: 'posts', documents: 0 },
      { name: 'users', documents: 5 },
    ]);
  });

  it('find applies filter, sort, limit and offset and reports truncation', async () => {
    await connect({ schema });
    const page = await ok<{
      documents: { name: string }[];
      truncated: boolean;
      nextOffset?: number;
    }>('find', {
      collection: 'users',
      filter: { age: { $gte: 20 } },
      sort: [{ field: 'age', direction: 'desc' }],
      limit: 2,
    });
    expect(page.documents.map((d) => d.name)).toEqual(['dee', 'ada']);
    expect(page.truncated).toBe(true);
    expect(page.nextOffset).toBe(2);

    const rest = await ok<{ documents: { name: string }[]; truncated: boolean }>('find', {
      collection: 'users',
      filter: { age: { $gte: 20 } },
      sort: [{ field: 'age', direction: 'desc' }],
      offset: 2,
      limit: 10,
    });
    expect(rest.documents.map((d) => d.name)).toEqual(['eve', 'cy']);
    expect(rest.truncated).toBe(false);
  });

  it('caps results at maxResults even when a larger limit is asked for', async () => {
    await connect({ schema, maxResults: 3 });
    const all = await ok<{
      documents: unknown[];
      returned: number;
      truncated: boolean;
      limit: number;
    }>('find', { collection: 'users' });
    expect(all.returned).toBe(3);
    expect(all.truncated).toBe(true);
    const big = await ok<{ documents: unknown[]; limit: number }>('find', {
      collection: 'users',
      limit: 50,
    });
    expect(big.documents).toHaveLength(3);
    expect(big.limit).toBe(3);
  });

  it('count counts matching documents', async () => {
    await connect({ schema });
    expect(await ok('count', { collection: 'users' })).toEqual({ collection: 'users', count: 5 });
    expect(await ok('count', { collection: 'users', filter: { role: 'admin' } })).toEqual({
      collection: 'users',
      count: 2,
    });
  });

  it('explain reports the query plan', async () => {
    await connect({ schema });
    const res = await ok<{ plan: { index: unknown; kind: string; returned: number } }>('explain', {
      collection: 'users',
      filter: { age: { $gt: 30 } },
    });
    expect(res.plan.index).toBe('age');
    expect(res.plan.kind).toBe('range');
    expect(res.plan.returned).toBe(2);
  });

  it('aggregate groups and summarizes in the engine', async () => {
    await connect({ schema });
    expect(
      await ok('aggregate', {
        collection: 'users',
        filter: { age: { $gte: 18 } },
        groupBy: 'role',
        count: true,
        avg: 'age',
        max: ['age', 'name'],
        sort: [{ key: 'avg.age', direction: 'desc' }],
      }),
    ).toEqual({
      collection: 'users',
      rows: [
        { role: 'user', count: 2, avg: { age: 38.5 }, max: { age: 52, name: 'dee' } },
        { role: 'admin', count: 2, avg: { age: 32.5 }, max: { age: 36, name: 'eve' } },
      ],
      returned: 2,
      truncated: false,
    });
    const capped = await ok<{ rows: unknown[]; truncated: boolean; note?: string }>('aggregate', {
      collection: 'users',
      groupBy: 'name',
      limit: 2,
    });
    expect(capped.rows).toEqual([{ name: 'ada' }, { name: 'bob' }]);
    expect(capped.truncated).toBe(true);
    expect(capped.note).toMatch(/More than 2 groups/);
    expect(await fails('aggregate', { collection: 'users', sum: 'name' })).toMatch(
      /^\[schema\].*number field/,
    );
  });

  it('describe_schema returns fields, constraints and indexes', async () => {
    await connect({ schema });
    const res = await ok<{
      schema: boolean;
      collections: Record<
        string,
        { idField: string; fields: Record<string, unknown>[]; indexes: unknown[] }
      >;
    }>('describe_schema', { collection: 'users' });
    expect(res.schema).toBe(true);
    expect(Object.keys(res.collections)).toEqual(['users']);
    const users = res.collections.users!;
    expect(users.idField).toBe('id');
    expect(users.fields).toContainEqual({ name: 'age', type: 'number', int: true, min: 0 });
    expect(users.fields).toContainEqual({
      name: 'role',
      type: 'enum',
      variants: ['admin', 'user'],
    });
    expect(users.fields).toContainEqual({
      name: 'tags',
      type: 'array',
      optional: true,
      items: { type: 'string' },
    });
    expect(users.indexes).toEqual([
      { field: 'age', unique: false },
      { field: 'name', unique: true },
    ]);
  });

  it('returns invalid input as tool errors without crashing the server', async () => {
    await connect({ schema });
    expect(await fails('find', { collection: 'users', limit: -1 })).toMatch(/limit/);
    expect(await fails('find', { collection: 'users', filter: { age: { $foo: 1 } } })).toMatch(
      /\[invalid_arg\].*\$foo/,
    );
    expect(await fails('count', { collection: 'nope' })).toMatch(/\[invalid_arg\].*nope/);
    expect(await fails('find', { collection: 'users', sort: [{ field: 'nope' }] })).toMatch(
      /\[schema\]/,
    );
    // Still serving after the errors.
    expect(await ok('count', { collection: 'users' })).toMatchObject({ count: 5 });
  });
});

describe('write access', () => {
  beforeEach(seed);

  it('adds insert, update and delete', async () => {
    await connect({ schema, write: true });
    expect(await toolNames()).toEqual([
      'aggregate',
      'count',
      'delete',
      'describe_schema',
      'explain',
      'find',
      'insert',
      'list_collections',
      'update',
    ]);
    const { tools } = await client!.listTools();
    const del = tools.find((t) => t.name === 'delete');
    expect(del?.annotations?.destructiveHint).toBe(true);
  });

  it('inserts, updates with operators and deletes by filter', async () => {
    await connect({ schema, write: true });
    expect(
      await ok('insert', {
        collection: 'users',
        documents: [
          { id: 'u6', name: 'fay', age: 40, role: 'user' },
          { id: 'u7', name: 'gus', age: 41, role: 'user' },
        ],
      }),
    ).toEqual({ collection: 'users', inserted: 2 });

    expect(
      await ok('update', {
        collection: 'users',
        filter: { role: 'admin' },
        update: { $inc: { age: 1 }, $push: { tags: 'lead' } },
      }),
    ).toEqual({ collection: 'users', matched: 2 });
    const ada = await ok<{ documents: { age: number; tags: string[] }[] }>('find', {
      collection: 'users',
      filter: { name: 'ada' },
    });
    expect(ada.documents[0]).toMatchObject({ age: 37, tags: ['math', 'lead'] });

    expect(await ok('delete', { collection: 'users', filter: { age: { $lt: 18 } } })).toEqual({
      collection: 'users',
      deleted: 1,
    });
    expect(await ok('count', { collection: 'users' })).toMatchObject({ count: 6 });
  });

  it('insert is atomic: one invalid document writes nothing', async () => {
    await connect({ schema, write: true });
    const text = await fails('insert', {
      collection: 'users',
      documents: [
        { id: 'u8', name: 'hal', age: 30, role: 'user' },
        { id: 'u9', name: 'ida', age: -3, role: 'user' },
      ],
    });
    expect(text).toMatch(/^\[schema\]/);
    expect(await ok('count', { collection: 'users' })).toMatchObject({ count: 5 });
  });

  it('refuses delete and update without a filter unless all: true is passed', async () => {
    await connect({ schema, write: true });
    expect(await fails('delete', { collection: 'users' })).toMatch(/\[invalid_arg\].*all: true/);
    expect(await fails('delete', { collection: 'users', filter: {} })).toMatch(/all: true/);
    expect(
      await fails('update', { collection: 'users', update: { $set: { role: 'user' } } }),
    ).toMatch(/all: true/);
    expect(await ok('count', { collection: 'users', filter: { role: 'admin' } })).toMatchObject({
      count: 2,
    });

    expect(
      await ok('update', { collection: 'users', update: { $inc: { age: 1 } }, all: true }),
    ).toMatchObject({ matched: 5 });
    expect(await ok('delete', { collection: 'users', all: true })).toMatchObject({ deleted: 5 });
  });

  it('a unique-index conflict surfaces as a conflict tool error', async () => {
    await connect({ schema, write: true });
    const text = await fails('insert', {
      collection: 'users',
      documents: [{ name: 'ada', age: 1, role: 'user' }],
    });
    expect(text).toMatch(/^\[conflict\]/);
  });
});

describe('without a schema', () => {
  beforeEach(seed);

  it('serves raw documents read-only, without explain', async () => {
    await connect();
    expect(await toolNames()).toEqual(['count', 'describe_schema', 'find', 'list_collections']);
    const cols = await ok<{ collections: { name: string; documents: number }[] }>(
      'list_collections',
    );
    expect(cols.collections).toEqual([{ name: 'users', documents: 5 }]);
  });

  it('find and count evaluate filters and sort in the server', async () => {
    await connect();
    const res = await ok<{ documents: { name: string }[]; truncated: boolean }>('find', {
      collection: 'users',
      filter: { $or: [{ role: 'admin' }, { tags: { $contains: 'art' } }] },
      sort: [{ field: 'age', direction: 'asc' }],
    });
    expect(res.documents.map((d) => d.name)).toEqual(['cy', 'eve', 'ada']);
    expect(res.truncated).toBe(false);
    expect(await ok('count', { collection: 'users', filter: { age: { $lt: 30 } } })).toEqual({
      collection: 'users',
      count: 3,
    });
    expect(await fails('find', { collection: 'users', filter: { age: { $foo: 1 } } })).toMatch(
      /\[invalid_arg\]/,
    );
  });

  it('pages raw matches in key order, skipping non-documents and stopping after lookahead', async () => {
    const db = await open(dbPath, { schema });
    await db.posts.insertMany(
      Array.from({ length: 300 }, (_, i) => ({
        id: String(i).padStart(3, '0'),
        title: i === 299 ? 'z' : i % 60 === 0 ? 'hit' : 'miss',
      })),
    );
    db.close();
    const raw = await open(dbPath);
    for (const text of ['not JSON', '[]', 'null']) {
      await raw.put('posts', Buffer.from('!' + text), Buffer.from(text));
    }
    raw.close();

    await connect();
    const reads = vi.spyOn(Database.prototype, 'listCollection');
    const query = { collection: 'posts', filter: { title: 'hit' }, offset: 2, limit: 1 };
    expect(await ok('find', query)).toMatchObject({
      documents: [{ id: '120' }],
      truncated: true,
      nextOffset: 3,
    });
    expect(reads.mock.calls).toEqual([
      ['posts', { limit: 128 }],
      ['posts', { limit: 128, after: Buffer.from('124') }],
    ]);
    expect(await ok('find', { ...query, offset: 4 })).toMatchObject({
      documents: [{ id: '240' }],
      truncated: false,
    });
    expect(await ok('find', { ...query, offset: 5 })).toMatchObject({
      documents: [],
      truncated: false,
    });
    expect(await ok('count', { collection: 'posts' })).toEqual({ collection: 'posts', count: 300 });
    expect(await ok('count', { collection: 'posts', filter: query.filter })).toMatchObject({
      count: 5,
    });
    expect(
      await ok('find', {
        collection: 'posts',
        sort: [{ field: 'title', direction: 'desc' }],
        limit: 2,
      }),
    ).toMatchObject({ documents: [{ id: '299' }, { id: '001' }] });
  });

  it('does not count a repeated batch from a legacy one-argument listCollection', async () => {
    await connect();
    const batch = Array.from({ length: 128 }, (_, i) => ({
      key: Buffer.from([i]),
      value: Buffer.from('{}'),
    }));
    const reads = vi
      .spyOn(Database.prototype, 'listCollection')
      .mockResolvedValueOnce(batch)
      .mockResolvedValueOnce(batch)
      .mockRejectedValue(new Error('cursor did not advance'));
    expect(await ok('count', { collection: 'users' })).toEqual({ collection: 'users', count: 128 });
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it('describe_schema samples field names and types', async () => {
    await connect();
    const res = await ok<{
      schema: boolean;
      note: string;
      collections: Record<
        string,
        { sampled: number; fields: Record<string, { types: string[]; seenIn: number }> }
      >;
    }>('describe_schema', {});
    expect(res.schema).toBe(false);
    expect(res.note).toMatch(/no schema/i);
    const users = res.collections.users!;
    expect(users.sampled).toBe(5);
    expect(users.fields.age).toEqual({ types: ['number'], seenIn: 5 });
    expect(users.fields.tags).toEqual({ types: ['array'], seenIn: 2 });
  });

  it('describe_schema treats a stored "__proto__" key as a plain field name', async () => {
    const raw = await open(dbPath);
    await raw.put(
      'users',
      Buffer.from('evil'),
      Buffer.from('{"__proto__":{"polluted":1},"constructor":"x","name":"mallory"}'),
    );
    raw.close();
    await connect();
    const res = await ok<{
      collections: Record<string, { fields: Record<string, { types: string[]; seenIn: number }> }>;
    }>('describe_schema', { collection: 'users' });
    expect(({} as Record<string, unknown>).seenIn).toBeUndefined();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    const fields = res.collections.users!.fields;
    expect(Object.hasOwn(fields, '__proto__')).toBe(true);
    expect(fields['__proto__']).toEqual({ types: ['object'], seenIn: 1 });
    expect(fields.constructor).toEqual({ types: ['string'], seenIn: 1 });
    expect(fields.name).toEqual({ types: ['string'], seenIn: 6 });
  });

  it('refuses write access without a schema', async () => {
    const err: unknown = await createNookMcpServer({ path: dbPath, write: true }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(NookInvalidArgError);
    expect(String(err)).toMatch(/write access needs the app schema/);
  });
});

it('reads an encrypted raw collection once, in document key order', async () => {
  const key = Buffer.alloc(32, 43);
  const db = await open(dbPath, { encryption: { key } });
  await db.put('notes', Buffer.from('b'), Buffer.from('{"n":2}'));
  await db.put('notes', Buffer.from('a'), Buffer.from('{"n":1}'));
  db.close();
  await connect({ encryptionKey: key });
  const reads = vi.spyOn(Database.prototype, 'listCollection');
  expect(await ok('find', { collection: 'notes', limit: 1 })).toMatchObject({
    documents: [{ n: 1 }],
    truncated: true,
  });
  expect(reads.mock.calls).toEqual([['notes']]);
});

describe('opening', () => {
  it('refuses a path that does not exist and does not create it', async () => {
    const missing = join(dir, 'missing.db');
    await expect(createNookMcpServer({ path: missing })).rejects.toThrow(/not found/);
    expect(existsSync(missing)).toBe(false);
  });

  it('gives a clear error when another process holds the file', async () => {
    await seed();
    const app = await open(dbPath, { schema });
    try {
      const err: unknown = await createNookMcpServer({ path: dbPath, schema }).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(NookStorageError);
      expect(String(err)).toMatch(/in use by another process/);
    } finally {
      app.close();
    }
  });

  it('rejects an out-of-range maxResults', async () => {
    await seed();
    await expect(createNookMcpServer({ path: dbPath, maxResults: 0 })).rejects.toThrow(
      /maxResults/,
    );
  });
});
