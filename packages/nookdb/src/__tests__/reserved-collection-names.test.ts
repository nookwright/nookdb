import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { open, RESERVED_COLLECTION_NAMES } from '../index.js';
import { s } from '../schema/s.js';
import { NookSchemaError } from '../errors.js';

describe('collection names that clash with database members', () => {
  it('lists every database-level member', () => {
    expect([...RESERVED_COLLECTION_NAMES].sort()).toEqual(
      [
        'backup',
        'close',
        'listCollectionNames',
        'migrateListApplied',
        'migrateListPending',
        'migrateRun',
        'migrateStatus',
        'restore',
        'rekey',
        'transaction',
        'changes',
        'changeLog',
        'undo',
        'redo',
        'canUndo',
        'canRedo',
        'onUndoChange',
        'clearUndo',
      ].sort(),
    );
  });

  it.each([...RESERVED_COLLECTION_NAMES, '__proto__'])(
    'open() rejects a collection named %s without creating the file',
    async (name) => {
      const dir = mkdtempSync(join(tmpdir(), 'nookdb-reserved-'));
      const path = join(dir, 'app.db');
      try {
        const schema = JSON.parse('{}') as Record<string, ReturnType<typeof s.collection>>;
        Object.defineProperty(schema, name, {
          value: s.collection({ id: s.id(), title: s.string() }),
          enumerable: true,
        });
        const err = await open(path, { schema }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(NookSchemaError);
        expect((err as Error).message).toContain(`'${name}'`);
        expect(existsSync(path)).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('still accepts ordinary collection names', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nookdb-reserved-'));
    try {
      const db = await open(join(dir, 'app.db'), {
        schema: { notes: s.collection({ id: s.id(), title: s.string() }) },
      });
      await db.notes.insert({ title: 'x' });
      expect(await db.notes.count()).toBe(1);
      expect(typeof db.close).toBe('function');
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
