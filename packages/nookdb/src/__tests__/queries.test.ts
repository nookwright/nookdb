import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { NookConflictError, NookInvalidArgError, open, s, toDescriptor } from '../index.js';
import type { Filter } from '../index.js';

const schema = {
  posts: s
    .collection({
      id: s.id(),
      title: s.string(),
      author: s.string(),
      score: s.number(),
      at: s.date(),
      tags: s.array(s.string()),
      draft: s.boolean(),
    })
    .index('title')
    .index('score')
    .index(['author', 'at'])
    .uniqueIndex(['author', 'title']),
};

type Post = (typeof schema)['posts']['$type'];

const rows: Omit<Post, 'id'>[] = [
  {
    title: 'apple pie',
    author: 'ann',
    score: 3,
    at: '2026-01-05T10:00:00.000Z',
    tags: ['food', 'sweet'],
    draft: false,
  },
  {
    title: 'apricot jam',
    author: 'bob',
    score: -1.5,
    at: '2026-01-01T00:00:00.000Z',
    tags: ['food'],
    draft: true,
  },
  {
    title: 'banana bread',
    author: 'ann',
    score: 10,
    at: '2025-12-31T23:59:59.999Z',
    tags: [],
    draft: false,
  },
  {
    title: 'Bagels',
    author: 'cy',
    score: 3,
    at: '2026-02-01T00:00:00.000Z',
    tags: ['bread'],
    draft: false,
  },
  {
    title: 'cherry tart',
    author: 'ann',
    score: 7,
    at: '2026-03-01T00:00:00.000Z',
    tags: ['food', 'sweet', 'fruit'],
    draft: true,
  },
];

const dirs: string[] = [];

async function seeded() {
  const dir = mkdtempSync(join(tmpdir(), 'nook-queries-'));
  dirs.push(dir);
  const db = await open(join(dir, 'app.db'), { schema });
  for (const [i, r] of rows.entries()) await db.posts.insert({ id: `p${i + 1}`, ...r });
  return db;
}

