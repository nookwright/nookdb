import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { open, s } from '../index.js';
import { NookConflictError } from '../errors.js';

const schema = {
  users: s
    .collection({
      id: s.id(),
      email: s.string().email(),
      role: s.enum(['admin', 'user'] as const).default('user'),
      age: s.number().int().optional(),
    })
    .uniqueIndex('email')
    .index('role'),
};

let cleanup: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanup.splice(0)) c();
});

function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nookdb-mem-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function memDb() {
  const db = await open(':memory:', { schema });
  cleanup.push(() => db.close());
  return db;
}

describe("open(':memory:')", () => {
  it('runs the full typed API without creating a file', async () => {
    const cwdBefore = readdirSync(process.cwd());
    const db = await memDb();
    await db.users.insert({ id: 'a', email: 'a@x.io', age: 30 });
    await db.users.insertMany([
      { id: 'b', email: 'b@x.io', role: 'admin', age: 40 },
      { id: 'c', email: 'c@x.io', age: 50 },
    ]);
    expect(await db.users.count()).toBe(3);
    expect(await db.users.find({ role: 'admin' })).toEqual([
      { id: 'b', email: 'b@x.io', role: 'admin', age: 40 },
    ]);
    expect(await db.users.update({ id: 'c' }, { $inc: { age: 1 } })).toBe(1);
    expect((await db.users.findOne({ id: 'c' }))?.age).toBe(51);
    expect(await db.users.delete({ id: 'a' })).toBe(1);
    expect((await db.users.explain({ role: 'user' })).index).toBe('role');
    expect(readdirSync(process.cwd())).toEqual(cwdBefore);
    expect(existsSync(join(process.cwd(), ':memory:'))).toBe(false);
  });

  it('enforces unique indexes', async () => {
    const db = await memDb();
    await db.users.insert({ email: 'dup@x.io' });
    await expect(db.users.insert({ email: 'dup@x.io' })).rejects.toBeInstanceOf(
      NookConflictError,
    );
  });

  it('gives every open its own independent database', async () => {
    const a = await memDb();
    const b = await memDb();
    await a.users.insert({ email: 'only-a@x.io' });
    expect(await a.users.count()).toBe(1);
    expect(await b.users.count()).toBe(0);
  });

  it('forgets everything on close', async () => {
    const db = await open(':memory:', { schema });
    await db.users.insert({ email: 'gone@x.io' });
    db.close();
    const again = await memDb();
    expect(await again.users.count()).toBe(0);
  });

  it('commits and rolls back transactions', async () => {
    const db = await memDb();
    await db.transaction(async (tx) => {
      await tx.users.insert({ id: 't1', email: 't1@x.io' });
      expect(await tx.users.count()).toBe(1);
    });
    await expect(
      db.transaction(async (tx) => {
        await tx.users.insert({ id: 't2', email: 't2@x.io' });
        throw new Error('abort');
      }),
    ).rejects.toThrow('abort');
    expect((await db.users.find()).map((u) => u.id)).toEqual(['t1']);
  });

  it('drives live queries', async () => {
    const db = await memDb();
    const lq = db.users.live({ role: 'admin' });
    const seen: number[] = [];
    const off = lq.subscribe((v) => seen.push(v.length));
    await vi.waitFor(() => expect(seen.at(-1)).toBe(0));
    await db.users.insert({ email: 'adm@x.io', role: 'admin' });
    await vi.waitFor(() => expect(seen.at(-1)).toBe(1));
    off();
    lq.dispose();
  });

  it('runs migrations on open', async () => {
    const db = await open(':memory:', {
      schema,
      migrations: [
        {
          version: 1,
          up: async (tx) => {
            await tx.users.insert({ id: 'seed', email: 'seed@x.io' });
          },
        },
      ],
    });
    cleanup.push(() => db.close());
    expect(await db.migrateListApplied()).toEqual([1]);
    expect(await db.users.count()).toBe(1);
  });

  it('opens a bytes-level database too', async () => {
    const db = await open(':memory:');
    cleanup.push(() => db.close());
    await db.put('c', Buffer.from('k'), Buffer.from('v'));
    expect((await db.get('c', Buffer.from('k')))?.toString()).toBe('v');
  });

  it('backs up to a file and restores into another in-memory database', async () => {
    const dir = scratchDir();
    const snap = join(dir, 'mem.nbkp');
    const src = await memDb();
    await src.users.insertMany([
      { id: 'a', email: 'a@x.io', role: 'admin' },
      { id: 'b', email: 'b@x.io' },
    ]);
    const stats = await src.backup(snap);
    expect(stats.entryCount).toBeGreaterThanOrEqual(2);
    expect(existsSync(snap)).toBe(true);

    const dst = await memDb();
    await dst.restore(snap);
    expect(await dst.users.count()).toBe(2);
    expect((await dst.users.find({ role: 'admin' })).map((u) => u.id)).toEqual(['a']);

    // The same backup opens as a regular file database.
    const file = await open(join(dir, 'restored.db'), { schema });
    cleanup.unshift(() => file.close());
    await file.restore(snap);
    expect(await file.users.count()).toBe(2);
  });
});
