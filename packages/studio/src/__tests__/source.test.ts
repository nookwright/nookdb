import { afterEach, describe, expect, it } from 'vitest';
import { NookInvalidArgError, open, type SchemaDatabase } from 'nookdb';
import { createStudioSource } from '../source/create-source.js';
import { StudioReadOnlyError } from '../source/errors.js';
import type { StudioChange, StudioSource } from '../source/types.js';
import { eventually, post, schema, user, type Schema } from './fixtures/schema.js';

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanup.splice(0).reverse()) c();
});

async function seeded(
  options: { write?: boolean; changeLog?: boolean; liveDiffLimit?: number } = {},
): Promise<{ db: SchemaDatabase<Schema>; source: StudioSource }> {
  const db = await open(':memory:', {
    schema,
    ...(options.changeLog === true ? { changeLog: true } : {}),
  });
  cleanup.push(() => db.close());
  await db.users.insertMany([
    user(1),
    user(2),
    user(3, { bio: 'loves local first apps' }),
    user(4),
  ]);
  await db.posts.insertMany([post(1, 'u01'), post(2, 'u01'), post(3, 'u02')]);
  const source = await createStudioSource(db, {
    schema,
    mode: 'offline',
    title: 'test.db',
    ...(options.write === undefined ? {} : { write: options.write }),
    ...(options.liveDiffLimit === undefined ? {} : { liveDiffLimit: options.liveDiffLimit }),
  });
  cleanup.push(() => source.close());
  return { db, source };
}

