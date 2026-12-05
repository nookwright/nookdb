import { describe, it, expect, expectTypeOf } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  open,
  s,
  toDescriptor,
  NookInvalidArgError,
  NookSchemaError,
  type LiveQuery,
  type SearchHit,
  type SearchPlan,
} from '../index.js';

const schema = {
  notes: s.collection({
    id: s.id(),
    title: s.string().searchable(),
    body: s.string().searchable().optional(),
    tags: s.array(s.string()).searchable().default([]),
    done: s.boolean().default(false),
  }),
  plain: s.collection({ id: s.id(), name: s.string() }),
};

interface Note {
  id: string;
  title: string;
  body?: string;
  tags: string[];
  done: boolean;
}

const openDb = () => open(':memory:', { schema });

const ids = (hits: readonly SearchHit<Note>[]) => hits.map((h) => h.doc.id);

/** Resolves once `lq`'s value satisfies `pred` (on the current value or a later emission). */
function waitFor<V>(lq: LiveQuery<unknown, V>, pred: (v: V) => boolean): Promise<V> {
  return new Promise((resolve, reject) => {
    const off = lq.subscribe((v) => {
      if (pred(v)) {
        queueMicrotask(() => off());
        resolve(v);
      }
    }, reject);
  });
}

describe('schema DSL', () => {
  it('emits the searchable flag on strings and string arrays only when set', () => {
    const d = JSON.parse(toDescriptor(schema)) as Record<
      string,
      { fields: { name: string; searchable?: true }[] }
    >;
    const flags = Object.fromEntries(d.notes!.fields.map((f) => [f.name, f.searchable]));
    expect(flags).toEqual({
      id: undefined,
      title: true,
      body: true,
      tags: true,
      done: undefined,
    });
  });

  it('only offers searchable() on an array of strings', () => {
    // @ts-expect-error numbers are not full-text indexed
    expect(() => s.array(s.number()).searchable()).not.toThrow();
    expect('searchable' in s.number()).toBe(false);
  });

  it('rejects searchable on a non-text field at open', async () => {
    const bad = {
      c: s.collection({
        id: s.id(),
        // Past the type-level guard: the core checks on its own.
        // @ts-expect-error numbers are not full-text indexed
        n: s.array(s.number()).searchable(),
      }),
    };
    await expect(open(':memory:', { schema: bad })).rejects.toBeInstanceOf(NookSchemaError);
  });
});

describe('collection.search', () => {
  it('ranks matches, folds case and accents, and supports the query syntax', async () => {
    const db = await openDb();
    await db.notes.insertMany([
      { id: 'a', title: 'Local-first apps', body: 'Local first means your data stays with you' },
      { id: 'b', title: 'İstanbul trip', tags: ['travel', 'café'] },
      { id: 'c', title: 'Groceries', body: 'milk eggs bread', done: true },
      { id: 'd', title: 'First steps with nookdb' },
    ]);
    const hits = await db.notes.search('first');
    expectTypeOf(hits).toEqualTypeOf<SearchHit<Note>[]>();
    expect(ids(hits).sort()).toEqual(['a', 'd']);
    expect(hits[0]?.score).toBeGreaterThan(0);
    expect(hits[0]?.doc.title).toBeTypeOf('string');
    // `a` mentions "first" twice: it ranks first.
    expect(ids(hits)[0]).toBe('a');

    expect(ids(await db.notes.search('ISTANBUL cafe'))).toEqual(['b']);
    expect(ids(await db.notes.search('nook*'))).toEqual(['d']);
    expect(ids(await db.notes.search('"local first"'))).toEqual(['a']);
    expect(ids(await db.notes.search('first -nookdb'))).toEqual(['a']);
    expect(await db.notes.search('')).toEqual([]);
    expect(ids(await db.notes.search('milk', { filter: { done: true } }))).toEqual(['c']);
    expect(await db.notes.search('milk', { filter: { done: false } })).toEqual([]);
    expect(await db.notes.search('first', { fields: ['tags'] })).toEqual([]);
    expect(ids(await db.notes.search('first', { limit: 1, offset: 1 }))).toEqual(['d']);
    db.close();
  });

  it('keeps the index in step with update, upsert and delete', async () => {
    const db = await openDb();
    await db.notes.insert({ id: 'x', title: 'draft one' });
    await db.notes.update({ id: 'x' }, { title: 'final version' });
    expect(await db.notes.search('draft')).toEqual([]);
    expect(ids(await db.notes.search('final'))).toEqual(['x']);
    await db.notes.upsert({ id: 'x', title: 'replaced' });
    expect(ids(await db.notes.search('replaced'))).toEqual(['x']);
    await db.notes.delete({ id: 'x' });
    expect(await db.notes.search('replaced')).toEqual([]);
    db.close();
  });

  it('explains the plan', async () => {
    const db = await openDb();
    await db.notes.insertMany([{ title: 'nook' }, { title: 'nookdb' }, { title: 'other' }]);
    const plan = await db.notes.explainSearch('nook*', { fields: ['title'] });
    expectTypeOf(plan).toEqualTypeOf<SearchPlan>();
    expect(plan.kind).toBe('search');
    expect(plan.clauses[0]?.fields[0]?.terms).toEqual(['nook', 'nookdb']);
    expect(plan.candidates).toBe(2);
    expect(plan.returned).toBe(2);
    db.close();
  });

  it('reports typed errors', async () => {
    const db = await openDb();
    await expect(db.plain.search('x')).rejects.toBeInstanceOf(NookSchemaError);
    await expect(
      db.notes.search('x', { fields: ['done'] as unknown as ['title'] }),
    ).rejects.toBeInstanceOf(NookInvalidArgError);
    await expect(db.notes.search(42 as unknown as string)).rejects.toBeInstanceOf(
      NookInvalidArgError,
    );
    db.close();
  });

  it('sees pending writes inside a transaction', async () => {
    const db = await openDb();
    await db.notes.insert({ id: 'old', title: 'stale entry' });
    const seen = await db.transaction(async (tx) => {
      await tx.notes.insert({ id: 'new', title: 'pending entry' });
      await tx.notes.delete({ id: 'old' });
      const hits = await tx.notes.search('entry');
      expectTypeOf(hits).toEqualTypeOf<SearchHit<Note>[]>();
      return ids(hits);
    });
    expect(seen).toEqual(['new']);
    expect(ids(await db.notes.search('entry'))).toEqual(['new']);
    db.close();
  });
});

