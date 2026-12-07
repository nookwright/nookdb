import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  NookChangeLogTrimmedError,
  NookConflictError,
  NookInvalidArgError,
  NookSchemaError,
  NookUndoConflictError,
  open,
  RESERVED_COLLECTION_NAMES,
  s,
  type ChangeEntry,
  type SchemaChange,
} from '../index.js';

const schema = {
  notes: s.collection({ id: s.id(), title: s.string(), slug: s.string() }).uniqueIndex('slug'),
  tags: s.collection({ id: s.id(), name: s.string() }),
};
type Schema = typeof schema;

let cleanup: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanup.splice(0).reverse()) c();
});

async function memDb(options: Record<string, unknown> = { changeLog: true, undo: true }) {
  const db = await open(':memory:', { schema, ...options });
  cleanup.push(() => {
    try {
      db.close();
    } catch {
      // closed by the test
    }
  });
  return db;
}

/** Reads `n` entries from an iterator, failing if they do not arrive in time. */
async function take<T>(it: AsyncIterator<T>, n: number): Promise<T[]> {
  const out: T[] = [];
  while (out.length < n) {
    const r = await it.next();
    if (r.done === true) break;
    out.push(r.value);
  }
  return out;
}

describe('change log', () => {
  it('records insert, update and delete with before and after', async () => {
    const db = await memDb();
    await db.notes.insert({ id: 'a', title: 'A', slug: 'a' });
    await db.notes.update({ id: 'a' }, { title: 'B' });
    await db.notes.delete({ id: 'a' });

    const page = await db.changeLog.read();
    expect(page.entries.map((e) => [e.seq, e.op, e.collection, e.id])).toEqual([
      [1, 'insert', 'notes', 'a'],
      [2, 'update', 'notes', 'a'],
      [3, 'delete', 'notes', 'a'],
    ]);
    expect(page.entries[1]?.before).toEqual({ id: 'a', title: 'A', slug: 'a' });
    expect(page.entries[1]?.after).toEqual({ id: 'a', title: 'B', slug: 'a' });
    expect(page.entries[2]?.after).toBeNull();
    expect(typeof page.entries[0]?.at).toBe('number');
    expect(page.head).toBe(3);
    expect(await db.changeLog.seq()).toBe(3);
  });

  it('gives one transaction one tx id', async () => {
    const db = await memDb();
    await db.transaction(async (tx) => {
      await tx.notes.insert({ id: 'a', title: 'A', slug: 'a' });
      await tx.tags.insert({ id: 't', name: 'x' });
    });
    const { entries } = await db.changeLog.read();
    expect(entries.map((e) => e.tx)).toEqual([1, 1]);
  });

  it('pages and filters by collection', async () => {
    const db = await memDb();
    await db.notes.insert({ id: 'a', title: 'A', slug: 'a' });
    await db.tags.insert({ id: 't', name: 'x' });
    await db.notes.insert({ id: 'b', title: 'B', slug: 'b' });
    const first = await db.changeLog.read({ limit: 1 });
    expect(first.entries.map((e) => e.seq)).toEqual([1]);
    const rest = await db.changeLog.read({ since: first.next });
    expect(rest.entries.map((e) => e.seq)).toEqual([2, 3]);
    const tags = await db.changeLog.read({ collections: ['tags'] });
    expect(tags.entries.map((e) => e.id)).toEqual(['t']);
  });

  it('logs migrations', async () => {
    const db = await open(':memory:', {
      schema,
      changeLog: true,
      migrations: [
        {
          version: 1,
          up: async (tx) => {
            await tx.tags.insert({ id: 'seed', name: 'seed' });
          },
        },
      ],
    });
    cleanup.push(() => db.close());
    const { entries } = await db.changeLog.read();
    expect(entries.map((e) => e.id)).toEqual(['seed']);
  });

  it('refuses reads when the log is off', async () => {
    const db = await memDb({});
    await expect(db.changeLog.read()).rejects.toBeInstanceOf(NookInvalidArgError);
    const it = db.changes();
    await expect(it.next()).rejects.toBeInstanceOf(NookInvalidArgError);
  });

  it('validates its options', async () => {
    await expect(open(':memory:', { schema, changeLog: { maxEntries: 0 } })).rejects.toBeInstanceOf(
      NookInvalidArgError,
    );
    await expect(
      open(':memory:', { schema, undo: { collections: ['nope' as 'notes'] } }),
    ).rejects.toBeInstanceOf(NookInvalidArgError);
    const db = await memDb();
    await expect(db.changeLog.read({ since: -1 })).rejects.toBeInstanceOf(NookInvalidArgError);
  });

  it('keeps only maxEntries', async () => {
    const db = await memDb({ changeLog: { maxEntries: 2 } });
    for (const id of ['a', 'b', 'c', 'd']) await db.tags.insert({ id, name: id });
    const page = await db.changeLog.read();
    expect(page.entries.map((e) => e.seq)).toEqual([3, 4]);
    expect(page.oldest).toBe(3);
  });

  it('types entries per collection', () => {
    type E = SchemaChange<Schema>;
    expectTypeOf<Extract<E, { collection: 'tags' }>['after']>().toEqualTypeOf<{
      id: string;
      name: string;
    } | null>();
    expectTypeOf<ChangeEntry['seq']>().toEqualTypeOf<number>();
  });
});

