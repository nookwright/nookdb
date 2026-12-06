import { describe, expect, expectTypeOf, it, vi } from 'vitest';

import { open } from '../index.js';
import { s } from '../schema/s.js';
import { NookConflictError, NookInvalidArgError, NookSchemaError } from '../errors.js';
import { serializeUpdate, type UpdateOps, type UpsertResult } from '../collection.js';

const schema = {
  users: s
    .collection({
      id: s.id(),
      email: s.string().email(),
      role: s.enum(['admin', 'user'] as const),
      age: s.number().int().min(0).optional(),
      tags: s.array(s.string()).optional(),
      nick: s.string().nullable(),
    })
    .uniqueIndex('email')
    .index('role'),
};

type User = (typeof schema)['users']['$type'];

async function withDb(
  fn: (db: Awaited<ReturnType<typeof open<typeof schema>>>) => Promise<void>,
): Promise<void> {
  const db = await open(':memory:', { schema });
  try {
    await fn(db);
  } finally {
    db.close();
  }
}

describe('update operators', () => {
  it('applies $set, $unset, $inc, $push and $pull to every match', async () => {
    await withDb(async (db) => {
      await db.users.insert({
        id: 'a',
        email: 'a@x',
        role: 'user',
        age: 1,
        tags: ['t', 'u'],
        nick: null,
      });
      await db.users.insert({ id: 'b', email: 'b@x', role: 'user', nick: 'bee' });
      await db.users.insert({ id: 'c', email: 'c@x', role: 'admin', nick: null });

      expect(
        await db.users.update({ role: 'user' }, { $inc: { age: 5 }, $push: { tags: 'new' } }),
      ).toBe(2);
      expect(
        await db.users.update({ id: 'a' }, { $pull: { tags: 't' }, $unset: { age: true } }),
      ).toBe(1);
      expect(
        await db.users.update(
          { id: 'b' },
          { $set: { nick: null }, $push: { tags: { $each: ['p', 'q'] } } },
        ),
      ).toBe(1);

      expect(await db.users.findOne({ id: 'a' })).toEqual({
        id: 'a',
        email: 'a@x',
        role: 'user',
        tags: ['u', 'new'],
        nick: null,
      });
      expect(await db.users.findOne({ id: 'b' })).toEqual({
        id: 'b',
        email: 'b@x',
        role: 'user',
        age: 5,
        tags: ['new', 'p', 'q'],
        nick: null,
      });
      expect(await db.users.findOne({ id: 'c' })).toEqual({
        id: 'c',
        email: 'c@x',
        role: 'admin',
        nick: null,
      });
    });
  });

  it('treats a plain patch as $set and undefined values as $unset', async () => {
    await withDb(async (db) => {
      await db.users.insert({ id: 'a', email: 'a@x', role: 'user', age: 3, nick: null });
      expect(await db.users.update({ id: 'a' }, { role: 'admin', age: undefined })).toBe(1);
      expect(await db.users.findOne({ id: 'a' })).toEqual({
        id: 'a',
        email: 'a@x',
        role: 'admin',
        nick: null,
      });
    });
  });

  it('keeps indexes in step: old values stop matching, new ones match', async () => {
    await withDb(async (db) => {
      await db.users.insert({ id: 'a', email: 'a@x', role: 'user', nick: null });
      await db.users.update({ id: 'a' }, { email: 'z@x', role: 'admin' });
      expect(await db.users.find({ email: 'a@x' })).toEqual([]);
      expect(await db.users.find({ role: 'user' })).toEqual([]);
      expect((await db.users.find({ email: 'z@x' })).map((u) => u.id)).toEqual(['a']);
      expect((await db.users.find({ role: 'admin' })).map((u) => u.id)).toEqual(['a']);
      // The old unique value is free again.
      await db.users.insert({ id: 'b', email: 'a@x', role: 'user', nick: null });
    });
  });

  it('rejects the whole update when any result is invalid or conflicts', async () => {
    await withDb(async (db) => {
      await db.users.insert({ id: 'a', email: 'a@x', role: 'user', age: 5, nick: null });
      await db.users.insert({ id: 'b', email: 'b@x', role: 'user', age: 1, nick: null });
      const before = await db.users.find();

      await expect(db.users.update({ role: 'user' }, { $inc: { age: -3 } })).rejects.toBeInstanceOf(
        NookSchemaError,
      );
      await expect(db.users.update({ role: 'user' }, { email: 'same@x' })).rejects.toBeInstanceOf(
        NookConflictError,
      );
      await expect(db.users.update({ id: 'a' }, { id: 'zzz' })).rejects.toBeInstanceOf(
        NookSchemaError,
      );
      expect(await db.users.find()).toEqual(before);
    });
  });

  it('rejects malformed updates with NookInvalidArgError', async () => {
    await withDb(async (db) => {
      await db.users.insert({ id: 'a', email: 'a@x', role: 'user', nick: null });
      const bad = [
        { $set: { role: 'admin' }, nick: 'x' },
        { $rename: { nick: 'n' } },
        { $set: { 'meta.city': 'x' } },
        { $inc: { role: 1 } },
      ];
      for (const ops of bad) {
        await expect(db.users.update({}, ops as never)).rejects.toBeInstanceOf(NookInvalidArgError);
      }
    });
  });

  it('live queries see an update', async () => {
    await withDb(async (db) => {
      await db.users.insert({ id: 'a', email: 'a@x', role: 'user', nick: null });
      const lq = db.users.live({ role: 'admin' });
      const sizes: number[] = [];
      const off = lq.subscribe((v) => sizes.push(v.length));
      await vi.waitFor(() => expect(sizes.at(-1)).toBe(0));
      await db.users.update({ id: 'a' }, { role: 'admin' });
      await vi.waitFor(() => expect(sizes.at(-1)).toBe(1));
      off();
      lq.dispose();
    });
  });

  it('type-checks operators against the document type', () => {
    expectTypeOf<{ $inc: { age: number } }>().toMatchTypeOf<UpdateOps<User>>();
    expectTypeOf<{ $push: { tags: string } }>().toMatchTypeOf<UpdateOps<User>>();
    expectTypeOf<{ $push: { tags: { $each: string[] } } }>().toMatchTypeOf<UpdateOps<User>>();
    expectTypeOf<{ $pull: { tags: string } }>().toMatchTypeOf<UpdateOps<User>>();
    expectTypeOf<{ $unset: { age: true } }>().toMatchTypeOf<UpdateOps<User>>();
    expectTypeOf<{ $set: { role: 'admin' } }>().toMatchTypeOf<UpdateOps<User>>();
    expectTypeOf<{ role: 'admin'; age: undefined }>().toMatchTypeOf<UpdateOps<User>>();

    // $inc only on number fields, $push/$pull only on array fields,
    // $unset only on optional fields, no mixing of forms.
    expectTypeOf<{ $inc: { email: number } }>().not.toMatchTypeOf<UpdateOps<User>>();
    expectTypeOf<{ $push: { email: string } }>().not.toMatchTypeOf<UpdateOps<User>>();
    expectTypeOf<{ $push: { tags: number } }>().not.toMatchTypeOf<UpdateOps<User>>();
    expectTypeOf<{ $pull: { role: 'user' } }>().not.toMatchTypeOf<UpdateOps<User>>();
    expectTypeOf<{ $unset: { email: true } }>().not.toMatchTypeOf<UpdateOps<User>>();
    expectTypeOf<{ $set: { role: 'boss' } }>().not.toMatchTypeOf<UpdateOps<User>>();
    expectTypeOf<{ $set: { role: 'admin' }; age: number }>().not.toMatchTypeOf<UpdateOps<User>>();
    expectTypeOf<{ email: undefined }>().not.toMatchTypeOf<UpdateOps<User>>();

    expectTypeOf<
      Awaited<ReturnType<typeof open<typeof schema>>>['users']['upsert']
    >().returns.resolves.toEqualTypeOf<UpsertResult>();
  });
});

