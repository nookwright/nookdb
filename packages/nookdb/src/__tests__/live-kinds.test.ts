import { describe, it, expect, expectTypeOf, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open, s, LiveQuery, livePlaceholder, NookInvalidArgError } from '../index.js';
import type { LiveKind, LiveNative } from '../index.js';

const schema = {
  todos: s
    .collection({
      id: s.id(),
      title: s.string(),
      done: s.boolean().default(false),
      rank: s.number().optional(),
    })
    .index('done'),
};

interface Todo {
  id: string;
  title: string;
  done: boolean;
  rank?: number;
}

async function openDb() {
  const dir = mkdtempSync(join(tmpdir(), 'nook-live-kinds-'));
  return open(join(dir, 'app.db'), { schema });
}

/** A native that records its calls and answers with `initialValue`. */
function recordingNative(initialValue: unknown) {
  const live = vi.fn(
    (
      _c: string,
      _f: string,
      _o: string | undefined,
      _onEmit: (env: string) => void,
      _kind?: LiveKind,
    ) =>
      Promise.resolve({
        subscriptionId: 's1',
        initialJson: JSON.stringify({ ok: true, value: initialValue }),
      }),
  );
  const native: LiveNative = { live, liveCancel: vi.fn() };
  return { native, live };
}

describe('live query kinds: placeholders and wiring', () => {
  it('holds [] / null / 0 until the first snapshot, by kind', () => {
    const { native } = recordingNative(null);
    expect(new LiveQuery(native, 'todos', {}).value).toEqual([]);
    expect(new LiveQuery(native, 'todos', {}, undefined, 'one').value).toBeNull();
    expect(new LiveQuery(native, 'todos', {}, undefined, 'count').value).toBe(0);
  });

  it('passes the kind to the native for one and count, and omits it for a list', async () => {
    const { native, live } = recordingNative(0);
    new LiveQuery(native, 'todos', {});
    new LiveQuery(native, 'todos', {}, undefined, 'one');
    new LiveQuery(native, 'todos', { done: true }, undefined, 'count');
    await vi.waitFor(() => expect(live).toHaveBeenCalledTimes(3));
    expect(live.mock.calls[0]).toHaveLength(4);
    expect(live.mock.calls[1]?.[4]).toBe('one');
    expect(live.mock.calls[2]?.[1]).toBe('{"done":true}');
    expect(live.mock.calls[2]?.[4]).toBe('count');
  });

  it('exposes its kind', () => {
    const { native } = recordingNative(0);
    expect(new LiveQuery(native, 'todos', {}).kind).toBe('list');
    expect(new LiveQuery(native, 'todos', {}, undefined, 'count').kind).toBe('count');
  });

  it('livePlaceholder returns the placeholder without registering anything', () => {
    const { native, live } = recordingNative(0);
    expect(livePlaceholder(() => new LiveQuery(native, 'todos', {}, undefined, 'count'))).toBe(0);
    expect(livePlaceholder(() => new LiveQuery(native, 'todos', {}, undefined, 'one'))).toBeNull();
    expect(livePlaceholder(() => new LiveQuery(native, 'todos', {}))).toEqual([]);
    expect(live).not.toHaveBeenCalled();
    // Queries created afterwards register as usual.
    new LiveQuery(native, 'todos', {});
    expect(live).toHaveBeenCalledTimes(1);
  });

  it('livePlaceholder falls back to [] when the factory throws', () => {
    expect(
      livePlaceholder((): LiveQuery<unknown, number> => {
        throw new Error('boom');
      }),
    ).toEqual([]);
  });
});

describe('collection.liveOne / liveCount types', () => {
  it('are typed per kind', async () => {
    const db = await openDb();
    try {
      const list = db.todos.live();
      const one = db.todos.liveOne('x');
      const byFilter = db.todos.liveOne({ done: false }, { sort: [['rank', 'asc']] });
      const count = db.todos.liveCount({ done: true });
      expectTypeOf(list.value).toEqualTypeOf<Todo[]>();
      expectTypeOf(one.value).toEqualTypeOf<Todo | null>();
      expectTypeOf(byFilter).toEqualTypeOf<LiveQuery<Todo, Todo | null>>();
      expectTypeOf(count.value).toEqualTypeOf<number>();
      expectTypeOf<Parameters<(typeof count)['subscribe']>[0]>().toEqualTypeOf<
        (v: number) => void
      >();
      expectTypeOf<ReturnType<(typeof one)[typeof Symbol.asyncIterator]>>().toEqualTypeOf<
        AsyncIterator<Todo | null>
      >();
      // The existing one-parameter form still names a list query.
      expectTypeOf(list).toEqualTypeOf<LiveQuery<Todo>>();
      expectTypeOf(list).toEqualTypeOf<LiveQuery<Todo, Todo[]>>();
      for (const q of [list, one, byFilter, count]) q.dispose();
    } finally {
      db.close();
    }
  });
});

