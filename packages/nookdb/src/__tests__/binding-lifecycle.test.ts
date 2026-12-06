import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { open } from '../index.js';
import { s, toDescriptor } from '../schema/s.js';
import { loadBinding } from '../loader.js';
import {
  mapNativeError,
  NookClosedError,
  NookInvalidArgError,
  NookSchemaError,
} from '../errors.js';
import type { NativeDatabase } from '../database.js';

const schema = {
  items: s.collection({
    id: s.id(),
    n: s.number().int(),
  }),
};

interface RawBinding {
  Database: {
    openWithSchema(path: string, descriptor: string): Promise<NativeDatabase>;
  };
}

function rawBinding(): RawBinding {
  return loadBinding() as RawBinding;
}

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  throw new Error('expected the promise to reject');
}

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nookdb-lifecycle-'));
  path = join(dir, 'app.db');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('close() and open transactions', () => {
  it('rejects a transaction whose callback closes the database, writing nothing', async () => {
    const db = await open(path, { schema });
    await expect(
      db.transaction(async (tx) => {
        await tx.items.insert({ n: 1 });
        db.close();
      }),
    ).rejects.toBeInstanceOf(NookClosedError);

    const reopened = await open(path, { schema });
    try {
      expect(await reopened.items.count()).toBe(0);
    } finally {
      reopened.close();
    }
  });

  it('rejects tx reads and writes issued after close with NookClosedError', async () => {
    const db = await open(path, { schema });
    await expect(
      db.transaction(async (tx) => {
        await tx.items.insert({ n: 1 });
        db.close();
        await tx.items.find();
      }),
    ).rejects.toBeInstanceOf(NookClosedError);

    const db2 = await open(path, { schema });
    await expect(
      db2.transaction(async (tx) => {
        db2.close();
        await tx.items.insert({ n: 2 });
      }),
    ).rejects.toBeInstanceOf(NookClosedError);

    const reopened = await open(path, { schema });
    try {
      expect(await reopened.items.count()).toBe(0);
    } finally {
      reopened.close();
    }
  });
});

describe('close() and live()', () => {
  it('live() after close rejects with NookClosedError', async () => {
    const db = await open(':memory:', { schema });
    db.close();
    const lq = db.items.live();
    await expect(lq.ready()).rejects.toBeInstanceOf(NookClosedError);
  });

  it('live() racing close() either registers before close or rejects as closed', async () => {
    for (let i = 0; i < 10; i += 1) {
      const db = await open(':memory:', { schema });
      const lq = db.items.live();
      db.close();
      const outcome = await lq.ready().then(
        () => 'ready',
        (err: unknown) => err,
      );
      if (outcome !== 'ready') {
        expect(outcome).toBeInstanceOf(NookClosedError);
      }
      lq.dispose();
    }
    // Ten open/close cycles: the default 5 s is too tight on a loaded machine.
  }, 30_000);
});

describe('raw API guards', () => {
  it('rejects raw put and delete on a database opened with a schema', async () => {
    const native = await rawBinding().Database.openWithSchema(':memory:', toDescriptor(schema));
    try {
      const putErr = mapNativeError(
        await rejection(native.put('items', Buffer.from('k'), Buffer.from('v'))),
      );
      expect(putErr).toBeInstanceOf(NookSchemaError);
      expect(putErr.message).toContain('typed collection API');
      const delErr = mapNativeError(await rejection(native.delete('items', Buffer.from('k'))));
      expect(delErr).toBeInstanceOf(NookSchemaError);
      // Reads stay available.
      expect(await native.get('items', Buffer.from('k'))).toBeNull();
      expect(await native.listCollection('items')).toEqual([]);
    } finally {
      native.close();
    }
  });

  it('rejects raw writes to the reserved _meta collection', async () => {
    const db = await open(':memory:');
    try {
      await expect(
        db.put('_meta', Buffer.from('applied_versions'), Buffer.from('[]')),
      ).rejects.toBeInstanceOf(NookInvalidArgError);
      await expect(db.delete('_meta', Buffer.from('applied_versions'))).rejects.toBeInstanceOf(
        NookInvalidArgError,
      );
    } finally {
      db.close();
    }
  });

  it('listCollectionNames hides internal collections', async () => {
    const db = await open(':memory:');
    try {
      await db.put('users', Buffer.from('u1'), Buffer.from('x'));
      await db.migrateRun([1]);
      expect(await db.listCollectionNames()).toEqual(['users']);
    } finally {
      db.close();
    }
  });
});

describe('transaction reads with options', () => {
  it('applies sort and limit to tx.find, including uncommitted inserts', async () => {
    const db = await open(':memory:', { schema });
    try {
      await db.items.insert({ n: 1 });
      await db.items.insert({ n: 5 });
      await db.items.insert({ n: 3 });
      const result = await db.transaction(async (tx) => {
        await tx.items.insert({ n: 9 });
        const top = await tx.items.find({}, { sort: { n: 'desc' }, limit: 2 });
        const first = await tx.items.findOne({}, { sort: { n: 'asc' } });
        const rest = await tx.items.count({}, { offset: 3 });
        return { top: top.map((d) => d.n), first: first?.n, rest };
      });
      expect(result).toEqual({ top: [9, 5], first: 1, rest: 1 });
    } finally {
      db.close();
    }
  });
});
