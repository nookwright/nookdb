import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it } from 'vitest';
import {
  ENCRYPTION_KEY_BYTES,
  NookEncryptionError,
  NookError,
  NookInvalidArgError,
  NookSchemaError,
  open,
  RESERVED_COLLECTION_NAMES,
  s,
  toDescriptor,
  type EncryptionOptions,
  type RestoreOptions,
} from '../index.js';
import { mapNativeError } from '../errors.js';

const schema = {
  notes: s
    .collection({
      id: s.id(),
      title: s.string().plaintext().searchable(),
      body: s.string(),
      tag: s.string(),
      at: s.number().plaintext(),
    })
    .index('tag')
    .index('at'),
};

const MARKER = 'TOPSECRETBODYMARKER';

describe('encryption at rest', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'nook-enc-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('round-trips documents and keeps them off the disk in clear', async () => {
    const key = randomBytes(32);
    const path = join(dir, 'a.nookdb');
    const db = await open(path, { schema, encryption: { key } });
    await db.notes.insert({ id: 'n1', title: 'hello world', body: MARKER, tag: 'x', at: 2 });
    await db.notes.insert({ id: 'n2', title: 'other', body: 'b', tag: 'y', at: 1 });
    expect(await db.notes.find({ tag: 'x' })).toHaveLength(1);
    expect(
      (await db.notes.find({ at: { $gte: 1 } }, { sort: { at: 'asc' } })).map((n) => n.id),
    ).toEqual(['n2', 'n1']);
    expect((await db.notes.search('hello')).map((h) => h.doc.id)).toEqual(['n1']);
    db.close();

    const bytes = await readFile(path);
    expect(bytes.includes(Buffer.from(MARKER))).toBe(false);

    const again = await open(path, { schema, encryption: { key } });
    expect((await again.notes.findOne({ id: 'n1' }))?.body).toBe(MARKER);
    again.close();
  });

  it('does not modify the caller key', async () => {
    const key = randomBytes(32);
    const copy = Buffer.from(key);
    const db = await open(':memory:', { schema, encryption: { key } });
    db.close();
    expect(key.equals(copy)).toBe(true);
  });

  it('accepts a plain Uint8Array key', async () => {
    const key = new Uint8Array(32).fill(7);
    const db = await open(':memory:', { schema, encryption: { key } });
    await db.notes.insert({ id: 'n', title: 't', body: 'b', tag: 't', at: 0 });
    expect(await db.notes.count()).toBe(1);
    db.close();
  });

  it('throws NookEncryptionError for a wrong, missing or unexpected key', async () => {
    const enc = join(dir, 'enc.nookdb');
    const plain = join(dir, 'plain.nookdb');
    const db = await open(enc, { schema, encryption: { key: randomBytes(32) } });
    await db.notes.insert({ id: 'n', title: 't', body: 'b', tag: 't', at: 0 });
    db.close();
    const p = await open(plain, { schema });
    await p.notes.insert({ id: 'n', title: 't', body: 'b', tag: 't', at: 0 });
    p.close();

    const wrong = await open(enc, { schema, encryption: { key: randomBytes(32) } }).catch(
      (e: unknown) => e,
    );
    expect(wrong).toBeInstanceOf(NookEncryptionError);
    expect(wrong).toBeInstanceOf(NookError);
    expect((wrong as Error).message).toMatch(/wrong encryption key/);
    expect((wrong as Error).name).toBe('NookEncryptionError');

    await expect(open(enc, { schema })).rejects.toBeInstanceOf(NookEncryptionError);
    await expect(open(enc)).rejects.toBeInstanceOf(NookEncryptionError);
    await expect(
      open(plain, { schema, encryption: { key: randomBytes(32) } }),
    ).rejects.toBeInstanceOf(NookEncryptionError);
  });

  it('validates the key before opening anything', async () => {
    for (const key of [Buffer.alloc(16), Buffer.alloc(33), new Uint8Array(0)]) {
      await expect(open(join(dir, 'x.nookdb'), { schema, encryption: { key } })).rejects.toThrow(
        NookInvalidArgError,
      );
    }
    await expect(
      open(join(dir, 'x.nookdb'), { schema, encryption: { key: 'k'.repeat(32) as never } }),
    ).rejects.toThrow(NookInvalidArgError);
    await expect(
      open(join(dir, 'x.nookdb'), { schema, encryption: null as never }),
    ).rejects.toThrow(NookInvalidArgError);
    const err = await open(join(dir, 'x.nookdb'), {
      schema,
      encryption: { key: Buffer.alloc(31, 0x41) },
    }).catch((e: unknown) => e);
    expect((err as Error).message).toBe('encryption.key must be exactly 32 bytes, got 31');
  });

  it('refuses a searchable field that is not plaintext', async () => {
    const bad = { notes: s.collection({ id: s.id(), body: s.string().searchable() }) };
    const err = await open(':memory:', { schema: bad, encryption: { key: randomBytes(32) } }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(NookSchemaError);
    expect((err as Error).message).toMatch(/\.plaintext\(\)/);
  });

  it('range queries on an encrypted field still return the right documents', async () => {
    const db = await open(':memory:', { schema, encryption: { key: randomBytes(32) } });
    for (const [id, tag] of [
      ['a', 'apple'],
      ['b', 'banana'],
      ['c', 'avocado'],
    ] as const) {
      await db.notes.insert({ id, title: id, body: id, tag, at: 0 });
    }
    expect((await db.notes.find({ tag: { $startsWith: 'a' } })).map((n) => n.id)).toEqual([
      'a',
      'c',
    ]);
    expect((await db.notes.explain({ tag: 'apple' })).kind).toBe('eq');
    db.close();
  });

  it('rekeys an open database', async () => {
    const path = join(dir, 'rk.nookdb');
    const k1 = randomBytes(32);
    const k2 = randomBytes(32);
    const db = await open(path, { schema, encryption: { key: k1 } });
    await db.notes.insert({ id: 'n', title: 't', body: 'b', tag: 'x', at: 0 });
    await db.rekey(k2);
    expect(await db.notes.count({ tag: 'x' })).toBe(1);
    db.close();
    await expect(open(path, { schema, encryption: { key: k1 } })).rejects.toBeInstanceOf(
      NookEncryptionError,
    );
    const again = await open(path, { schema, encryption: { key: k2 } });
    await expect(again.rekey(Buffer.alloc(3))).rejects.toThrow(NookInvalidArgError);
    await again.rekey(null);
    again.close();
    const plain = await open(path, { schema });
    await expect(plain.rekey(k1)).rejects.toBeInstanceOf(NookEncryptionError);
    expect(await plain.notes.count()).toBe(1);
    plain.close();
  });

  it('keeps backups encrypted and restores them with the key', { timeout: 15_000 }, async () => {
    const k1 = randomBytes(32);
    const src = await open(join(dir, 'src.nookdb'), { schema, encryption: { key: k1 } });
    await src.notes.insert({ id: 'n', title: 't', body: MARKER, tag: 'x', at: 0 });
    const bk = join(dir, 'b.nbkp');
    await src.backup(bk);
    src.close();
    expect((await readFile(bk)).includes(Buffer.from(MARKER))).toBe(false);

    const other = await open(join(dir, 'other.nookdb'), {
      schema,
      encryption: { key: randomBytes(32) },
    });
    await expect(other.restore(bk)).rejects.toBeInstanceOf(NookEncryptionError);
    const opts: RestoreOptions = { encryptionKey: k1 };
    await other.restore(bk, opts);
    expect((await other.notes.findOne({ tag: 'x' }))?.body).toBe(MARKER);
    other.close();

    const plain = await open(join(dir, 'plain.nookdb'), { schema });
    await expect(plain.restore(bk)).rejects.toBeInstanceOf(NookEncryptionError);
    await expect(plain.restore(bk, { encryptionKey: Buffer.alloc(2) })).rejects.toThrow(
      NookInvalidArgError,
    );
    await plain.restore(bk, { encryptionKey: k1 });
    expect(await plain.notes.count()).toBe(1);
    plain.close();
  });

  it('works on the bytes-level overload', async () => {
    const key = randomBytes(32);
    const path = join(dir, 'bytes.nookdb');
    const db = await open(path, { encryption: { key } });
    await db.put('c', Buffer.from('k'), Buffer.from(MARKER));
    expect((await db.get('c', Buffer.from('k')))?.toString()).toBe(MARKER);
    db.close();
    await expect(open(path)).rejects.toBeInstanceOf(NookEncryptionError);
    const again = await open(path, { encryption: { key } });
    expect((await again.listCollection('c')).map((e) => e.key.toString())).toEqual(['k']);
    again.close();
  });

  it('maps the [encryption] prefix and exposes the types', () => {
    expect(mapNativeError(new Error('[encryption] wrong encryption key'))).toBeInstanceOf(
      NookEncryptionError,
    );
    expect(ENCRYPTION_KEY_BYTES).toBe(32);
    expect(RESERVED_COLLECTION_NAMES).toContain('rekey');
    expectTypeOf<EncryptionOptions['key']>().toEqualTypeOf<Uint8Array>();
    const desc = JSON.parse(toDescriptor(schema)) as { notes: { fields: unknown[] } };
    expect(desc.notes.fields).toContainEqual({
      name: 'at',
      type: 'number',
      plaintext: true,
    });
    // `.plaintext()` keeps the builder's own methods.
    const b = s.string().plaintext().email().min(3);
    expect(b._state).toMatchObject({ plaintext: true, email: true, min: 3 });
  });
});