describe('collection.liveOne end-to-end', () => {
  it('follows one document by id and becomes null when it is deleted', async () => {
    const db = await openDb();
    try {
      const [id] = await db.todos.insertMany([{ title: 'a' }, { title: 'b' }]);
      const lq = db.todos.liveOne(id!);
      const seen: (Todo | null)[] = [];
      lq.subscribe((v) => seen.push(v));
      await lq.ready();
      expect(lq.value?.title).toBe('a');

      await db.todos.update({ id: id! }, { title: 'a2' });
      await vi.waitFor(() => expect(lq.value?.title).toBe('a2'));

      await db.todos.delete({ id: id! });
      await vi.waitFor(() => expect(lq.value).toBeNull());
      expect(seen.map((t) => t?.title ?? null)).toEqual(['a', 'a2', null]);
      lq.dispose();
    } finally {
      db.close();
    }
  });

  it('picks the first match of a filter after sort', async () => {
    const db = await openDb();
    try {
      await db.todos.insertMany([
        { title: 'b', rank: 2 },
        { title: 'c', rank: 3 },
      ]);
      const lq = db.todos.liveOne({ done: false }, { sort: [['rank', 'asc']] });
      await lq.ready();
      expect(lq.value?.title).toBe('b');
      await db.todos.insert({ title: 'a', rank: 1 });
      await vi.waitFor(() => expect(lq.value?.title).toBe('a'));
      lq.dispose();
    } finally {
      db.close();
    }
  });

  it('is null for an id that does not exist, and ready() tells it is real', async () => {
    const db = await openDb();
    try {
      const lq = db.todos.liveOne('missing');
      expect(lq.value).toBeNull();
      await lq.ready();
      expect(lq.value).toBeNull();
      lq.dispose();
    } finally {
      db.close();
    }
  });

  it('rejects an argument that is neither an id nor a filter', async () => {
    const db = await openDb();
    try {
      expect(() => db.todos.liveOne(42 as unknown as string)).toThrow(NookInvalidArgError);
      expect(() => db.todos.liveOne(null as unknown as string)).toThrow(NookInvalidArgError);
    } finally {
      db.close();
    }
  });
});

describe('collection.liveCount end-to-end', () => {
  it('tracks the number of matches and emits only when it changes', async () => {
    const db = await openDb();
    try {
      const [a] = await db.todos.insertMany([{ title: 'a' }, { title: 'b', done: true }]);
      const lq = db.todos.liveCount({ done: false });
      const seen: number[] = [];
      lq.subscribe((n) => seen.push(n));
      await lq.ready();
      expect(lq.value).toBe(1);

      // Changes that leave the count alone emit nothing.
      await db.todos.update({ id: a! }, { title: 'renamed' });
      await db.todos.insert({ title: 'c', done: true });
      // A change to the count is delivered.
      await db.todos.insert({ title: 'd' });
      await vi.waitFor(() => expect(lq.value).toBe(2));
      await db.todos.update({}, { done: true });
      await vi.waitFor(() => expect(lq.value).toBe(0));
      expect(seen).toEqual([1, 2, 0]);
      lq.dispose();
    } finally {
      db.close();
    }
  });

  it('counts the whole collection without a filter', async () => {
    const db = await openDb();
    try {
      const lq = db.todos.liveCount();
      await lq.ready();
      expect(lq.value).toBe(0);
      await db.todos.insertMany([{ title: 'a' }, { title: 'b' }, { title: 'c' }]);
      await vi.waitFor(() => expect(lq.value).toBe(3));
      lq.dispose();
    } finally {
      db.close();
    }
  });
});
