import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import {
  backupToPath,
  open,
  restoreFromPath,
  type AttachmentData,
  type AttachmentField,
  type AttachmentMeta,
  type StoredAttachment,
} from '../index.js';
import { s, toDescriptor } from '../schema/s.js';
import { NookConflictError, NookInvalidArgError, NookSchemaError } from '../errors.js';

const MiB = 1024 * 1024;

const schema = {
  notes: s.collection({
    id: s.id(),
    title: s.string(),
    photo: s.attachment().accept(['image/*']).nullable().optional(),
    doc: s.attachment().optional().maxSize(32),
  }),
};

type Note = (typeof schema)['notes']['$type'];

function openDb(options: { maxAttachmentSize?: number } = {}) {
  return open(':memory:', { schema, ...options });
}

function bytes(n: number, seed = 0): Buffer {
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) b[i] = (i % 251) ^ seed;
  return b;
}

function sha256(b: Uint8Array): string {
  return createHash('sha256').update(b).digest('hex');
}

const png = { name: 'a.png', mime: 'image/png' };

describe('s.attachment()', () => {
  it('emits its descriptor', () => {
    const d = JSON.parse(toDescriptor(schema)) as {
      notes: { fields: Record<string, unknown>[] };
    };
    expect(d.notes.fields).toContainEqual({
      name: 'photo',
      type: 'attachment',
      optional: true,
      nullable: true,
      accept: ['image/*'],
    });
    expect(d.notes.fields).toContainEqual({
      name: 'doc',
      type: 'attachment',
      optional: true,
      maxSize: 32,
    });
  });

  it('rejects bad limits and patterns at build time', () => {
    expect(() => s.attachment().maxSize(-1)).toThrow(NookSchemaError);
    expect(() => s.attachment().maxSize(1.5)).toThrow(NookSchemaError);
    expect(() => s.attachment().accept(['image'])).toThrow(NookSchemaError);
    expect(() => s.attachment().accept(['*/png'])).toThrow(NookSchemaError);
    s.attachment().accept(['*/*', 'text/*', 'application/vnd.ms-excel']);
  });

  it('must be optional or nullable', async () => {
    const bad = { c: s.collection({ id: s.id(), f: s.attachment() }) };
    await expect(open(':memory:', { schema: bad })).rejects.toThrow(/optional or nullable/);
  });

  it('types the field as AttachmentMeta and the methods by field name', () => {
    expectTypeOf<Note['photo']>().toEqualTypeOf<AttachmentMeta | null | undefined>();
    expectTypeOf<AttachmentField<Note>>().toEqualTypeOf<'photo' | 'doc'>();
  });

  it('respects attachment nullability before validating metadata', async () => {
    const { validate } = schema.notes['~standard'];
    expect((await validate({ title: 't', photo: null })).issues).toBeUndefined();
    expect((await validate({ title: 't', doc: null })).issues).toBeDefined();
  });

  it('validates metadata through the Standard Schema interface', async () => {
    const meta = { id: 'x', name: 'a', mime: 'image/png', size: 3, sha256: 'a'.repeat(64) };
    const ok = await schema.notes['~standard'].validate({ title: 't', photo: meta });
    expect(ok.issues).toBeUndefined();
    const wrongType = await schema.notes['~standard'].validate({
      title: 't',
      photo: { ...meta, mime: 'text/plain' },
    });
    expect(wrongType.issues?.[0]?.message).toMatch(/not accepted/);
    const shape = await schema.notes['~standard'].validate({ title: 't', photo: { size: 1 } });
    expect(shape.issues?.[0]?.message).toMatch(/putAttachment/);
    const big = await schema.notes['~standard'].validate({
      title: 't',
      doc: { ...meta, mime: 'text/plain', size: 33 },
    });
    expect(big.issues?.[0]?.message).toMatch(/maxSize/);
  });
});

