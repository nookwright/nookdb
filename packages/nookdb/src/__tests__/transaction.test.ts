import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { open } from '../index.js';
import { s } from '../schema/s.js';
import { NookConflictError, NookTransactionError } from '../errors.js';

const schema = {
  users: s.collection({
    id: s.id(),
    email: s.string().email(),
    age: s.number().int().min(0).optional(),
  }).uniqueIndex('email'),
};

// Returns both the .db file path AND the parent tmp dir, so cleanup uses
// the dir ref directly (Windows-safe — does not depend on path separator).
function freshDb(): { path: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'nookdb-tx-'));
  return { path: join(dir, 'app.db'), dir };
}

describe('db.transaction', () => {
  it('commits both inserts atomically on return', async () => {
    const { path, dir } = freshDb();
    const db = await open(path, { schema });
    try {
      await db.transaction(async (tx) => {
        await tx.users.insert({ email: 'a@b.c' });
        await tx.users.insert({ email: 'b@b.c' });
      });
      const all = await db.users.find();
      expect(all).toHaveLength(2);
      expect(all.map((u) => u.email).sort()).toEqual(['a@b.c', 'b@b.c']);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rolls back all inserts when the callback throws', async () => {
    const { path, dir } = freshDb();
    const db = await open(path, { schema });
    try {
      await db.users.insert({ email: 'pre-existing@b.c' });
      await expect(
        db.transaction(async (tx) => {
          await tx.users.insert({ email: 'tx-insert@b.c' });
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      const all = await db.users.find();
      expect(all).toHaveLength(1);
      expect(all[0]?.email).toBe('pre-existing@b.c');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects nested transactions with NookTransactionError', async () => {
    const { path, dir } = freshDb();
    const db = await open(path, { schema });
    try {
      await expect(
        db.transaction(async () => {
          await db.transaction(async () => {
            // unreachable
          });
        }),
      ).rejects.toThrow(NookTransactionError);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads inside the txn see its own uncommitted inserts', async () => {
    const { path, dir } = freshDb();
    const db = await open(path, { schema });
    try {
      await db.users.insert({ id: 'pre', email: 'pre@b.c' });
      const seen = await db.transaction(async (tx) => {
        await tx.users.insert({ id: 'a', email: 'a@b.c' });
        const all = await tx.users.find({});
        const one = await tx.users.findOne({ email: 'a@b.c' });
        const n = await tx.users.count({});
        return { ids: all.map((u) => u.id).sort(), one: one?.id, n };
      });
      expect(seen).toEqual({ ids: ['a', 'pre'], one: 'a', n: 2 });
      // Committed afterwards as usual.
      expect(await db.users.count()).toBe(2);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a rolled-back txn leaves no trace of reads that saw its writes', async () => {
    const { path, dir } = freshDb();
    const db = await open(path, { schema });
    try {
      await expect(
        db.transaction(async (tx) => {
          await tx.users.insert({ id: 'a', email: 'a@b.c' });
          expect(await tx.users.count({})).toBe(1);
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      expect(await db.users.count()).toBe(0);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('delete inside the txn returns the real count', async () => {
    const { path, dir } = freshDb();
    const db = await open(path, { schema });
    try {
      await db.users.insert({ id: 'x', email: 'x@b.c', age: 5 });
      await db.users.insert({ id: 'y', email: 'y@b.c', age: 5 });
      const counts = await db.transaction(async (tx) => {
        await tx.users.insert({ id: 'z', email: 'z@b.c', age: 5 });
        const first = await tx.users.delete({ age: 5 });
        const again = await tx.users.delete({ age: 5 });
        const none = await tx.users.delete({ id: 'missing' });
        return [first, again, none];
      });
      expect(counts).toEqual([3, 0, 0]);
      expect(await db.users.count()).toBe(0);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('two updates of one doc in a txn apply both patches and keep indexes consistent', async () => {
    const { path, dir } = freshDb();
    const db = await open(path, { schema });
    try {
      await db.users.insert({ id: 'u1', email: 'old@b.c' });
      const updated = await db.transaction(async (tx) => {
        const a = await tx.users.update({ id: 'u1' }, { age: 30 });
        const b = await tx.users.update({ id: 'u1' }, { email: 'new@b.c' });
        return a + b;
      });
      expect(updated).toBe(2);
      const all = await db.users.find();
      expect(all).toEqual([{ id: 'u1', email: 'new@b.c', age: 30 }]);
      const byEmail = await db.users.find({ email: 'new@b.c' });
      expect(byEmail.map((u) => u.id)).toEqual(['u1']);
      expect(await db.users.find({ email: 'old@b.c' })).toEqual([]);
      // The old unique email is free again; the new one is taken.
      await db.users.insert({ id: 'u2', email: 'old@b.c' });
      await expect(db.users.insert({ id: 'u3', email: 'new@b.c' })).rejects.toThrow(
        NookConflictError,
      );
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('inserting an id twice inside one txn rejects with NookConflictError', async () => {
    const { path, dir } = freshDb();
    const db = await open(path, { schema });
    try {
      await expect(
        db.transaction(async (tx) => {
          await tx.users.insert({ id: 'd', email: 'd1@b.c' });
          await tx.users.insert({ id: 'd', email: 'd2@b.c' });
        }),
      ).rejects.toThrow(NookConflictError);
      expect(await db.users.count()).toBe(0);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
