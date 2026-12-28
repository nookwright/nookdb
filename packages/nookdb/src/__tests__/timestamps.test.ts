import { afterEach, beforeEach, describe, expect, expectTypeOf, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { NookSchemaError, open } from '../index.js';
import type { InsertDoc, UpdateOps } from '../collection.js';
import { s, toDescriptor } from '../schema/s.js';

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const schema = {
  posts: s
    .collection({ id: s.id(), title: s.string(), views: s.number().default(0) })
    .timestamps()
    .index('updatedAt'),
  notes: s
    .collection({ id: s.id(), body: s.string() })
    .timestamps({ createdAt: 'created', updatedAt: 'modified' }),
  drafts: s.collection({ id: s.id(), body: s.string() }).timestamps({ createdAt: false }),
};

type Post = (typeof schema)['posts']['$type'];

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nookdb-timestamps-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Resolves after the clock has moved past the current millisecond. */
async function tick(): Promise<void> {
  const start = Date.now();
  while (Date.now() <= start + 1) await new Promise((r) => setTimeout(r, 2));
}

describe('.timestamps() schema', () => {
  it('adds string fields to the document type, optional on insert', () => {
    expectTypeOf<Post>().toEqualTypeOf<{
      id: string;
      title: string;
      views: number;
      createdAt: string;
      updatedAt: string;
    }>();
    expectTypeOf<(typeof schema)['notes']['$type']>().toEqualTypeOf<{
      id: string;
      body: string;
      created: string;
      modified: string;
    }>();
    expectTypeOf<(typeof schema)['drafts']['$type']>().toEqualTypeOf<{
      id: string;
      body: string;
      updatedAt: string;
    }>();
    expectTypeOf<{ title: string }>().toMatchTypeOf<InsertDoc<Post>>();
    expectTypeOf<{ title: string }>().toMatchTypeOf<UpdateOps<Post>>();
  });

  it('emits real date fields and the timestamps entry in the descriptor', () => {
    const d = JSON.parse(toDescriptor(schema)) as Record<string, Record<string, unknown>>;
    expect(d['posts']!['fields']).toEqual([
      { name: 'id', type: 'id' },
      { name: 'title', type: 'string' },
      { name: 'views', type: 'number' },
      { name: 'createdAt', type: 'date' },
      { name: 'updatedAt', type: 'date' },
    ]);
    expect(d['posts']!['indexes']).toEqual([{ field: 'updatedAt', unique: false }]);
    expect(d['posts']!['timestamps']).toEqual({ createdAt: 'createdAt', updatedAt: 'updatedAt' });
    expect(d['notes']!['timestamps']).toEqual({ createdAt: 'created', updatedAt: 'modified' });
    expect(d['drafts']!['timestamps']).toEqual({ createdAt: null, updatedAt: 'updatedAt' });
  });

  it('leaves the descriptor of a collection without timestamps unchanged', () => {
    const d = JSON.parse(toDescriptor({ c: s.collection({ id: s.id() }) })) as Record<
      string,
      Record<string, unknown>
    >;
    expect(d['c']).toEqual({ idField: 'id', fields: [{ name: 'id', type: 'id' }], indexes: [] });
  });

  it('rejects conflicting declarations', () => {
    const base = s.collection({ id: s.id(), createdAt: s.date() });
    expect(() => base.timestamps()).toThrow(/already has a field named 'createdAt'/);
    expect(() => base.timestamps({ createdAt: false, updatedAt: false })).toThrow(/both/);
    expect(() => base.timestamps({ createdAt: 'at', updatedAt: 'at' })).toThrow(/both named/);
    expect(() => base.timestamps({ createdAt: '' })).toThrow(/non-empty/);
    expect(() =>
      s.collection({ id: s.id() }).timestamps().timestamps({ createdAt: 'a', updatedAt: 'b' }),
    ).toThrow(/already called/);
  });
});

describe('.timestamps() behaviour', () => {
  it('insert and insertMany set both fields to the same instant', async () => {
    const db = await open(join(dir, 'a.db'), { schema });
    try {
      // Windows Date.now() and Rust SystemTime can differ by one clock tick.
      const toleranceMs = process.platform === 'win32' ? 16 : 0;
      const before = Date.now();
      await db.posts.insert({ id: 'p1', title: 'One' });
      await db.posts.insertMany([
        { id: 'p2', title: 'Two' },
        { id: 'p3', title: 'Three' },
      ]);
      const after = Date.now();
      const docs = await db.posts.find();
      expect(docs).toHaveLength(3);
      for (const d of docs) {
        expect(d.createdAt).toMatch(ISO);
        expect(d.updatedAt).toBe(d.createdAt);
        const createdAt = Date.parse(d.createdAt);
        expect(createdAt).toBeGreaterThanOrEqual(before - toleranceMs);
        expect(createdAt).toBeLessThanOrEqual(after + toleranceMs);
      }
      const batch = docs.filter((d) => d.id !== 'p1');
      expect(batch[0]!.createdAt).toBe(batch[1]!.createdAt);
    } finally {
      db.close();
    }
  });

  it('keeps supplied values on insert', async () => {
    const db = await open(join(dir, 'b.db'), { schema });
    try {
      const at = '2020-02-02T02:02:02.002Z';
      await db.posts.insert({ id: 'p', title: 'Imported', createdAt: at, updatedAt: at });
      expect(await db.posts.findOne({ id: 'p' })).toMatchObject({ createdAt: at, updatedAt: at });
    } finally {
      db.close();
    }
  });

  it('update refreshes updatedAt, keeps createdAt, and skips no-op updates', async () => {
    const db = await open(join(dir, 'c.db'), { schema });
    try {
      await db.posts.insert({ id: 'p', title: 'One' });
      const first = (await db.posts.findOne({ id: 'p' }))!;
      await tick();
      expect(await db.posts.update({ id: 'p' }, { title: 'One' })).toBe(1);
      expect(await db.posts.findOne({ id: 'p' })).toEqual(first);

      await db.posts.update({ id: 'p' }, { $inc: { views: 1 } });
      const second = (await db.posts.findOne({ id: 'p' }))!;
      expect(second.createdAt).toBe(first.createdAt);
      expect(second.updatedAt > first.updatedAt).toBe(true);
    } finally {
      db.close();
    }
  });

  it('rejects changing createdAt or setting updatedAt', async () => {
    const db = await open(join(dir, 'd.db'), { schema });
    try {
      await db.posts.insert({ id: 'p', title: 'One' });
      const at = '2030-01-01T00:00:00.000Z';
      await expect(db.posts.update({ id: 'p' }, { $set: { createdAt: at } })).rejects.toThrow(
        NookSchemaError,
      );
      await expect(db.posts.update({ id: 'p' }, { updatedAt: at })).rejects.toThrow(
        /set automatically/,
      );
    } finally {
      db.close();
    }
  });

  it('upsert stamps inserts and replacements', async () => {
    const db = await open(join(dir, 'e.db'), { schema });
    try {
      expect(await db.posts.upsert({ id: 'p', title: 'One' })).toBe('inserted');
      const first = (await db.posts.findOne({ id: 'p' }))!;
      await tick();
      const stale = { ...first, title: 'Two' };
      expect(await db.posts.upsert(stale)).toBe('replaced');
      const second = (await db.posts.findOne({ id: 'p' }))!;
      expect(second.title).toBe('Two');
      expect(second.createdAt).toBe(first.createdAt);
      expect(second.updatedAt > first.updatedAt).toBe(true);
    } finally {
      db.close();
    }
  });

  it('writes in a transaction are stamped', async () => {
    const db = await open(join(dir, 'f.db'), { schema });
    try {
      await db.transaction(async (tx) => {
        await tx.notes.insert({ id: 'n', body: 'hi' });
        const inside = await tx.notes.findOne({ id: 'n' });
        expect(inside?.created).toMatch(ISO);
      });
      const n = (await db.notes.findOne({ id: 'n' }))!;
      expect(n.modified).toBe(n.created);
      expect(Object.keys(n)).not.toContain('createdAt');
    } finally {
      db.close();
    }
  });

  it('serves "recently changed" from the updatedAt index', async () => {
    const db = await open(join(dir, 'g.db'), { schema });
    try {
      for (const id of ['a', 'b', 'c']) {
        await db.posts.insert({ id, title: id });
        await tick();
      }
      await db.posts.update({ id: 'a' }, { title: 'a2' });
      const opts = { sort: { updatedAt: 'desc' }, limit: 2 } as const;
      expect((await db.posts.find({}, opts)).map((p) => p.id)).toEqual(['a', 'c']);
      const plan = await db.posts.explain({}, opts);
      expect(plan.index).toBe('updatedAt');
      expect(plan.sortedByIndex).toBe(true);
      expect(plan.examined).toBe(2);
    } finally {
      db.close();
    }
  });

  it('backfills documents stored before timestamps were added', async () => {
    const path = join(dir, 'h.db');
    const v1 = { posts: s.collection({ id: s.id(), title: s.string() }) };
    const before = await open(path, { schema: v1 });
    await before.posts.insert({ id: 'old', title: 'Old' });
    before.close();

    const v2 = { posts: s.collection({ id: s.id(), title: s.string() }).timestamps() };
    const db = await open(path, {
      schema: v2,
      migrations: [
        {
          version: 1,
          name: 'backfill timestamps',
          up: async (tx) => {
            await tx.posts.update(
              { createdAt: { $exists: false } },
              { $set: { createdAt: '2026-01-01T00:00:00.000Z' } },
            );
          },
        },
      ],
    });
    try {
      const doc = (await db.posts.findOne({ id: 'old' }))!;
      expect(doc.createdAt).toBe('2026-01-01T00:00:00.000Z');
      expect(doc.updatedAt).toMatch(ISO);
    } finally {
      db.close();
    }
  });
});
