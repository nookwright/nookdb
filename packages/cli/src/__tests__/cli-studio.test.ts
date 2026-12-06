import { execa } from 'execa';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cli, USERS_SCHEMA, user, withDb } from './helpers.js';

const BIN = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'nookdb.mjs');

describe('CLI: studio', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'nook-cli-studio-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('is listed in the help with its options', async () => {
    expect((await cli(['--help'])).out).toMatch(/studio \[options\] <db>/);
    const { out } = await cli(['studio', '--help']);
    expect(out).toMatch(/--schema <module>/);
    expect(out).toMatch(/--write/);
    expect(out).toMatch(/--change-log/);
    expect(out).toMatch(/--port <n>/);
    expect(out).toMatch(/--no-open/);
  });

  it('requires --schema', async () => {
    const { code, err } = await cli(['studio', join(dir, 'app.db')]);
    expect(code).toBe(1);
    expect(err).toMatch(/--schema <module> is required/);
  });

  it('rejects a bad --port', async () => {
    const { code, err } = await cli([
      'studio',
      join(dir, 'app.db'),
      '--schema',
      USERS_SCHEMA,
      '--port',
      'x',
    ]);
    expect(code).toBe(1);
    expect(err).toMatch(/--port must be an integer/);
  });

  it('exits 1 when the database does not exist', async () => {
    const { code, err } = await cli([
      'studio',
      join(dir, 'absent.db'),
      '--schema',
      USERS_SCHEMA,
      '--no-open',
    ]);
    expect(code).toBe(1);
    expect(err).toMatch(/database file not found/);
  });

  it('serves the database read-only on a tokenised loopback URL', async () => {
    const dbPath = join(dir, 'app.db');
    await withDb(dbPath, async (db) => {
      await db.users.insert(user(1));
      await db.users.insert(user(2));
    });
    const child = execa('node', [BIN, 'studio', dbPath, '--schema', USERS_SCHEMA, '--no-open']);
    try {
      const url = await new Promise<string>((resolveUrl, reject) => {
        let out = '';
        child.stdout.on('data', (c: Buffer) => {
          out += c.toString('utf8');
          const m = /http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{43}\//.exec(out);
          if (m) resolveUrl(m[0]);
        });
        child.catch(reject);
      });
      const post = (method: string, params: unknown[] = []) =>
        fetch(new URL('api', url), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ method, params }),
        });
      const counts = await post('counts');
      expect(await counts.json()).toEqual({ ok: true, value: { notes: 0, users: 2 } });
      expect((await post('remove', ['users', 'u1'])).status).toBe(403);
      expect((await fetch(new URL('/', url))).status).toBe(404);
    } finally {
      child.kill();
      await child.catch(() => undefined);
    }
  });
});
