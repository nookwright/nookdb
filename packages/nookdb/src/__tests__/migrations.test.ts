import { describe, expect, expectTypeOf, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { open, type Migration, type TxProxy } from '../index.js';
import { s } from '../schema/s.js';
import { NookConflictError, NookMigrationError } from '../errors.js';

const schema = {
  users: s
    .collection({
      id: s.id(),
      email: s.string().email(),
      role: s.enum(['admin', 'user'] as const).optional(),
      logins: s.number().int().optional(),
    })
    .uniqueIndex('email'),
};

type Schema = typeof schema;

function freshDir(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'nookdb-migrations-'));
  return { dir, path: join(dir, 'app.db') };
}

/** A migration that appends its version to `log` and writes something. */
function logged(log: number[], version: number, name?: string): Migration<Schema> {
  return {
    version,
    ...(name === undefined ? {} : { name }),
    up: async (tx) => {
      log.push(version);
      await tx.users.insert({ id: `m${String(version)}`, email: `m${String(version)}@x` });
    },
  };
}

describe('user-defined migrations', () => {
  it('run pending migrations on open in ascending version order', async () => {
    const { dir, path } = freshDir();
    const log: number[] = [];
    try {
      const db = await open(path, {
        schema,
        migrations: [logged(log, 3), logged(log, 1), logged(log, 2)],
      });
      expect(log).toEqual([1, 2, 3]);
      expect(await db.migrateListApplied()).toEqual([1, 2, 3]);
      expect(await db.migrateStatus()).toEqual({ currentVersion: 3, appliedCount: 3, pending: [] });
      expect(await db.users.count()).toBe(3);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gives up() the typed transaction proxy with update and upsert', async () => {
    const { dir, path } = freshDir();
    try {
      const seed = await open(path, { schema });
      await seed.users.insert({ id: 'a', email: 'a@x' });
      await seed.users.insert({ id: 'b', email: 'b@x', role: 'admin' });
      seed.close();

      const db = await open(path, {
        schema,
        migrations: [
          {
            version: 1,
            name: 'default-role',
            up: async (tx) => {
              expectTypeOf(tx).toEqualTypeOf<TxProxy<Schema>>();
              await tx.users.update({ role: { $exists: false } }, { $set: { role: 'user' } });
              await tx.users.update({}, { $inc: { logins: 1 } });
              await tx.users.upsert({ id: 'c', email: 'c@x', role: 'user' });
            },
          },
        ],
      });
      const all = await db.users.find({}, { sort: { id: 'asc' } });
      expect(all).toEqual([
        { id: 'a', email: 'a@x', role: 'user', logins: 1 },
        { id: 'b', email: 'b@x', role: 'admin', logins: 1 },
        { id: 'c', email: 'c@x', role: 'user' },
      ]);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('can remove a field the schema no longer declares with $unset', async () => {
    const { dir, path } = freshDir();
    try {
      const v1 = {
        users: s.collection({ id: s.id(), email: s.string().email(), legacy: s.boolean() }),
      };
      const old = await open(path, { schema: v1 });
      await old.users.insert({ id: 'a', email: 'a@x', legacy: true });
      old.close();

      const v2 = { users: s.collection({ id: s.id(), email: s.string().email() }) };
      const db = await open(path, {
        schema: v2,
        migrations: [
          {
            version: 1,
            // `legacy` is not part of the v2 document type, hence the cast.
            up: async (tx) => tx.users.update({}, { $unset: { legacy: true } } as never),
          },
        ],
      });
      expect(await db.users.find()).toEqual([{ id: 'a', email: 'a@x' }]);
      // The cleaned document is valid for v2 again: a regular update works.
      expect(await db.users.update({ id: 'a' }, { email: 'b@x' })).toBe(1);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('roll back a throwing migration, keep earlier ones, and reject open with its version', async () => {
    const { dir, path } = freshDir();
    const log: number[] = [];
    try {
      const failing: Migration<Schema> = {
        version: 2,
        name: 'broken',
        up: async (tx) => {
          await tx.users.insert({ id: 'half', email: 'half@x' });
          throw new Error('boom');
        },
      };
      const err: unknown = await open(path, {
        schema,
        migrations: [logged(log, 1), failing, logged(log, 3)],
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NookMigrationError);
      expect((err as Error).message).toContain('migration 2 (broken) failed');
      expect((err as Error).message).toContain('boom');
      expect((err as Error).cause).toBeInstanceOf(Error);
      expect(log).toEqual([1]);

      // The failed open released the file: it reopens, with migration 1
      // applied and nothing from migration 2.
      const db = await open(path, { schema });
      expect(await db.migrateListApplied()).toEqual([1]);
      expect(await db.users.findOne({ id: 'half' })).toBeNull();
      expect(await db.users.findOne({ id: 'm1' })).not.toBeNull();
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reject open when a migration’s writes fail at commit', async () => {
    const { dir, path } = freshDir();
    try {
      const err: unknown = await open(path, {
        schema,
        migrations: [
          {
            version: 1,
            up: async (tx) => {
              await tx.users.insert({ id: 'a', email: 'dup@x' });
              await tx.users.insert({ id: 'b', email: 'dup@x' });
            },
          },
        ],
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NookMigrationError);
      expect((err as Error).message).toContain('migration 1 failed');
      expect((err as Error).cause).toBeInstanceOf(NookConflictError);
      const db = await open(path, { schema });
      expect(await db.migrateListApplied()).toEqual([]);
      expect(await db.users.count()).toBe(0);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('are idempotent across reopens and pick up newly added versions', async () => {
    const { dir, path } = freshDir();
    const log: number[] = [];
    try {
      (await open(path, { schema, migrations: [logged(log, 1)] })).close();
      (await open(path, { schema, migrations: [logged(log, 1)] })).close();
      expect(log).toEqual([1]);
      const db = await open(path, { schema, migrations: [logged(log, 1), logged(log, 2)] });
      expect(log).toEqual([1, 2]);
      expect(await db.migrateStatus()).toEqual({ currentVersion: 2, appliedCount: 2, pending: [] });
      expect(await db.migrateListPending([1, 2, 3])).toEqual([3]);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('migrateRun records versions without running code, and they are then skipped', async () => {
    const { dir, path } = freshDir();
    const log: number[] = [];
    try {
      const db = await open(path, { schema });
      await db.migrateRun([1]);
      expect(await db.migrateListPending([1, 2])).toEqual([2]);
      db.close();
      (await open(path, { schema, migrations: [logged(log, 1), logged(log, 2)] })).close();
      expect(log).toEqual([2]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuse a new version below an applied one', async () => {
    const { dir, path } = freshDir();
    const log: number[] = [];
    try {
      (await open(path, { schema, migrations: [logged(log, 5)] })).close();
      await expect(
        open(path, { schema, migrations: [logged(log, 5), logged(log, 4)] }),
      ).rejects.toThrow(/migration 4 is pending but version 5 is already applied/);
      expect(log).toEqual([5]);
      // The rejected open released the file.
      (await open(path, { schema })).close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['not an array', {} as never, /must be an array/],
    ['a non-object entry', [1] as never, /must be an object/],
    ['a fractional version', [{ version: 1.5, up: async () => {} }], /integer/],
    ['a zero version', [{ version: 0, up: async () => {} }], /integer/],
    [
      'a duplicate version',
      [
        { version: 1, up: async () => {} },
        { version: 1, up: async () => {} },
      ],
      /more than once/,
    ],
    ['a missing up()', [{ version: 1 }] as never, /up\(\) function/],
    ['a non-string name', [{ version: 1, name: 7, up: async () => {} }] as never, /name/],
  ])('reject %s before creating the file', async (_label, migrations, message) => {
    const { dir, path } = freshDir();
    try {
      const err: unknown = await open(path, {
        schema,
        migrations: migrations as readonly Migration<Schema>[],
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NookMigrationError);
      expect((err as Error).message).toMatch(message);
      expect(existsSync(path)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('status reports applied and pending through the public API only', async () => {
    // Drives the runner the way an external tool would: open, read status,
    // and watch the applied / pending lists move.
    const { dir, path } = freshDir();
    try {
      const plain = await open(path);
      expect(await plain.migrateStatus()).toEqual({ currentVersion: 0, appliedCount: 0 });
      expect(await plain.migrateListPending([1, 2])).toEqual([1, 2]);
      plain.close();

      const db = await open(path, { schema, migrations: [logged([], 1)] });
      expect(await db.migrateStatus()).toEqual({ currentVersion: 1, appliedCount: 1, pending: [] });
      expect(await db.migrateListPending()).toEqual([]);
      expect(await db.migrateListPending([1, 2])).toEqual([2]);
      db.close();

      const again = await open(path);
      expect(await again.migrateListApplied()).toEqual([1]);
      expect(await again.migrateListPending([1, 2])).toEqual([2]);
      again.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