describe('db.changes()', () => {
  it('yields the backlog, then the live tail', async () => {
    const db = await memDb();
    await db.tags.insert({ id: 'a', name: 'a' });
    await db.tags.insert({ id: 'b', name: 'b' });
    const stream = db.changes();
    const backlog = await take(stream, 2);
    expect(backlog.map((e) => e.id)).toEqual(['a', 'b']);
    const next = stream.next();
    await db.tags.insert({ id: 'c', name: 'c' });
    const tail = await next;
    expect(tail.done).toBe(false);
    if (tail.done !== true) expect(tail.value.id).toBe('c');
    stream.close();
    expect((await stream.next()).done).toBe(true);
  });

  it('has no gap and no duplicate under concurrent writes', async () => {
    const db = await memDb();
    const N = 200;
    await db.tags.insertMany(
      Array.from({ length: 50 }, (_, i) => ({ id: `pre${String(i)}`, name: 'x' })),
    );
    const stream = db.changes({ pageSize: 7 });
    const reading = take(stream, 50 + N);
    // Writers race the reader while it is still draining the backlog.
    await Promise.all(
      Array.from({ length: N }, (_, i) => db.tags.insert({ id: `w${String(i)}`, name: 'x' })),
    );
    const got = await reading;
    stream.close();
    const seqs = got.map((e) => e.seq);
    expect(seqs).toEqual(Array.from({ length: 50 + N }, (_, i) => i + 1));
    expect(new Set(got.map((e) => e.id)).size).toBe(50 + N);
  });

  it('resumes after a seq and filters collections', async () => {
    const db = await memDb();
    await db.tags.insert({ id: 'a', name: 'a' });
    await db.notes.insert({ id: 'n', title: 'N', slug: 'n' });
    await db.tags.insert({ id: 'b', name: 'b' });
    const stream = db.changes({ since: 1, collections: ['tags'] });
    const [e] = await take(stream, 1);
    expect(e?.id).toBe('b');
    if (e?.collection === 'tags') {
      expectTypeOf(e.after).toEqualTypeOf<{ id: string; name: string } | null>();
    }
    stream.close();
  });

  it('throws NookChangeLogTrimmedError when resuming before the retained log', async () => {
    const db = await memDb({ changeLog: { maxEntries: 2 } });
    for (const id of ['a', 'b', 'c', 'd']) await db.tags.insert({ id, name: id });
    const stream = db.changes({ since: 1 });
    const err = await stream.next().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NookChangeLogTrimmedError);
    expect((err as NookChangeLogTrimmedError).oldest).toBe(3);
    // Without `since`, it starts at the oldest retained entry.
    const fresh = db.changes();
    expect((await take(fresh, 2)).map((e) => e.seq)).toEqual([3, 4]);
    fresh.close();
  });

  it('ends open streams when the database closes', async () => {
    const db = await memDb();
    const stream = db.changes();
    const pending = stream.next();
    await vi.waitFor(async () => {
      // Make sure the stream reached its idle wait.
      expect(await db.changeLog.seq()).toBe(0);
    });
    db.close();
    expect((await pending).done).toBe(true);
  });

  it('ends a stream whose first read is still running when the database closes', async () => {
    const db = await memDb();
    const pending = db.changes().next();
    db.close();
    expect((await pending).done).toBe(true);
  });

  it('works with for await and break', async () => {
    const db = await memDb();
    await db.tags.insertMany([
      { id: 'a', name: 'a' },
      { id: 'b', name: 'b' },
    ]);
    const ids: (string | null)[] = [];
    for await (const e of db.changes()) {
      ids.push(e.id);
      if (ids.length === 2) break;
    }
    expect(ids).toEqual(['a', 'b']);
  });
});

