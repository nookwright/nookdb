import { describe, expect, expectTypeOf, it } from 'vitest';

import { open } from '../index.js';
import { s } from '../schema/s.js';
import { NookSchemaError } from '../errors.js';
import { idFieldOf } from '../collection.js';

const schema = {
  people: s.collection({
    uid: s.id(),
    name: s.string(),
    team: s.string(),
  }),
};

describe('collections whose id field is not named `id`', () => {
  it('idFieldOf resolves the s.id() field name', () => {
    expect(idFieldOf(schema.people)).toBe('uid');
  });

  it.each([false, true])('pages by uid with encryption=%s', async (encrypted) => {
    const db = await open(':memory:', {
      schema,
      ...(encrypted ? { encryption: { key: Buffer.alloc(32, 7) } } : {}),
    });
    try {
      await db.people.insertMany(
        ['a', 'aa', 'b', 'ç'].map((uid) => ({ uid, name: uid, team: 'blue' })),
      );
      const filter = { uid: { $gt: 'a' } };
      const page = await db.people.find(filter, { limit: 2 });
      expect(page.map((p) => p.uid)).toEqual(['aa', 'b']);
      expect(await db.people.count(filter)).toBe(3);
      expect((await db.people.find({ uid: { $gt: 'b' } })).map((p) => p.uid)).toEqual(['ç']);
      if (!encrypted) {
        expect((await db.people.explain(filter, { limit: 2 })).examined).toBe(2);
      }
    } finally {
      db.close();
    }
  });

  it('update patches only the matched doc and keeps every other doc', async () => {
    const db = await open(':memory:', { schema });
    try {
      await db.people.insert({ uid: 'a', name: 'Ada', team: 'red' });
      await db.people.insert({ uid: 'b', name: 'Bob', team: 'red' });
      await db.people.insert({ uid: 'c', name: 'Cy', team: 'blue' });

      const n = await db.people.update({ name: 'Bob' }, { team: 'green' });
      expect(n).toBe(1);

      const all = await db.people.find({}, { sort: { uid: 'asc' } });
      expect(all).toEqual([
        { uid: 'a', name: 'Ada', team: 'red' },
        { uid: 'b', name: 'Bob', team: 'green' },
        { uid: 'c', name: 'Cy', team: 'blue' },
      ]);
    } finally {
      db.close();
    }
  });

  it('tx-scoped update also keeps every other doc', async () => {
    const db = await open(':memory:', { schema });
    try {
      await db.people.insert({ uid: 'a', name: 'Ada', team: 'red' });
      await db.people.insert({ uid: 'b', name: 'Bob', team: 'red' });
      await db.transaction(async (tx) => {
        await tx.people.update({ uid: 'a' }, { team: 'blue' });
      });
      expect(await db.people.count()).toBe(2);
      expect(await db.people.findOne({ uid: 'a' })).toEqual({
        uid: 'a',
        name: 'Ada',
        team: 'blue',
      });
      expect(await db.people.findOne({ uid: 'b' })).toEqual({ uid: 'b', name: 'Bob', team: 'red' });
    } finally {
      db.close();
    }
  });

  it('rejects a patch that changes the id field and writes nothing', async () => {
    const db = await open(':memory:', { schema });
    try {
      await db.people.insert({ uid: 'a', name: 'Ada', team: 'red' });
      await db.people.insert({ uid: 'b', name: 'Bob', team: 'red' });

      await expect(db.people.update({ uid: 'a' }, { uid: 'z' })).rejects.toBeInstanceOf(
        NookSchemaError,
      );
      expect(await db.people.count()).toBe(2);
      expect(await db.people.findOne({ uid: 'a' })).toEqual({ uid: 'a', name: 'Ada', team: 'red' });
    } finally {
      db.close();
    }
  });

  it('infers the custom id field in the document type', () => {
    expectTypeOf<(typeof schema)['people']['$type']>().toEqualTypeOf<{
      uid: string;
      name: string;
      team: string;
    }>();
  });
});
