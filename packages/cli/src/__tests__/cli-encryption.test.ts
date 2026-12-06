import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { open } from 'nookdb';
import { run } from '../runtime.js';
import { fixtureSchema, user, USERS_SCHEMA, type CliResult } from './helpers.js';

const MARKER = 'CLISECRETNAMEMARKER';

async function cli(args: string[], env: NodeJS.ProcessEnv = {}): Promise<CliResult> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const chunks = { out: [] as Buffer[], err: [] as Buffer[] };
  stdout.on('data', (c: Buffer) => chunks.out.push(c));
  stderr.on('data', (c: Buffer) => chunks.err.push(c));
  const code = await run(args, { stdout, stderr, env });
  return {
    code,
    out: Buffer.concat(chunks.out).toString('utf8'),
    err: Buffer.concat(chunks.err).toString('utf8'),
  };
}

describe('CLI: encryption keys', () => {
  let dir: string;
  let key: Buffer;
  let keyFile: string;
  let dbPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'nook-cli-enc-'));
    key = randomBytes(32);
    keyFile = join(dir, 'db.key');
    await writeFile(keyFile, key);
    dbPath = join(dir, 'app.db');
    const db = await open(dbPath, { schema: await fixtureSchema(), encryption: { key } });
    await (db as unknown as { users: { insert(d: unknown): Promise<void> } }).users.insert(
      user(1, { name: MARKER }),
    );
    db.close();
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('refuses an encrypted database without a key and says how to pass one', async () => {
    for (const args of [
      ['inspect', dbPath],
      ['backup', dbPath, join(dir, 'b.nbkp')],
      ['export', dbPath, '--collection', 'users'],
      ['migrate', 'status', dbPath],
    ]) {
      const r = await cli(args);
      expect(r.code, args.join(' ')).toBe(1);
      expect(r.err).toMatch(/\[encryption\] .*is encrypted.*--key-file <path> or set NOOKDB_KEY/);
    }
  });

  it('opens it with --key-file (raw, hex or base64) or NOOKDB_KEY', async () => {
    let r = await cli(['inspect', dbPath, '--key-file', keyFile]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/users\s+1 entry/);

    const hexFile = join(dir, 'hex.key');
    await writeFile(hexFile, `${key.toString('hex')}\n`);
    r = await cli(['export', dbPath, '--collection', 'users', '--key-file', hexFile]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(MARKER);

    r = await cli(['export', dbPath, '--collection', 'users', '--schema', USERS_SCHEMA], {
      NOOKDB_KEY: key.toString('base64'),
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain(MARKER);

    r = await cli(['migrate', 'run', dbPath, '--versions', '1'], {
      NOOKDB_KEY: key.toString('hex'),
    });
    expect(r.code).toBe(0);
  });

  it('reports a wrong key and a malformed key without echoing them', async () => {
    let r = await cli(['inspect', dbPath], { NOOKDB_KEY: randomBytes(32).toString('hex') });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/\[encryption\] .*wrong encryption key/);

    r = await cli(['inspect', dbPath], { NOOKDB_KEY: 'not-a-key-SECRET' });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/\[invalid_arg\] \$NOOKDB_KEY must hold a 32-byte encryption key/);
    expect(r.err).not.toContain('not-a-key-SECRET');
  });

  it('never takes a key as an argument value', async () => {
    const r = await cli(['inspect', dbPath, '--key', key.toString('hex')]);
    expect(r.code).toBe(2);
  });

  it('keeps backups encrypted and restores them with the right key', async () => {
    const bk = join(dir, 'b.nbkp');
    expect((await cli(['backup', dbPath, bk, '--key-file', keyFile])).code).toBe(0);
    expect((await readFile(bk)).includes(Buffer.from(MARKER))).toBe(false);

    // Into a new database under another key: the backup key is needed.
    const other = join(dir, 'other.db');
    const otherKey = join(dir, 'other.key');
    await writeFile(otherKey, randomBytes(32));
    let r = await cli(['restore', bk, other, '--create', '--key-file', otherKey]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/--backup-key-file <path> or set NOOKDB_BACKUP_KEY/);
    r = await cli(['restore', bk, other, '--create', '--key-file', otherKey], {
      NOOKDB_BACKUP_KEY: key.toString('hex'),
    });
    expect(r.code).toBe(0);
    expect((await readFile(other)).includes(Buffer.from(MARKER))).toBe(false);

    // Decrypting: restore into an unencrypted database with the backup key.
    const plain = join(dir, 'plain.db');
    r = await cli(['restore', bk, plain, '--create']);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/\[encryption\] .*the backup is encrypted/);
    r = await cli(['restore', bk, plain, '--create', '--backup-key-file', keyFile]);
    expect(r.code).toBe(0);
    r = await cli(['export', plain, '--collection', 'users']);
    expect(r.out).toContain(MARKER);
  });

  it('encrypts an unencrypted database through backup and restore', async () => {
    const plain = join(dir, 'p.db');
    const db = await open(plain);
    await db.put('c', Buffer.from('k'), Buffer.from(MARKER));
    db.close();
    const bk = join(dir, 'p.nbkp');
    expect((await cli(['backup', plain, bk])).code).toBe(0);
    const enc = join(dir, 'enc.db');
    const r = await cli(['restore', bk, enc, '--create', '--key-file', keyFile]);
    expect(r.code).toBe(0);
    expect((await readFile(enc)).includes(Buffer.from(MARKER))).toBe(false);
    const again = await open(enc, { encryption: { key } });
    expect((await again.get('c', Buffer.from('k')))?.toString()).toBe(MARKER);
    again.close();
  });

  it('imports into an encrypted database', async () => {
    const file = join(dir, 'in.json');
    await writeFile(file, JSON.stringify([user(2)]));
    const r = await cli([
      'import',
      dbPath,
      file,
      '--collection',
      'users',
      '--schema',
      USERS_SCHEMA,
      '--key-file',
      keyFile,
    ]);
    expect(r.code, r.err).toBe(0);
    const out = await cli(['inspect', dbPath, '--key-file', keyFile]);
    expect(out.out).toMatch(/users\s+2 entries/);
  });
});