describe('backup and restore', () => {
  it('rebuilds the search index on restore', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nook-search-backup-'));
    try {
      const src = await openDb();
      await src.notes.insertMany([
        { id: 'a', title: 'İstanbul' },
        { id: 'b', title: 'Ankara' },
      ]);
      const file = join(dir, 'snap.nbkp');
      await src.backup(file);
      src.close();
      const dst = await openDb();
      await dst.notes.insert({ id: 'stale', title: 'istanbul old' });
      await dst.restore(file, { allowOverwrite: true });
      expect(ids(await dst.notes.search('istanbul'))).toEqual(['a']);
      dst.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('collection.liveSearch', () => {
  it('starts with [] and emits when the results change', async () => {
    const db = await openDb();
    await db.notes.insert({ id: '1', title: 'nook basics' });
    const lq = db.notes.liveSearch('nook*', { filter: { done: false } });
    expectTypeOf(lq).toEqualTypeOf<LiveQuery<Note, SearchHit<Note>[]>>();
    expect(lq.value).toEqual([]);
    expect(lq.kind).toBe('search');
    await lq.ready();
    expect(ids(lq.value)).toEqual(['1']);

    await db.notes.insert({ id: '2', title: 'nookdb' });
    const two = await waitFor(lq, (v) => v.length === 2);
    expect(ids(two).sort()).toEqual(['1', '2']);

    await db.notes.update({ id: '1' }, { done: true });
    const one = await waitFor(lq, (v) => v.length === 1);
    expect(ids(one)).toEqual(['2']);
    lq.dispose();
    db.close();
  });
});

describe('search with relations, timestamps and Standard Schema', () => {
  const blog = {
    users: s.collection({ id: s.id(), name: s.string() }),
    posts: s
      .collection({
        id: s.id(),
        title: s.string().searchable(),
        authorId: s.ref('users', { onDelete: 'cascade' }),
        editorId: s.ref('users', { onDelete: 'setNull' }).nullable().optional(),
      })
      .timestamps(),
  };

  async function openBlog() {
    const db = await open(':memory:', { schema: blog });
    await db.users.insertMany([
      { id: 'u1', name: 'Ada' },
      { id: 'u2', name: 'Bob' },
    ]);
    await db.posts.insertMany([
      { id: 'p1', title: 'local first notes', authorId: 'u1' },
      { id: 'p2', title: 'local first sync', authorId: 'u1', editorId: 'u2' },
      { id: 'p3', title: 'local first apps', authorId: 'u2', editorId: 'u1' },
    ]);
    return db;
  }

  it('drops cascaded documents from search results and keeps setNull ones', async () => {
    const db = await openBlog();
    const lq = db.posts.liveSearch('local');
    await lq.ready();
    expect(lq.value.map((h) => h.doc.id).sort()).toEqual(['p1', 'p2', 'p3']);

    await db.users.delete({ id: 'u1' });
    const hits = await db.posts.search('local');
    expect(hits.map((h) => h.doc.id)).toEqual(['p3']);
    expect(hits[0]!.doc.editorId).toBeNull();
    expect(await db.posts.search('notes')).toEqual([]);
    const live = await waitFor(lq, (v) => v.length === 1);
    expect(live.map((h) => h.doc.id)).toEqual(['p3']);
    lq.dispose();
    db.close();
  });

  it('refuses include, in the types and at runtime', async () => {
    const db = await openBlog();
    // @ts-expect-error search hits carry the documents alone
    const call = db.posts.search('local', { include: ['author'] });
    await expect(call).rejects.toBeInstanceOf(NookInvalidArgError);
    await expect(call).rejects.toThrow(/include/);
    // @ts-expect-error same for a live search
    expect(() => db.posts.liveSearch('local', { include: ['author'] })).toThrow(
      NookInvalidArgError,
    );
    db.close();
  });

  it('keeps timestamps on the hits and indexes the updated text', async () => {
    const db = await openBlog();
    await db.posts.update({ id: 'p1' }, { title: 'final copy' });
    expect(await db.posts.search('notes')).toEqual([]);
    const [hit] = await db.posts.search('final');
    expect(hit?.doc.id).toBe('p1');
    expectTypeOf(hit!.doc.createdAt).toEqualTypeOf<string>();
    expect(typeof hit?.doc.createdAt).toBe('string');
    expect(typeof hit?.doc.updatedAt).toBe('string');
    db.close();
  });

  it('leaves the Standard Schema validator unaffected by searchable', async () => {
    const plainTitle = s.string();
    const searchTitle = s.string().searchable();
    for (const v of ['hello', 42, undefined]) {
      expect(await searchTitle['~standard'].validate(v)).toEqual(
        await plainTitle['~standard'].validate(v),
      );
    }
    const res = await blog.posts['~standard'].validate({ title: 'x', authorId: 'u1' });
    expect('value' in res && res.value.title).toBe('x');
  });
});
