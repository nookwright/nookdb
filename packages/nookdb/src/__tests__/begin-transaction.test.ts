import { describe, expect, it } from 'vitest';

import { beginTransaction, open } from '../index.js';
import { s } from '../schema/s.js';
import { NookInvalidArgError, NookTransactionError } from '../errors.js';

const schema = {
  notes: s.collection({ id: s.id(), title: s.string() }),
};

async function memoryDb(options: { undo?: boolean } = {}) {
  return open(':memory:', { schema, ...options });
}

describe('beginTransaction', () => {
  it('commits the operations of an open transaction in one step', async () => {
    const db = await memoryDb();
    try {
      const t = await beginTransaction(db);
      await t.tx.notes.insert({ id: 'a', title: 'one' });
      await t.tx.notes.insert({ id: 'b', title: 'two' });
      // Read-your-writes inside, nothing visible outside before commit.
      expect(await t.tx.notes.count()).toBe(2);
      expect(await db.notes.count()).toBe(0);
      await t.commit();
      expect(await db.notes.count()).toBe(2);
    } finally {
      db.close();
    }
  });

  it('discards everything on rollback', async () => {
    const db = await memoryDb();
    try {
      const t = await beginTransaction(db);
      await t.tx.notes.insert({ id: 'a', title: 'one' });
      await t.rollback();
      expect(await db.notes.count()).toBe(0);
    } finally {
      db.close();
    }
  });

  it('allows several open transactions at once, unlike nested db.transaction', async () => {
    const db = await memoryDb();
    try {
      const first = await beginTransaction(db);
      const second = await beginTransaction(db);
      await first.tx.notes.insert({ id: 'a', title: 'one' });
      await second.tx.notes.insert({ id: 'b', title: 'two' });
      // Neither sees the other's uncommitted write.
      expect(await first.tx.notes.findOne({ id: 'b' })).toBeNull();
      await second.commit();
      // The open transaction keeps seeing other writers' commits.
      expect(await first.tx.notes.count()).toBe(2);
      await first.commit();
      expect(await db.notes.count()).toBe(2);
    } finally {
      db.close();
    }
  });

  it('does not block other writers while it is open', async () => {
    const db = await memoryDb();
    try {
      const t = await beginTransaction(db);
      await t.tx.notes.insert({ id: 'a', title: 'one' });
      await db.notes.insert({ id: 'outside', title: 'x' });
      await db.transaction(async (tx) => {
        await tx.notes.insert({ id: 'other-tx', title: 'y' });
      });
      await t.commit();
      expect(await db.notes.count()).toBe(3);
    } finally {
      db.close();
    }
  });

  it('is one undo step, and none with undoable: false', async () => {
    const db = await memoryDb({ undo: true });
    try {
      const t = await beginTransaction(db);
      await t.tx.notes.insert({ id: 'a', title: 'one' });
      await t.tx.notes.insert({ id: 'b', title: 'two' });
      await t.commit();
      expect(db.canUndo).toBe(true);
      expect(await db.undo()).toBe(true);
      expect(await db.notes.count()).toBe(0);
      expect(db.canUndo).toBe(false);

      const quiet = await beginTransaction(db, { undoable: false });
      await quiet.tx.notes.insert({ id: 'c', title: 'three' });
      await quiet.commit();
      expect(await db.notes.count()).toBe(1);
      expect(db.canUndo).toBe(false);
    } finally {
      db.close();
    }
  });

  it('refuses a second commit; a later rollback is a no-op', async () => {
    const db = await memoryDb();
    try {
      const t = await beginTransaction(db);
      await t.tx.notes.insert({ id: 'a', title: 'one' });
      await t.commit();
      await expect(t.commit()).rejects.toBeInstanceOf(NookTransactionError);
      await expect(t.rollback()).resolves.toBeUndefined();
      expect(await db.notes.count()).toBe(1);
    } finally {
      db.close();
    }
  });

  it('rejects operations after the transaction ended', async () => {
    const db = await memoryDb();
    try {
      const t = await beginTransaction(db);
      await t.rollback();
      await expect(t.tx.notes.insert({ id: 'a', title: 'one' })).rejects.toBeInstanceOf(
        NookTransactionError,
      );
    } finally {
      db.close();
    }
  });

  it('rejects something that is not a database handle', async () => {
    await expect(beginTransaction({} as never)).rejects.toBeInstanceOf(NookInvalidArgError);
  });
});