describe('serializeUpdate', () => {
  it('passes operators through and splits a plain patch into $set / $unset', () => {
    expect(serializeUpdate({ $inc: { age: 1 } })).toBe('{"$inc":{"age":1}}');
    expect(serializeUpdate({ role: 'admin' })).toBe('{"role":"admin"}');
    expect(serializeUpdate({ role: 'admin', age: undefined })).toBe(
      '{"$set":{"role":"admin"},"$unset":{"age":true}}',
    );
  });
});

describe('upsert', () => {
  it('inserts when the id is new and replaces the whole document otherwise', async () => {
    await withDb(async (db) => {
      expect(
        await db.users.upsert({ id: 'a', email: 'a@x', role: 'user', age: 1, nick: null }),
      ).toBe('inserted');
      expect(await db.users.upsert({ id: 'a', email: 'b@x', role: 'admin', nick: 'n' })).toBe(
        'replaced',
      );
      expect(await db.users.find()).toEqual([{ id: 'a', email: 'b@x', role: 'admin', nick: 'n' }]);
      expect(await db.users.find({ email: 'a@x' })).toEqual([]);
      // Without an id, a fresh one is generated: always an insert.
      expect(await db.users.upsert({ email: 'c@x', role: 'user', nick: null })).toBe('inserted');
      expect(await db.users.count()).toBe(2);
    });
  });

  it('rejects invalid documents and unique conflicts', async () => {
    await withDb(async (db) => {
      await db.users.insert({ id: 'a', email: 'a@x', role: 'user', nick: null });
      await db.users.insert({ id: 'b', email: 'b@x', role: 'user', nick: null });
      await expect(
        db.users.upsert({ id: 'a', email: 'nope', role: 'user', nick: null }),
      ).rejects.toBeInstanceOf(NookSchemaError);
      await expect(
        db.users.upsert({ id: 'a', email: 'b@x', role: 'user', nick: null }),
      ).rejects.toBeInstanceOf(NookConflictError);
      expect((await db.users.findOne({ id: 'a' }))?.email).toBe('a@x');
    });
  });
});