describe('putAttachment / getAttachment / removeAttachment', () => {
  it('round-trips content and stores metadata in the document', async () => {
    const db = await openDb();
    try {
      await db.notes.insert({ id: 'n', title: 't' });
      const data = bytes(MiB + 17, 1);
      const meta = await db.notes.putAttachment('n', 'photo', data, png);
      expect(meta).toMatchObject({ name: 'a.png', mime: 'image/png', size: data.length });
      expect(meta.sha256).toBe(sha256(data));
      expect(meta.id).toMatch(/^[0-9a-f]{32}$/);

      const doc = await db.notes.findOne({ id: 'n' });
      expect(doc?.photo).toEqual(meta);
      const got = await db.notes.getAttachment('n', 'photo');
      expectTypeOf(got).toEqualTypeOf<StoredAttachment | null>();
      expect(got?.meta).toEqual(meta);
      expect(Buffer.isBuffer(got?.data)).toBe(true);
      expect(got?.data.equals(data)).toBe(true);

      expect(await db.notes.removeAttachment('n', 'photo')).toBe(true);
      expect(await db.notes.removeAttachment('n', 'photo')).toBe(false);
      expect((await db.notes.findOne({ id: 'n' }))?.photo).toBeNull();
      expect(await db.notes.getAttachment('n', 'photo')).toBeNull();
      expect(await db.notes.getAttachment('nope', 'photo')).toBeNull();
    } finally {
      db.close();
    }
  });

  it('handles empty content and accepts every input kind', async () => {
    const db = await openDb();
    try {
      await db.notes.insert({ id: 'n', title: 't' });
      const empty = await db.notes.putAttachment('n', 'photo', new Uint8Array(0), png);
      expect(empty.size).toBe(0);
      expect((await db.notes.getAttachment('n', 'photo'))?.data.length).toBe(0);

      const data = bytes(3 * 1000 + 7, 2);
      const inputs: AttachmentData[] = [
        data,
        new Uint8Array(data),
        data.buffer.slice(data.byteOffset, data.byteOffset + data.length) as ArrayBuffer,
        new Blob([data], { type: 'image/png' }),
        Readable.from([data.subarray(0, 1000), data.subarray(1000)]),
        Readable.toWeb(Readable.from([data])) as ReadableStream<Uint8Array>,
        (async function* () {
          yield await Promise.resolve(data.subarray(0, 5));
          yield data.subarray(5);
        })(),
      ];
      for (const input of inputs) {
        const meta = await db.notes.putAttachment('n', 'photo', input, { mime: 'image/png' });
        expect(meta.sha256).toBe(sha256(data));
        expect((await db.notes.getAttachment('n', 'photo'))?.data.equals(data)).toBe(true);
      }
    } finally {
      db.close();
    }
  });

  it('takes name and type from a File', async () => {
    const db = await openDb();
    try {
      await db.notes.insert({ id: 'n', title: 't' });
      const file = new File([bytes(10)], 'cat.webp', { type: 'image/webp' });
      const meta = await db.notes.putAttachment('n', 'photo', file);
      expect(meta).toMatchObject({ name: 'cat.webp', mime: 'image/webp', size: 10 });
      const renamed = await db.notes.putAttachment('n', 'photo', file, { name: 'dog.webp' });
      expect(renamed.name).toBe('dog.webp');
    } finally {
      db.close();
    }
  });

  it('enforces the field and database size limits', async () => {
    const db = await openDb({ maxAttachmentSize: 64 });
    try {
      await db.notes.insert({ id: 'n', title: 't' });
      await db.notes.putAttachment('n', 'photo', bytes(64), png);
      await expect(db.notes.putAttachment('n', 'photo', bytes(65), png)).rejects.toThrow(
        NookInvalidArgError,
      );
      await expect(db.notes.putAttachment('n', 'photo', bytes(65), png)).rejects.toThrow(
        /attachment too large/,
      );
      // Field maxSize (32) under the database limit (64).
      const txt = { mime: 'text/plain' };
      await db.notes.putAttachment('n', 'doc', bytes(32), txt);
      await expect(db.notes.putAttachment('n', 'doc', bytes(33), txt)).rejects.toThrow(
        /32-byte limit of notes\.doc/,
      );
      // A stream is cut off as soon as it passes the limit.
      let pulled = 0;
      const endless = (async function* () {
        for (;;) {
          pulled++;
          yield await Promise.resolve(bytes(16));
        }
      })();
      await expect(db.notes.putAttachment('n', 'photo', endless, png)).rejects.toThrow(
        /attachment too large/,
      );
      expect(pulled).toBe(5);
    } finally {
      db.close();
    }
  });

  it('rejects bad open options', async () => {
    await expect(open(':memory:', { schema, maxAttachmentSize: -1 })).rejects.toThrow(
      NookInvalidArgError,
    );
  });

  it('reports wrong types, fields and documents', async () => {
    const db = await openDb();
    try {
      await db.notes.insert({ id: 'n', title: 't' });
      await expect(
        db.notes.putAttachment('n', 'photo', bytes(1), { mime: 'text/plain' }),
      ).rejects.toThrow(/does not accept/);
      await expect(db.notes.putAttachment('ghost', 'photo', bytes(1), png)).rejects.toThrow(
        NookInvalidArgError,
      );
      await expect(db.notes.putAttachment('n', 'title' as never, bytes(1), png)).rejects.toThrow(
        NookSchemaError,
      );
      await expect(db.notes.putAttachment('n', 'photo', 42 as never, png)).rejects.toThrow(
        NookInvalidArgError,
      );
      await expect(db.notes.removeAttachment('ghost', 'photo')).rejects.toThrow(
        NookInvalidArgError,
      );
    } finally {
      db.close();
    }
  });

  it('shares identical content between documents', async () => {
    const db = await openDb();
    try {
      await db.notes.insertMany([
        { id: 'a', title: 'a' },
        { id: 'b', title: 'b' },
      ]);
      const data = bytes(1000, 3);
      const a = await db.notes.putAttachment('a', 'photo', data, png);
      const b = await db.notes.putAttachment('b', 'photo', data, png);
      expect(a.sha256).toBe(b.sha256);
      expect(a.id).not.toBe(b.id);
      await db.notes.delete({ id: 'a' });
      expect((await db.notes.getAttachment('b', 'photo'))?.data.equals(data)).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe('openAttachmentStream', () => {
  it('streams the content chunk by chunk', async () => {
    const db = await openDb();
    try {
      await db.notes.insert({ id: 'n', title: 't' });
      const data = bytes(2 * MiB + 5, 4);
      const meta = await db.notes.putAttachment('n', 'photo', data, png);
      const opened = await db.notes.openAttachmentStream('n', 'photo');
      expect(opened?.meta).toEqual(meta);
      const chunks: Buffer[] = [];
      for await (const c of Readable.fromWeb(opened!.stream as never)) chunks.push(c as Buffer);
      expect(chunks.map((c) => c.length)).toEqual([MiB, MiB, 5]);
      expect(Buffer.concat(chunks).equals(data)).toBe(true);
      expect(await db.notes.openAttachmentStream('n', 'doc')).toBeNull();
    } finally {
      db.close();
    }
  });

  it('fails with a conflict when the content is reclaimed mid-stream', async () => {
    const db = await openDb();
    try {
      await db.notes.insert({ id: 'n', title: 't' });
      // Several chunks: the stream reads one ahead of the consumer.
      await db.notes.putAttachment('n', 'photo', bytes(4 * MiB, 5), png);
      const opened = await db.notes.openAttachmentStream('n', 'photo');
      const reader = opened!.stream.getReader();
      expect((await reader.read()).value?.length).toBe(MiB);
      await db.notes.removeAttachment('n', 'photo');
      await expect(
        (async () => {
          for (;;) {
            const r = await reader.read();
            if (r.done) return;
          }
        })(),
      ).rejects.toThrow(NookConflictError);
    } finally {
      db.close();
    }
  });
});

describe('attachments in transactions', () => {
  it('commits content and document together', async () => {
    const db = await openDb();
    try {
      const meta = await db.transaction(async (tx) => {
        await tx.notes.insert({ id: 'n', title: 't' });
        const m = await tx.notes.putAttachment('n', 'photo', bytes(100, 6), png);
        const seen = await tx.notes.getAttachment('n', 'photo');
        expect(seen?.meta).toEqual(m);
        expect(seen?.data.equals(bytes(100, 6))).toBe(true);
        return m;
      });
      expect((await db.notes.findOne({ id: 'n' }))?.photo).toEqual(meta);
      expect((await db.notes.getAttachment('n', 'photo'))?.data.equals(bytes(100, 6))).toBe(true);

      await db.transaction(async (tx) => {
        expect(await tx.notes.removeAttachment('n', 'photo')).toBe(true);
      });
      expect(await db.notes.getAttachment('n', 'photo')).toBeNull();
    } finally {
      db.close();
    }
  });

  it('rolls back with the transaction', async () => {
    const db = await openDb();
    try {
      await db.notes.insert({ id: 'n', title: 't' });
      await expect(
        db.transaction(async (tx) => {
          await tx.notes.putAttachment('n', 'photo', bytes(100), png);
          throw new Error('abort');
        }),
      ).rejects.toThrow('abort');
      expect(await db.notes.getAttachment('n', 'photo')).toBeNull();
      // A failing put leaves the transaction usable.
      await db.transaction(async (tx) => {
        await expect(tx.notes.putAttachment('ghost', 'photo', bytes(1), png)).rejects.toThrow(
          NookInvalidArgError,
        );
        await tx.notes.putAttachment('n', 'photo', bytes(1), png);
      });
      expect((await db.notes.getAttachment('n', 'photo'))?.meta.size).toBe(1);
    } finally {
      db.close();
    }
  });

  it('keeps the put across a replayed transaction', async () => {
    const db = await openDb();
    try {
      await db.notes.insertMany([
        { id: 'n', title: 't' },
        { id: 'm', title: 'm' },
      ]);
      // A write committed outside makes the transaction replay its ops.
      const meta = await db.transaction(async (tx) => {
        const m = await tx.notes.putAttachment('n', 'photo', bytes(10, 7), png);
        await db.notes.update({ id: 'm' }, { title: 'changed' });
        expect((await tx.notes.findOne({ id: 'm' }))?.title).toBe('changed');
        return m;
      });
      // The replay stored the same metadata (same id) the callback saw.
      expect((await db.notes.findOne({ id: 'n' }))?.photo).toEqual(meta);
      expect((await db.notes.getAttachment('n', 'photo'))?.data.equals(bytes(10, 7))).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe('attachments and other features', () => {
  it('a put or remove emits on live queries', async () => {
    const db = await openDb();
    try {
      await db.notes.insert({ id: 'n', title: 't' });
      const lq = db.notes.liveOne('n');
      await lq.ready();
      expect(lq.value?.photo).toBeUndefined();
      const meta = await db.notes.putAttachment('n', 'photo', bytes(5), png);
      await vi.waitFor(() => expect(lq.value?.photo).toEqual(meta));
      await db.notes.removeAttachment('n', 'photo');
      await vi.waitFor(() => expect(lq.value?.photo).toBeNull());
      lq.dispose();
    } finally {
      db.close();
    }
  });

  it('undo restores the previous attachment', async () => {
    const db = await open(':memory:', { schema, undo: true });
    try {
      await db.notes.insert({ id: 'n', title: 't' });
      const first = await db.notes.putAttachment('n', 'photo', bytes(8, 1), png);
      await db.notes.putAttachment('n', 'photo', bytes(8, 2), png);
      await db.undo();
      const got = await db.notes.getAttachment('n', 'photo');
      expect(got?.meta).toEqual(first);
      expect(got?.data.equals(bytes(8, 1))).toBe(true);
    } finally {
      db.close();
    }
  });

  it('backup and restore carry the content', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nookdb-att-'));
    try {
      const db = await openDb();
      await db.notes.insert({ id: 'n', title: 't' });
      const data = bytes(MiB + 3, 8);
      await db.notes.putAttachment('n', 'photo', data, png);
      const file = join(dir, 'a.nbkp');
      await backupToPath(db, file);
      db.close();

      const target = await open(join(dir, 'restored.db'), { schema });
      try {
        await restoreFromPath(target, file);
        expect((await target.notes.getAttachment('n', 'photo'))?.data.equals(data)).toBe(true);
      } finally {
        target.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
