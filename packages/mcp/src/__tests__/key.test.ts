import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NookEncryptionError, NookInvalidArgError, open, s } from 'nookdb';
import {
  createNookMcpServer,
  decodeKeyText,
  errorKind,
  loadEncryptionKey,
  main,
  parseServerArgs,
  readKeyFile,
} from '../index.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'nook-mcp-key-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const key = Buffer.alloc(32, 0xab);

describe('encryption keys', () => {
  it('decodes hex and base64 key text, and reads raw key files', async () => {
    expect(decodeKeyText(key.toString('hex'), 'x').equals(key)).toBe(true);
    expect(decodeKeyText(` ${key.toString('base64')}\n`, 'x').equals(key)).toBe(true);
    expect(decodeKeyText(key.toString('base64url'), 'x').equals(key)).toBe(true);
    const raw = join(dir, 'raw.key');
    await writeFile(raw, key);
    expect((await readKeyFile(raw)).equals(key)).toBe(true);
    const hex = join(dir, 'hex.key');
    await writeFile(hex, `${key.toString('hex')}\n`);
    expect((await readKeyFile(hex)).equals(key)).toBe(true);
  });

  it('rejects bad keys without echoing them', async () => {
    const secret = 'notakeySECRETTEXT';
    const err = (() => {
      try {
        decodeKeyText(secret, '$NOOKDB_KEY');
      } catch (e) {
        return e;
      }
      return undefined;
    })();
    expect(err).toBeInstanceOf(NookInvalidArgError);
    expect((err as Error).message).not.toContain(secret);
    expect(() => decodeKeyText('ab'.repeat(31), 'x')).toThrow(NookInvalidArgError);
    const bad = join(dir, 'bad.key');
    await writeFile(bad, secret);
    const fileErr = await readKeyFile(bad).catch((e: unknown) => e);
    expect(fileErr).toBeInstanceOf(NookInvalidArgError);
    expect((fileErr as Error).message).not.toContain(secret);
    await expect(readKeyFile(join(dir, 'absent.key'))).rejects.toThrow(/cannot read key file/);
  });

  it('prefers the key file over the environment', async () => {
    const file = join(dir, 'k');
    await writeFile(file, key);
    const other = Buffer.alloc(32, 1).toString('hex');
    expect((await loadEncryptionKey(file, { NOOKDB_KEY: other }))?.equals(key)).toBe(true);
    expect((await loadEncryptionKey(undefined, { NOOKDB_KEY: other }))?.[0]).toBe(1);
    expect(await loadEncryptionKey(undefined, {})).toBeUndefined();
  });

  it('parses --key-file', () => {
    expect(parseServerArgs(['db', '--key-file', 'k'])).toMatchObject({ keyFile: 'k' });
    expect(() => parseServerArgs(['db', '--key', 'abc'])).toThrow(NookInvalidArgError);
  });

  it('opens an encrypted database with the key and refuses it without', async () => {
    const path = join(dir, 'enc.db');
    const schema = { notes: s.collection({ id: s.id(), text: s.string() }) };
    const k = randomBytes(32);
    const db = await open(path, { schema, encryption: { key: k } });
    await db.notes.insert({ id: 'n1', text: 'hi' });
    db.close();

    const server = await createNookMcpServer({ path, schema, encryptionKey: k });
    expect(server.mode).toBe('typed');
    await server.close();
    const raw = await createNookMcpServer({ path, encryptionKey: k });
    await raw.close();

    const refused = await createNookMcpServer({ path }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(NookEncryptionError);
    expect(errorKind(refused)).toBe('encryption');

    const stderr = new PassThrough();
    const chunks: Buffer[] = [];
    stderr.on('data', (c: Buffer) => chunks.push(c));
    expect(await main([path], stderr, {})).toBe(1);
    const text = Buffer.concat(chunks).toString('utf8');
    expect(text).toMatch(/\[encryption\] .*is encrypted.*--key-file <path> or set NOOKDB_KEY/);
  });
});