describe('update and upsert inside a transaction', () => {
  it('see the transaction’s earlier writes and commit atomically', async () => {
    await withDb(async (db) => {
      const result = await db.transaction(async (tx) => {
        await tx.users.insert({ id: 'a', email: 'a@x', role: 'user', age: 1, nick: null });
        const updated = await tx.users.update({ role: 'user' }, { $inc: { age: 1 } });
        const upserted = await tx.users.upsert({
          id: 'a',
          email: 'a@x',
          role: 'admin',
          age: 9,
          nick: null,
        });
        const fresh = await tx.users.upsert({ id: 'b', email: 'b@x', role: 'user', nick: null });
        const seen = await tx.users.findOne({ id: 'a' });
        return { updated, upserted, fresh, seen };
      });
      expect(result.updated).toBe(1);
      expect(result.upserted).toBe('replaced');
      expect(result.fresh).toBe('inserted');
      expect(result.seen?.age).toBe(9);
      expect(await db.users.count()).toBe(2);
    });
  });

  it('roll back with the transaction', async () => {
    await withDb(async (db) => {
      await db.users.insert({ id: 'a', email: 'a@x', role: 'user', age: 1, nick: null });
      await expect(
        db.transaction(async (tx) => {
          await tx.users.update({ id: 'a' }, { $inc: { age: 1 } });
          await tx.users.upsert({ id: 'b', email: 'b@x', role: 'user', nick: null });
          throw new Error('abort');
        }),
      ).rejects.toThrow('abort');
      expect(await db.users.find()).toEqual([
        { id: 'a', email: 'a@x', role: 'user', age: 1, nick: null },
      ]);
    });
  });

  it('a failing tx update is dropped from the buffer so the rest can commit', async () => {
    await withDb(async (db) => {
      await db.users.insert({ id: 'a', email: 'a@x', role: 'user', nick: null });
      await db.transaction(async (tx) => {
        await tx.users.insert({ id: 'b', email: 'b@x', role: 'user', nick: null });
        await expect(tx.users.update({ id: 'b' }, { email: 'a@x' })).rejects.toBeInstanceOf(
          NookConflictError,
        );
        await tx.users.update({ id: 'b' }, { role: 'admin' });
      });
      expect((await db.users.findOne({ id: 'b' }))?.role).toBe('admin');
    });
  });
});
