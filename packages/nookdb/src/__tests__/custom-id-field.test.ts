import { describe, expect, expectTypeOf, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { open } from '../index.js';
import { s } from '../schema/s.js';
import { NookSchemaError } from '../errors.js';
import { applyUpdateLoop, idFieldOf, type TxProxyForUpdate } from '../collection.js';

const schema = {
  people: s.collection({
    uid: s.id(),
    name: s.string(),
    team: s.string(),
  }),
};

function freshDb(): { path: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'nookdb-uid-'));
  return { path: join(dir, 'app.db'), dir };
}

describe('collections whose id field is not named `id`', () => {
  it('idFieldOf resolves the s.id() field name', () => {
    expect(idFieldOf(schema.people)).toBe('uid');
  });

  it('update patches only the matched doc and keeps every other doc', async () => {
    const { path, dir } = freshDb();
    const db = await open(path, { schema });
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
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tx-scoped update also keeps every other doc', async () => {
    const { path, dir } = freshDb();
    const db = await open(path, { schema });
    try {
      await db.people.insert({ uid: 'a', name: 'Ada', team: 'red' });
      await db.people.insert({ uid: 'b', name: 'Bob', team: 'red' });
      await db.transaction(async (tx) => {
        await tx.people.update({ uid: 'a' }, { team: 'blue' });
      });
      expect(await db.people.count()).toBe(2);
      expect(await db.people.findOne({ uid: 'a' })).toEqual({ uid: 'a', name: 'Ada', team: 'blue' });
      expect(await db.people.findOne({ uid: 'b' })).toEqual({ uid: 'b', name: 'Bob', team: 'red' });
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects a patch that changes the id field and writes nothing', async () => {
    const { path, dir } = freshDb();
    const db = await open(path, { schema });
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
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('applyUpdateLoop refuses to delete when a matched doc has no id value', async () => {
    const deletes: Record<string, unknown>[] = [];
    const tx: TxProxyForUpdate<{ uid?: string; name: string }> = {
      find: () => Promise.resolve([{ name: 'ghost' }]),
      delete: (filter) => {
        deletes.push(filter ?? {});
        return Promise.resolve(1);
      },
      insert: () => Promise.resolve(),
    };
    await expect(applyUpdateLoop(tx, {}, { name: 'x' }, 'uid')).rejects.toBeInstanceOf(
      NookSchemaError,
    );
    expect(deletes).toEqual([]);
  });

  it('infers the custom id field in the document type', () => {
    expectTypeOf<(typeof schema)['people']['$type']>().toEqualTypeOf<{
      uid: string;
      name: string;
      team: string;
    }>();
  });
});