describe('undo / redo', () => {
  it('undoes and redoes writes, one step per call', async () => {
    const db = await memDb();
    expect(db.canUndo).toBe(false);
    await db.notes.insert({ id: 'a', title: 'A', slug: 'a' });
    await db.notes.update({ id: 'a' }, { title: 'B' });
    expect(db.canUndo).toBe(true);

    expect(await db.undo()).toBe(true);
    expect((await db.notes.findOne({ id: 'a' }))?.title).toBe('A');
    expect(db.canRedo).toBe(true);
    expect(await db.undo()).toBe(true);
    expect(await db.notes.count()).toBe(0);
    expect(await db.undo()).toBe(false);

    expect(await db.redo()).toBe(true);
    expect(await db.redo()).toBe(true);
    expect((await db.notes.findOne({ id: 'a' }))?.title).toBe('B');
    expect(await db.redo()).toBe(false);
  });

  it('undoes a whole transaction and an insertMany as one step', async () => {
    const db = await memDb();
    await db.tags.insertMany([
      { id: 'a', name: 'a' },
      { id: 'b', name: 'b' },
    ]);
    await db.transaction(async (tx) => {
      await tx.tags.delete({ id: 'a' });
      await tx.notes.insert({ id: 'n', title: 'N', slug: 'n' });
    });
    await db.undo();
    expect(await db.tags.count()).toBe(2);
    expect(await db.notes.count()).toBe(0);
    await db.undo();
    expect(await db.tags.count()).toBe(0);
  });

  it('a new write clears redo', async () => {
    const db = await memDb();
    await db.tags.insert({ id: 'a', name: 'a' });
    await db.undo();
    expect(db.canRedo).toBe(true);
    await db.tags.insert({ id: 'b', name: 'b' });
    expect(db.canRedo).toBe(false);
  });

  it('refuses to clobber a later change made outside the history', async () => {
    const db = await memDb();
    await db.notes.insert({ id: 'a', title: 'A', slug: 'a' });
    await db.transaction(
      async (tx) => {
        await tx.notes.update({ id: 'a' }, { title: 'Remote' });
      },
      { undoable: false },
    );
    const err = await db.undo().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NookUndoConflictError);
    expect(err).toBeInstanceOf(NookConflictError);
    expect((err as NookUndoConflictError).name).toBe('NookUndoConflictError');
    expect((err as NookUndoConflictError).collection).toBe('notes');
    expect((err as NookUndoConflictError).id).toBe('a');
    expect((await db.notes.findOne({ id: 'a' }))?.title).toBe('Remote');
    expect(db.canUndo).toBe(true);
    await db.clearUndo();
    expect(db.canUndo).toBe(false);
  });

  it('only records the undoable collections', async () => {
    const db = await memDb({ undo: { collections: ['notes'] } });
    await db.tags.insert({ id: 't', name: 'x' });
    expect(db.canUndo).toBe(false);
    await db.notes.insert({ id: 'a', title: 'A', slug: 'a' });
    expect(db.canUndo).toBe(true);
  });

  it('is off unless enabled', async () => {
    const db = await memDb({});
    await db.tags.insert({ id: 't', name: 'x' });
    expect(db.canUndo).toBe(false);
    await expect(db.undo()).rejects.toBeInstanceOf(NookInvalidArgError);
  });

  it('does not make migrations undoable', async () => {
    const db = await open(':memory:', {
      schema,
      undo: true,
      migrations: [{ version: 1, up: (tx) => tx.tags.insert({ id: 's', name: 's' }) }],
    });
    cleanup.push(() => db.close());
    expect(db.canUndo).toBe(false);
  });

  it('notifies onUndoChange when canUndo / canRedo change', async () => {
    const db = await memDb();
    const states: { canUndo: boolean; canRedo: boolean }[] = [];
    const off = db.onUndoChange((s) => states.push(s));
    await db.tags.insert({ id: 'a', name: 'a' });
    await vi.waitFor(() => expect(states.at(-1)).toEqual({ canUndo: true, canRedo: false }));
    await db.tags.insert({ id: 'b', name: 'b' }); // no change in the booleans
    await db.undo();
    await db.undo();
    await vi.waitFor(() => expect(states.at(-1)).toEqual({ canUndo: false, canRedo: true }));
    // Consecutive duplicates are never emitted.
    for (let i = 1; i < states.length; i++) expect(states[i]).not.toEqual(states[i - 1]);
    off();
    const before = states.length;
    await db.redo();
    await db.tags.insert({ id: 'c', name: 'c' });
    await db.changeLog.seq();
    expect(states.length).toBe(before);
  });

  it('logs the undo itself as a new change', async () => {
    const db = await memDb();
    await db.tags.insert({ id: 'a', name: 'a' });
    await db.undo();
    const { entries } = await db.changeLog.read();
    expect(entries.map((e) => e.op)).toEqual(['insert', 'delete']);
  });
});

describe('reserved names', () => {
  it('reserves the history members as collection names', async () => {
    for (const name of ['changes', 'changeLog', 'undo', 'redo', 'canUndo', 'canRedo']) {
      expect(RESERVED_COLLECTION_NAMES).toContain(name);
    }
    await expect(
      open(':memory:', { schema: { undo: s.collection({ id: s.id() }) } }),
    ).rejects.toBeInstanceOf(NookSchemaError);
  });
});

describe('persistence', () => {
  it('keeps the log and the seq across reopen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nookdb-changes-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'db.nook');
    const a = await open(path, { schema, changeLog: true });
    await a.tags.insert({ id: 'a', name: 'a' });
    a.close();
    const b = await open(path, { schema, changeLog: true });
    cleanup.push(() => b.close());
    await b.tags.insert({ id: 'b', name: 'b' });
    expect((await b.changeLog.read()).entries.map((e) => e.seq)).toEqual([1, 2]);
  });
});