describe('createStudioSource over a main-process handle', () => {
  it('describes itself and the schema', async () => {
    const { source } = await seeded();
    const info = await source.info();
    expect(info).toMatchObject({ mode: 'offline', title: 'test.db', write: false, explain: true });
    expect(info.changes).toBe('live');
    expect(info.collections.map((c) => c.name)).toEqual(['posts', 'users']);
    const users = info.collections.find((c) => c.name === 'users')!;
    expect(users.idField).toBe('id');
    expect(users.searchable).toEqual(['bio']);
    expect(users.timestamps).toEqual({ createdAt: 'createdAt', updatedAt: 'updatedAt' });
    expect(users.indexes).toEqual([
      { fields: ['email'], unique: true, origin: 'declared' },
      { fields: ['role'], unique: false, origin: 'declared' },
    ]);
    const age = users.fields.find((f) => f.name === 'age')!;
    expect(age).toMatchObject({ type: 'number', optional: true, constraints: ['int', 'min 0'] });
    const posts = info.collections.find((c) => c.name === 'posts')!;
    expect(posts.fields.find((f) => f.name === 'authorId')!.ref).toEqual({
      collection: 'users',
      onDelete: 'cascade',
      as: 'author',
    });
    // The composite index does not cover authorId alone, so the ref index shows.
    expect(posts.indexes).toContainEqual({ fields: ['authorId'], unique: false, origin: 'ref' });
    expect(JSON.parse(info.descriptor)).toHaveProperty('users');
  });

  it('counts every collection', async () => {
    const { source } = await seeded();
    expect(await source.counts()).toEqual({ posts: 3, users: 4 });
  });

  it('finds a filtered, sorted page with a total', async () => {
    const { source } = await seeded();
    const page = await source.find('users', {
      filter: { role: 'user' },
      sort: [['age', 'desc']],
      limit: 2,
      offset: 0,
    });
    expect(page.rows.map((r) => r.id)).toEqual(['u04', 'u02']);
    expect(page.total).toBe(3);
    expect(page.more).toBe(true);
    const last = await source.find('users', {
      filter: { role: 'user' },
      sort: [['age', 'desc']],
      limit: 2,
      offset: 2,
    });
    expect(last.rows.map((r) => r.id)).toEqual(['u01']);
    expect(last.more).toBe(false);
  });

  it('searches searchable collections and refuses others', async () => {
    const { source } = await seeded();
    const page = await source.find('posts', { search: 'local', limit: 10, offset: 0 });
    expect(page.rows.map((r) => r.id).sort()).toEqual(['p02']);
    expect(page.total).toBeNull();
    expect(page.scores).toHaveLength(1);
    const filtered = await source.find('posts', {
      search: 'databases',
      filter: { published: false },
      limit: 10,
      offset: 0,
    });
    expect(filtered.rows.map((r) => r.id).sort()).toEqual(['p01', 'p03']);
  });

  it('explains finds, searches and aggregations', async () => {
    const { source } = await seeded();
    const byIndex = await source.explain('users', {
      filter: { role: 'admin' },
      limit: 50,
      offset: 0,
    });
    expect(byIndex).toMatchObject({ kind: 'find', plan: { index: 'role', kind: 'eq' } });
    const scan = await source.explain('users', {
      filter: { name: 'User 1' },
      limit: 50,
      offset: 0,
    });
    expect(scan).toMatchObject({ kind: 'find', plan: { index: null, kind: 'scan' } });
    const search = await source.explain('posts', { search: 'local', limit: 50, offset: 0 });
    expect(search.kind).toBe('search');
    expect(search.plan).toMatchObject({ kind: 'search', returned: 1 });
    const agg = await source.aggregate('users', { groupBy: 'role', count: true });
    expect(agg.rows).toEqual([
      { role: 'admin', count: 1 },
      { role: 'user', count: 3 },
    ]);
    expect(agg.plan).toHaveProperty('groups', 2);
  });

  it('gets one document by id', async () => {
    const { source } = await seeded();
    expect(await source.get('users', 'u02')).toMatchObject({ name: 'User 2' });
    expect(await source.get('users', 'nope')).toBeNull();
  });

  it('refuses writes when read-only', async () => {
    const { source, db } = await seeded();
    await expect(source.insert('users', user(9))).rejects.toBeInstanceOf(StudioReadOnlyError);
    await expect(source.update('users', 'u01', user(1, { name: 'X' }))).rejects.toBeInstanceOf(
      StudioReadOnlyError,
    );
    await expect(source.remove('users', 'u01')).rejects.toBeInstanceOf(StudioReadOnlyError);
    expect(await db.users.count()).toBe(4);
  });

  it('writes with write access: insert, update as a diff, remove', async () => {
    const { source, db } = await seeded({ write: true });
    const stored = await source.insert('users', {
      name: 'New',
      email: 'n@example.com',
      role: 'user',
      tags: [],
      code: null,
    });
    expect(typeof stored.id).toBe('string');
    expect(stored).toHaveProperty('createdAt');

    const current = (await source.get('users', 'u01'))!;
    const withoutAge = { ...current };
    delete withoutAge.age;
    const updated = await source.update('users', 'u01', { ...withoutAge, name: 'Renamed' });
    expect(updated.name).toBe('Renamed');
    expect(updated).not.toHaveProperty('age');
    expect(updated.createdAt).toBe(current.createdAt);

    await expect(source.update('users', 'u01', { ...updated, id: 'other' })).rejects.toBeInstanceOf(
      NookInvalidArgError,
    );
    expect(await source.remove('posts', 'p03')).toBe(true);
    expect(await source.remove('posts', 'p03')).toBe(false);
    expect(await db.posts.count()).toBe(2);
  });

  it('reports schema errors from the core on write', async () => {
    const { source } = await seeded({ write: true });
    const current = (await source.get('users', 'u01'))!;
    await expect(
      source.update('users', 'u01', { ...current, email: 'not an email' }),
    ).rejects.toThrow(/email/);
  });

  it('rejects unknown collections and bad pages', async () => {
    const { source } = await seeded();
    await expect(source.find('nope', { limit: 10, offset: 0 })).rejects.toThrow(
      /unknown collection/,
    );
    await expect(source.find('users', { limit: 0, offset: 0 })).rejects.toThrow(/limit/);
    await expect(source.find('users', { limit: 10, offset: -1 })).rejects.toThrow(/offset/);
  });

  it('watches the visible query and the counts', async () => {
    const { source, db } = await seeded();
    let changes = 0;
    const stop = source.watch('users', { filter: { role: 'user' }, limit: 50, offset: 0 }, () => {
      changes++;
    });
    let counts: Record<string, number> = {};
    const stopCounts = source.watchCounts((c) => {
      counts = c;
    });
    await eventually(() => expect(counts).toEqual({ posts: 3, users: 4 }));
    await new Promise((r) => setTimeout(r, 50));
    expect(changes).toBe(0);
    await db.users.update({ id: 'u01' }, { name: 'Changed' });
    await eventually(() => expect(changes).toBeGreaterThan(0));
    await db.users.insert(user(5));
    await eventually(() => expect(counts.users).toBe(5));
    stop();
    stopCounts();
    const before = changes;
    await db.users.update({ id: 'u02' }, { name: 'Again' });
    await new Promise((r) => setTimeout(r, 50));
    expect(changes).toBe(before);
  });

  it.each(['insert', 'update', 'delete', 'count'] as const)(
    'reports an immediate %s as the first live change',
    async (op) => {
      const { source } = await seeded({ write: true, liveDiffLimit: op === 'count' ? 3 : 4 });
      const current = (await source.get('users', 'u04'))!;
      const seen: StudioChange[] = [];
      const stop = source.changes((change) => seen.push(change));
      try {
        if (op === 'update') {
          await source.update('users', 'u04', { ...current, name: 'Renamed' });
        } else if (op === 'delete') {
          await source.remove('users', 'u04');
        } else {
          await source.insert('users', user(5));
        }
        await eventually(() => expect(seen).toHaveLength(1));
        expect(seen[0]).toMatchObject({ seq: 1, collection: 'users', op });
        if (op === 'count') {
          expect(seen[0]).toMatchObject({ previous: 4, count: 5 });
        } else if (op === 'insert') {
          expect(seen[0]).toMatchObject({ id: 'u05', before: null, after: { name: 'User 5' } });
        } else {
          expect(seen[0]).toMatchObject({
            id: 'u04',
            before: { name: 'User 4' },
            after: op === 'delete' ? null : { name: 'Renamed' },
          });
        }
      } finally {
        stop();
      }
    },
  );

  it.each(['snapshot', 'error', 'unsubscribe', 'close'] as const)(
    'holds a write during live startup and releases it on %s',
    async (finish) => {
      let finishCount!: (n: number) => void;
      const counts = new Promise<number>((resolve) => {
        finishCount = resolve;
      });
      let subscribed!: () => void;
      const watching = new Promise<void>((resolve) => {
        subscribed = resolve;
      });
      let next!: (rows: Record<string, unknown>[]) => void;
      let fail!: (error: unknown) => void;
      let writes = 0;
      let disposed = 0;
      const users = {
        count: () => counts,
        live: () => ({
          subscribe(emit: typeof next, error: typeof fail) {
            next = emit;
            fail = error;
            subscribed();
            return () => {};
          },
          dispose() {
            disposed++;
          },
        }),
        insertMany() {
          writes++;
          return Promise.resolve([]);
        },
      };
      const source = await createStudioSource(
        { users },
        {
          schema: { users: schema.users },
          mode: 'offline',
          title: 'test',
          write: true,
        },
      );
      cleanup.push(() => source.close());
      const errors: unknown[] = [];
      const seen: StudioChange[] = [];
      const stop = source.changes(
        (c) => seen.push(c),
        (error) => errors.push(error),
      );
      const writing = source.insert('users', user(1));
      finishCount(0);
      await watching;
      expect(writes).toBe(0);
      if (finish === 'snapshot') next([]);
      if (finish === 'error') fail(new Error('first read failed'));
      if (finish === 'unsubscribe') stop();
      if (finish === 'close') source.close();
      await writing;
      expect(writes).toBe(1);
      if (finish === 'snapshot') next([user(1)]);
      expect(seen.map((c) => c.id)).toEqual(finish === 'snapshot' ? ['u01'] : []);
      expect(errors).toHaveLength(finish === 'error' ? 1 : 0);
      stop();
      expect(disposed).toBe(1);
    },
  );

  it('releases startup when the database disposes the query before its first value', async () => {
    const { db } = await seeded();
    const users = {
      count: () => Promise.resolve(0),
      live() {
        const query = db.users.live({});
        db.close();
        return query;
      },
    };
    const source = await createStudioSource(
      { users },
      { schema: { users: schema.users }, mode: 'offline', title: 'test' },
    );
    cleanup.push(() => source.close());
    const stop = source.changes(() => {});
    await stop.ready;
    stop();
  });

  it('releases a stopped feed without skipping another listener still starting', async () => {
    const { source } = await seeded({ write: true });
    const cancelled: StudioChange[] = [];
    const seen: StudioChange[] = [];
    const stop = source.changes((c) => cancelled.push(c));
    const active = source.changes((c) => seen.push(c));
    const writing = source.insert('users', user(6));
    stop();
    await stop.ready;
    await writing;
    await eventually(() => expect(seen.map((c) => c.id)).toEqual(['u06']));
    expect(cancelled).toEqual([]);
    active();
  });

  it('streams changes from live queries when there is no change log', async () => {
    const { source, db } = await seeded();
    const seen: StudioChange[] = [];
    const stop = source.changes((c) => seen.push(c));
    await stop.ready;
    await db.users.update({ id: 'u01' }, { name: 'Changed' });
    await db.posts.insert(post(9, 'u02'));
    await db.posts.delete({ id: 'p01' });
    await eventually(() => expect(seen).toHaveLength(3));
    stop();
    // Each collection is followed by its own live query, so changes keep
    // their order within a collection but not across collections.
    const of = (name: string) => seen.filter((c) => c.collection === name).map((c) => [c.op, c.id]);
    expect(of('users')).toEqual([['update', 'u01']]);
    expect(of('posts')).toEqual([
      ['insert', 'p09'],
      ['delete', 'p01'],
    ]);
    const update = seen.find((c) => c.collection === 'users')!;
    expect(update.before).toMatchObject({ name: 'User 1' });
    expect(update.after).toMatchObject({ name: 'Changed' });
  });

  it('only counts big collections when changes come from live queries', async () => {
    const { source, db } = await seeded({ liveDiffLimit: 3 });
    const seen: StudioChange[] = [];
    const stop = source.changes((c) => seen.push(c));
    await stop.ready;
    await db.users.insert(user(7));
    await eventually(() => expect(seen).toHaveLength(1));
    stop();
    expect(seen[0]).toMatchObject({ collection: 'users', op: 'count', count: 5, previous: 4 });
  });

  it('streams the change log, history first, when the database records one', async () => {
    const { source, db } = await seeded({ changeLog: true });
    expect((await source.info()).changes).toBe('log');
    const seen: StudioChange[] = [];
    const stop = source.changes((c) => seen.push(c));
    await eventually(() => expect(seen).toHaveLength(7));
    expect(seen.slice(0, 4).every((c) => c.collection === 'users' && c.op === 'insert')).toBe(true);
    await db.users.update({ id: 'u03' }, { name: 'Three' });
    await eventually(() => expect(seen).toHaveLength(8));
    stop();
    const last = seen[7]!;
    expect(last).toMatchObject({ collection: 'users', op: 'update', id: 'u03' });
    expect(last.before).toMatchObject({ name: 'User 3' });
    expect(last.after).toMatchObject({ name: 'Three' });
    expect(seen.map((c) => c.seq)).toEqual([...seen.map((c) => c.seq)].sort((a, b) => a - b));
  });

  it('stops everything on close', async () => {
    const { source, db } = await seeded();
    let changes = 0;
    source.watch('users', { limit: 50, offset: 0 }, () => changes++);
    source.changes(() => changes++);
    await new Promise((r) => setTimeout(r, 50));
    source.close();
    await db.users.insert(user(8));
    await new Promise((r) => setTimeout(r, 50));
    expect(changes).toBe(0);
  });
});
