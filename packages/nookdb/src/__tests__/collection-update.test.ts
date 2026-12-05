import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { open } from '../index.js';
import { s } from '../schema/s.js';
import { NookSchemaError } from '../errors.js';

const schema = {
  users: s.collection({
    id: s.id(),
    email: s.string().email(),
    role: s.enum(['admin', 'user']),
  }).uniqueIndex('email'),
};

// Returns both the .db file path AND the parent tmp dir, so cleanup uses
// the dir ref directly (Windows-safe — does not depend on path separator).
function freshDb(): { path: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'nookdb-update-'));
  return { path: join(dir, 'app.db'), dir };
}

describe('Collection.update', () => {
  it('updates each matched doc and returns the count', async () => {
    const { path, dir } = freshDb();
    const db = await open(path, { schema });
    try {
      await db.users.insert({ email: 'a@b.c', role: 'user' });
      await db.users.insert({ email: 'b@b.c', role: 'user' });
      await db.users.insert({ email: 'c@b.c', role: 'admin' });

      const n = await db.users.update({ role: 'user' }, { role: 'admin' });
      expect(n).toBe(2);

      const admins = await db.users.find({ role: 'admin' });
      expect(admins).toHaveLength(3);
      const users = await db.users.find({ role: 'user' });
      expect(users).toHaveLength(0);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns 0 and writes nothing when no doc matches', async () => {
    const { path, dir } = freshDb();
    const db = await open(path, { schema });
    try {
      await db.users.insert({ email: 'a@b.c', role: 'user' });
      const before = await db.users.find();
      const n = await db.users.update({ role: 'admin' }, { role: 'user' });
      expect(n).toBe(0);
      const after = await db.users.find();
      expect(after).toEqual(before);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('throws NookSchemaError when patch.id differs from a matched doc id (no partial state)', async () => {
    const { path, dir } = freshDb();
    const db = await open(path, { schema });
    try {
      await db.users.insert({ email: 'a@b.c', role: 'user' });
      const before = await db.users.find();
      const stableId = before[0]?.id ?? '';

      await expect(
        db.users.update({ role: 'user' }, { id: 'different-id' } as never),
      ).rejects.toThrow(NookSchemaError);

      const after = await db.users.find();
      expect(after).toHaveLength(1);
      expect(after[0]?.id).toBe(stableId);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('throws NookSchemaError when patch.id is explicitly undefined', async () => {
    // Locks the `'id' in patch && patch.id !== doc.id`
    // guard against a regression to `patch.id !== undefined && ...`.
    const { path, dir } = freshDb();
    const db = await open(path, { schema });
    try {
      await db.users.insert({ email: 'a@b.c', role: 'user' });
      await expect(
        db.users.update({ role: 'user' }, { id: undefined } as never),
      ).rejects.toThrow(NookSchemaError);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rolls back when validation fails on a merged doc', async () => {
    const { path, dir } = freshDb();
    const db = await open(path, { schema });
    try {
      await db.users.insert({ email: 'orig@b.c', role: 'user' });
      const before = await db.users.find();
      const origId = before[0]?.id ?? '';

      await expect(
        db.users.update({ role: 'user' }, { email: 'not-an-email-at-all' }),
      ).rejects.toThrow();

      const after = await db.users.find();
      expect(after).toHaveLength(1);
      expect(after[0]?.email).toBe('orig@b.c');
      expect(after[0]?.id).toBe(origId);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs concurrent updates on one handle one after the other', async () => {
    // Each update is a single atomic write in the core, so two concurrent
    // calls serialize: the first flips the row to 'admin', the second then
    // finds nothing left to match.
    const { path, dir } = freshDb();
    const db = await open(path, { schema });
    try {
      await db.users.insert({ email: 'a@b.c', role: 'user' });
      const counts = await Promise.all([
        db.users.update({ role: 'user' }, { role: 'admin' }),
        db.users.update({ role: 'user' }, { role: 'admin' }),
      ]);
      expect([...counts].sort()).toEqual([0, 1]);
      const all = await db.users.find();
      expect(all).toHaveLength(1);
      expect(all[0]?.role).toBe('admin');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
