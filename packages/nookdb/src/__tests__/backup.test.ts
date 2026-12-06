import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NookConflictError, open, s } from '../index.js';

describe('Database.backup / .restore round-trip', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'nook-backup-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('backs up and restores via method form', async () => {
    const schema = {
      users: s.collection({ id: s.id(), email: s.string().email() }).uniqueIndex('email'),
    };
    const db1 = await open(join(dir, 'src.db'), { schema });
    await db1.users.insert({ id: 'alice', email: 'a@x.com' });
    await db1.users.insert({ id: 'bob',   email: 'b@x.com' });

    const bk = await db1.backup(join(dir, 'snap.nbkp'));
    expect(bk.entryCount).toBeGreaterThanOrEqual(2);
    expect(bk.bytesWritten).toBeGreaterThan(0);

    db1.close();

    const db2 = await open(join(dir, 'dst.db'), { schema });
    const rs = await db2.restore(join(dir, 'snap.nbkp'));
    expect(rs.entryCount).toBe(bk.entryCount);

    const all = await db2.users.find();
    expect(all.map(u => u.id).sort()).toEqual(['alice', 'bob']);
    db2.close();
  });
});

describe('Database.restore and live queries', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'nook-backup-live-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('an indexed live query goes straight to the restored result, never through []', async () => {
    const schema = {
      users: s
        .collection({ id: s.id(), role: s.enum(['admin', 'user']) })
        .index('role'),
    };
    const src = await open(join(dir, 'src.db'), { schema });
    await src.users.insert({ id: 'r1', role: 'admin' });
    await src.users.insert({ id: 'r2', role: 'admin' });
    await src.backup(join(dir, 'snap.nbkp'));
    src.close();

    const db = await open(join(dir, 'dst.db'), { schema });
    await db.users.insert({ id: 'old', role: 'admin' });
    const lq = db.users.live({ role: 'admin' });
    const seen: string[][] = [];
    let reached!: () => void;
    const restored = new Promise<void>((resolve) => (reached = resolve));
    const unsubscribe = lq.subscribe((docs) => {
      const ids = docs.map((d) => d.id).sort();
      seen.push(ids);
      if (ids.join() === 'r1,r2') reached();
    });
    await lq.ready();
    await db.restore(join(dir, 'snap.nbkp'), { allowOverwrite: true });
    await restored;
    unsubscribe();
    lq.dispose();
    db.close();

    // Every emission is either the state before the restore or after it.
    for (const ids of seen) expect(['old', 'r1,r2']).toContain(ids.join());
  });
});

describe('Database.restore is all or nothing', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'nook-backup-atomic-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('a backup that breaks a unique index is refused and leaves the target as it was', async () => {
    const loose = { users: s.collection({ id: s.id(), email: s.string() }) };
    const strict = {
      users: s.collection({ id: s.id(), email: s.string() }).uniqueIndex('email'),
    };
    const src = await open(join(dir, 'src.db'), { schema: loose });
    await src.users.insert({ id: 'a', email: 'same@x.io' });
    await src.users.insert({ id: 'b', email: 'same@x.io' });
    await src.backup(join(dir, 'snap.nbkp'));
    src.close();

    const db = await open(join(dir, 'dst.db'), { schema: strict });
    await db.users.insert({ id: 'kept', email: 'k@x.io' });
    await expect(
      db.restore(join(dir, 'snap.nbkp'), { allowOverwrite: true, skipSchemaCheck: true }),
    ).rejects.toThrow(NookConflictError);
    expect(await db.users.find()).toEqual([{ id: 'kept', email: 'k@x.io' }]);
    expect(await db.users.find({ email: 'k@x.io' })).toHaveLength(1);
    db.close();
    // The file still opens: nothing of the refused restore was written.
    const again = await open(join(dir, 'dst.db'), { schema: strict });
    expect(await again.users.count()).toBe(1);
    again.close();
  });
});