async function ids(p: Promise<Post[]>): Promise<string[]> {
  return (await p).map((d) => d.id);
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('filter operators', () => {
  it('compares strings by code point and ISO dates in time order', async () => {
    const db = await seeded();
    try {
      const byTitle = await ids(
        db.posts.find({ title: { $gte: 'apple', $lt: 'b' } }, { sort: { title: 'asc' } }),
      );
      expect(byTitle).toEqual(['p1', 'p2']);
      // Uppercase sorts before lowercase.
      expect(await ids(db.posts.find({ title: { $lt: 'a' } }))).toEqual(['p4']);
      const jan = await ids(
        db.posts.find(
          { at: { $gte: new Date('2026-01-01T00:00:00.000Z'), $lt: '2026-02-01T00:00:00.000Z' } },
          { sort: { at: 'asc' } },
        ),
      );
      expect(jan).toEqual(['p2', 'p1']);
      // Mixed types never match.
      expect(await db.posts.count({ score: { $gt: '1' } } as unknown as Filter<Post>)).toBe(0);
    } finally {
      db.close();
    }
  });

  it('supports $startsWith, $contains, $all, $or and $and', async () => {
    const db = await seeded();
    try {
      expect(
        await ids(db.posts.find({ title: { $startsWith: 'ap' } }, { sort: { title: 'asc' } })),
      ).toEqual(['p1', 'p2']);
      expect(
        await ids(db.posts.find({ tags: { $contains: 'sweet' } }, { sort: { id: 'asc' } })),
      ).toEqual(['p1', 'p5']);
      expect(await ids(db.posts.find({ tags: { $all: ['food', 'fruit'] } }))).toEqual(['p5']);
      const either = await db.posts.find(
        { $or: [{ author: 'cy' }, { score: { $gte: 7 } }] },
        { sort: [['score', 'desc']] },
      );
      expect(either.map((d) => d.id)).toEqual(['p3', 'p5', 'p4']);
      const both = await db.posts.count({
        $and: [{ author: 'ann' }, { $or: [{ draft: true }, { tags: { $contains: 'food' } }] }],
      });
      expect(both).toBe(2);
    } finally {
      db.close();
    }
  });

  it('rejects malformed operands with NookInvalidArgError', async () => {
    const db = await seeded();
    try {
      const bad: unknown[] = [
        { $or: [] },
        { title: { $startsWith: 1 } },
        { tags: { $all: [] } },
        { score: { $gt: true } },
        { title: { $regex: 'a' } },
      ];
      for (const f of bad) {
        await expect(db.posts.find(f as Filter<Post>)).rejects.toBeInstanceOf(NookInvalidArgError);
      }
      await expect(
        db.posts.find({ title: { $regex: 'a' } } as unknown as Filter<Post>),
      ).rejects.toThrow(/\$startsWith.*\$contains.*\$all.*\$or \$and/);
    } finally {
      db.close();
    }
  });

  it('live queries recompute with the new operators', async () => {
    const db = await seeded();
    try {
      const lq = db.posts.live(
        { $or: [{ title: { $startsWith: 'c' } }, { tags: { $contains: 'new' } }] },
        { sort: { title: 'asc' } },
      );
      const snaps: string[][] = [];
      const off = lq.subscribe((v) => snaps.push(v.map((d) => d.id)));
      await vi.waitFor(() => expect(snaps.at(-1)).toEqual(['p5']));
      await db.posts.insert({
        id: 'p6',
        title: 'zucchini',
        author: 'dee',
        score: 1,
        at: '2026-04-01T00:00:00.000Z',
        tags: ['new'],
        draft: false,
      });
      await vi.waitFor(() => expect(snaps.at(-1)).toEqual(['p5', 'p6']));
      await db.posts.delete({ title: { $startsWith: 'cherry' } });
      await vi.waitFor(() => expect(snaps.at(-1)).toEqual(['p6']));
      off();
      lq.dispose();
    } finally {
      db.close();
    }
  });
});

describe('indexes and explain', () => {
  it('emits composite indexes in the descriptor', () => {
    const d = JSON.parse(toDescriptor(schema)) as { posts: { indexes: unknown[] } };
    expect(d.posts.indexes).toEqual([
      { field: 'title', unique: false },
      { field: 'score', unique: false },
      { fields: ['author', 'at'], unique: false },
      { fields: ['author', 'title'], unique: true },
    ]);
    const single = s.collection({ id: s.id(), a: s.string() }).index(['a']);
    expect(single._indexes).toEqual([{ field: 'a', unique: false }]);
  });

  it('reports the plan: index, kind, sort and documents read', async () => {
    const db = await seeded();
    try {
      expect(await db.posts.explain({ title: { $startsWith: 'ap' } })).toEqual({
        index: 'title',
        kind: 'prefix',
        sortedByIndex: false,
        residual: false,
        examined: 2,
        returned: 2,
      });
      const plan = await db.posts.explain(
        { author: 'ann', at: { $gte: '2026-01-01' } },
        { sort: { at: 'desc' }, limit: 1 },
      );
      expect(plan).toMatchObject({
        index: ['author', 'at'],
        kind: 'range',
        sortedByIndex: true,
        examined: 1,
        returned: 1,
      });
      const ordered = await db.posts.explain({}, { sort: { score: 'desc' }, limit: 2 });
      expect(ordered).toMatchObject({
        index: 'score',
        kind: 'ordered',
        sortedByIndex: true,
        examined: 2,
      });
      expect(await db.posts.explain({ tags: { $contains: 'food' } })).toMatchObject({
        index: null,
        kind: 'scan',
        residual: true,
      });
      expect(await db.posts.explain({ id: 'p1' })).toMatchObject({ index: null, kind: 'id' });
    } finally {
      db.close();
    }
  });

  it('sorting through an index matches sorting in memory', async () => {
    const db = await seeded();
    try {
      const viaIndex = await ids(
        db.posts.find({}, { sort: { score: 'desc' }, limit: 4, offset: 1 }),
      );
      const all = await db.posts.find();
      const inMemory = all
        .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1))
        .slice(1, 5)
        .map((d) => d.id);
      expect(viaIndex).toEqual(inMemory);
    } finally {
      db.close();
    }
  });

  it('enforces a unique composite index on the combination', async () => {
    const db = await seeded();
    try {
      await expect(
        db.posts.insert({
          title: 'apple pie',
          author: 'ann',
          score: 0,
          at: '2026-01-01T00:00:00.000Z',
          tags: [],
          draft: false,
        }),
      ).rejects.toBeInstanceOf(NookConflictError);
      await db.posts.insert({
        title: 'apple pie',
        author: 'bob',
        score: 0,
        at: '2026-01-01T00:00:00.000Z',
        tags: [],
        draft: false,
      });
      expect(await db.posts.count({ title: 'apple pie' })).toBe(2);
    } finally {
      db.close();
    }
  });
});
