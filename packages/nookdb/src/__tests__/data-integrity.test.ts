import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { open } from '../index.js';
import { s } from '../schema/s.js';
import { NookConflictError, NookInvalidArgError } from '../errors.js';

const schema = {
  users: s.collection({
    id: s.id(),
    name: s.string(),
    email: s.string().email(),
  }).uniqueIndex('email'),
};

function freshDb(): { path: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'nookdb-integrity-'));
  return { path: join(dir, 'app.db'), dir };
}

describe('insert of an existing id', () => {
  it('rejects with NookConflictError and keeps the original document', async () => {
    const { path, dir } = freshDb();
    const db = await open(path, { schema });
    try {
      await db.users.insert({ id: 'u1', name: 'Ali', email: 'ali@x.io' });
      await expect(
        db.users.insert({ id: 'u1', name: 'Veli', email: 'veli@x.io' }),
      ).rejects.toThrow(NookConflictError);
      expect(await db.users.find()).toEqual([{ id: 'u1', name: 'Ali', email: 'ali@x.io' }]);
      // The rejected document's unique email was never claimed.
      await db.users.insert({ id: 'u2', name: 'Veli', email: 'veli@x.io' });
      expect(await db.users.count()).toBe(2);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('update still replaces the document in place', async () => {
    const { path, dir } = freshDb();
    const db = await open(path, { schema });
    try {
      await db.users.insert({ id: 'u1', name: 'Ali', email: 'ali@x.io' });
      expect(await db.users.update({ id: 'u1' }, { name: 'Ali K.' })).toBe(1);
      expect(await db.users.findOne({ email: 'ali@x.io' })).toEqual({
        id: 'u1',
        name: 'Ali K.',
        email: 'ali@x.io',
      });
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('filter operators', () => {
  it('an unsupported operator rejects with NookInvalidArgError', async () => {
    const { path, dir } = freshDb();
    const db = await open(path, { schema });
    try {
      await db.users.insert({ id: 'u1', name: 'Ali', email: 'ali@x.io' });
      await expect(db.users.find({ name: { $regex: 'a' } })).rejects.toThrow(
        NookInvalidArgError,
      );
      await expect(db.users.find({ name: { $regex: 'a' } })).rejects.toThrow(/\$regex/);
      await expect(db.users.count({ name: { $in: 'Ali' } })).rejects.toThrow(
        NookInvalidArgError,
      );
      await expect(db.users.delete({ name: { $like: 'A%' } })).rejects.toThrow(
        NookInvalidArgError,
      );
      await expect(
        db.transaction(async (tx) => {
          await tx.users.find({ name: { $regex: 'a' } });
        }),
      ).rejects.toThrow(NookInvalidArgError);
      expect(await db.users.count()).toBe(1);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('bulk update', () => {
  it('updating 1000 documents scales linearly', async () => {
    const { path, dir } = freshDb();
    const db = await open(path, { schema });
    try {
      await db.transaction(async (tx) => {
        for (let i = 0; i < 1000; i++) {
          await tx.users.insert({ id: `u${i}`, name: 'old', email: `u${i}@x.io` });
        }
      });
      const started = performance.now();
      expect(await db.users.update({ name: 'old' }, { name: 'new' })).toBe(1000);
      // Generous bound: a per-document replay of the whole buffer took
      // minutes here; the linear path takes well under a second.
      expect(performance.now() - started).toBeLessThan(10_000);
      expect(await db.users.count({ name: 'new' })).toBe(1000);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('a failed delete inside a transaction', () => {
  it('is not kept in the transaction once its error is caught', async () => {
    const { path, dir } = freshDb();
    const db = await open(path, { schema });
    try {
      await db.transaction(async (tx) => {
        await tx.users.insert({ id: 'a', name: 'A', email: 'a@x.io' });
        await expect(tx.users.delete({ name: { $regex: 'A' } })).rejects.toThrow(
          NookInvalidArgError,
        );
        await tx.users.insert({ id: 'b', name: 'B', email: 'b@x.io' });
        expect(await tx.users.count()).toBe(2);
      });
      const ids = (await db.users.find()).map((u) => u.id).sort();
      expect(ids).toEqual(['a', 'b']);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
