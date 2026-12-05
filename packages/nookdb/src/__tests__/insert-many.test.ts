import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { open, type SchemaDatabase } from '../index.js';
import { s } from '../schema/s.js';
import {
  NookConflictError,
  type NookError,
  NookInvalidArgError,
  NookSchemaError,
} from '../errors.js';

const schema = {
  users: s
    .collection({
      id: s.id(),
      email: s.string().email(),
      role: s.enum(['admin', 'user'] as const).default('user'),
    })
    .uniqueIndex('email')
    .index('role'),
};

let cleanup: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanup.splice(0)) c();
});

async function freshDb(): Promise<SchemaDatabase<typeof schema>> {
  const dir = mkdtempSync(join(tmpdir(), 'nookdb-many-'));
  const db = await open(join(dir, 'app.db'), { schema });
  cleanup.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return db;
}

describe('collection.insertMany', () => {
  it('inserts every document, fills defaults and returns the ids in order', async () => {
    const db = await freshDb();
    const ids = await db.users.insertMany([
      { id: 'a', email: 'a@x.io' },
      { email: 'b@x.io', role: 'admin' },
    ]);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe('a');
    expect(ids[1]).toMatch(/^[0-9a-f-]{36}$/);
    const b = await db.users.findOne({ id: ids[1] });
    expect(b).toEqual({ id: ids[1], email: 'b@x.io', role: 'admin' });
    expect((await db.users.findOne({ id: 'a' }))?.role).toBe('user');
    expect(await db.users.count({ role: 'user' })).toBe(1);
  });

  it('an empty batch inserts nothing and returns []', async () => {
    const db = await freshDb();
    expect(await db.users.insertMany([])).toEqual([]);
    expect(await db.users.count()).toBe(0);
  });

  it('a duplicate id rejects the whole batch with the failing index', async () => {
    const db = await freshDb();
    await db.users.insert({ id: 'taken', email: 't@x.io' });
    const err: unknown = await db.users
      .insertMany([
        { id: 'a', email: 'a@x.io' },
        { id: 'b', email: 'b@x.io' },
        { id: 'taken', email: 'c@x.io' },
      ])
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NookConflictError);
    expect((err as NookError).index).toBe(2);
    expect((err as NookError).message).toContain('document 2: ');
    expect(await db.users.count()).toBe(1);
  });

  it('an invalid document rejects the batch with NookSchemaError and its index', async () => {
    const db = await freshDb();
    const err: unknown = await db.users
      .insertMany([{ email: 'ok@x.io' }, { email: 'not-an-email' }])
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NookSchemaError);
    expect((err as NookError).index).toBe(1);
    expect(await db.users.count()).toBe(0);
  });

  it('a unique value repeated inside the batch is a conflict at the second copy', async () => {
    const db = await freshDb();
    const err: unknown = await db.users
      .insertMany([{ email: 'same@x.io' }, { email: 'same@x.io' }])
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NookConflictError);
    expect((err as NookError).index).toBe(1);
  });

  it('rejects a non-array argument with NookInvalidArgError', async () => {
    const db = await freshDb();
    await expect(
      db.users.insertMany({ email: 'a@x.io' } as unknown as { email: string }[]),
    ).rejects.toThrow(NookInvalidArgError);
  });

  it('a live query emits once for the whole batch', async () => {
    const db = await freshDb();
    const lq = db.users.live();
    await lq.ready();
    const seen: number[] = [];
    const off = lq.subscribe((docs) => seen.push(docs.length));
    await db.users.insertMany(
      Array.from({ length: 25 }, (_, i) => ({ email: `u${String(i)}@x.io` })),
    );
    await new Promise((r) => setTimeout(r, 100));
    off();
    lq.dispose();
    // The initial snapshot, then one emission carrying all 25 documents.
    expect(seen).toEqual([0, 25]);
  });
});

describe('tx.collection.insertMany', () => {
  it('inserts inside the transaction; reads in the transaction see the batch', async () => {
    const db = await freshDb();
    const ids = await db.transaction(async (tx) => {
      const ids = await tx.users.insertMany([{ email: 'a@x.io' }, { email: 'b@x.io' }]);
      expect(await tx.users.count()).toBe(2);
      return ids;
    });
    expect(ids).toHaveLength(2);
    expect((await db.users.find()).map((u) => u.id).sort()).toEqual([...ids].sort());
  });

  it('a failed batch is not kept once its error is caught', async () => {
    const db = await freshDb();
    await db.transaction(async (tx) => {
      await tx.users.insert({ id: 'a', email: 'a@x.io' });
      const err: unknown = await tx.users
        .insertMany([{ id: 'b', email: 'b@x.io' }, { id: 'a', email: 'c@x.io' }])
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NookConflictError);
      expect((err as NookError).index).toBe(1);
      expect(await tx.users.count()).toBe(1);
    });
    expect((await db.users.find()).map((u) => u.id)).toEqual(['a']);
  });

  it('rolls back with the rest of the transaction', async () => {
    const db = await freshDb();
    await expect(
      db.transaction(async (tx) => {
        await tx.users.insertMany([{ email: 'a@x.io' }, { email: 'b@x.io' }]);
        throw new Error('abort');
      }),
    ).rejects.toThrow('abort');
    expect(await db.users.count()).toBe(0);
  });
});
