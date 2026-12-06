import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { open, type SchemaShape } from 'nookdb';
import { run } from '../runtime.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

async function cli(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const code = await run(args, { stdout, stderr });
  stdout.end();
  stderr.end();
  return { code, out: await collect(stdout), err: await collect(stderr) };
}

async function collect(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks).toString('utf8');
}

describe('CLI: migrate', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'nook-cli-mig-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('status on fresh DB prints current_version: 0', async () => {
    const dbPath = join(dir, 'app.db');
    const db = await open(dbPath);
    db.close();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const code = await run(['migrate', 'status', dbPath], { stdout, stderr });
    stdout.end();
    stderr.end();
    expect(code).toBe(0);
    const out = await collect(stdout);
    expect(out).toMatch(/current_version:\s*0/);
    expect(out).toMatch(/applied:\s*\[\]/);
  });

  it('up --versions 1,2 then status shows current_version: 2', async () => {
    const dbPath = join(dir, 'app.db');
    const db = await open(dbPath);
    db.close();

    {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const code = await run(['migrate', 'up', dbPath, '--versions', '1,2'], { stdout, stderr });
      stdout.end();
      stderr.end();
      expect(code).toBe(0);
    }
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const code = await run(['migrate', 'status', dbPath], { stdout, stderr });
    stdout.end();
    stderr.end();
    expect(code).toBe(0);
    const out = await collect(stdout);
    expect(out).toMatch(/current_version:\s*2/);
  });

  it('up without --versions → exit 2 (usage error)', async () => {
    const dbPath = join(dir, 'app.db');
    const db = await open(dbPath);
    db.close();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const code = await run(['migrate', 'up', dbPath], { stdout, stderr });
    stdout.end();
    stderr.end();
    expect(code).toBe(2);
  });

  it('rejects --versions with non-numeric token (exit 1)', async () => {
    const dbPath = join(dir, 'app.db');
    const db = await open(dbPath);
    db.close();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const code = await run(['migrate', 'up', dbPath, '--versions', '1,abc,3'], { stdout, stderr });
    stdout.end();
    stderr.end();
    expect(code).toBe(1);
    expect(await collect(stderr)).toMatch(/version|number|invalid/i);
  });

  it('run is the new name of up and records --versions', async () => {
    const dbPath = join(dir, 'app.db');
    const db = await open(dbPath);
    db.close();
    expect((await cli(['migrate', 'run', dbPath, '--versions', '1,3'])).code).toBe(0);
    const { out } = await cli(['migrate', 'status', dbPath]);
    expect(out).toMatch(/current_version:\s*3/);
    expect(out).toMatch(/applied:\s*\[1, 3\]/);
  });

  it('status --migrations lists the pending versions of a migrations module', async () => {
    const dbPath = join(dir, 'app.db');
    const db = await open(dbPath);
    db.close();
    const { code, out } = await cli([
      'migrate',
      'status',
      dbPath,
      '--migrations',
      join(FIXTURES, 'migrations.mjs'),
    ]);
    expect(code).toBe(0);
    expect(out).toMatch(/applied:\s*\[\]/);
    expect(out).toMatch(/pending:\s*\[1, 2\]/);
  });

  it('run --migrations runs the pending migrations of a module, once', async () => {
    const dbPath = join(dir, 'app.db');
    const mod = join(FIXTURES, 'migrations.mjs');
    const first = await cli(['migrate', 'run', dbPath, '--migrations', mod]);
    expect(first.code).toBe(0);
    expect(first.out).toMatch(/Ran 2 migration\(s\): 1, 2/);

    const again = await cli(['migrate', 'up', dbPath, '--migrations', mod]);
    expect(again.code).toBe(0);
    expect(again.out).toMatch(/No pending migrations/);

    const status = await cli(['migrate', 'status', dbPath, '--migrations', mod]);
    expect(status.out).toMatch(/current_version:\s*2/);
    expect(status.out).toMatch(/pending:\s*\[\]/);

    const { schema } = (await import(mod)) as { schema: SchemaShape };
    const db = await open(dbPath, { schema });
    try {
      const notes = (db as unknown as Record<string, { find(): Promise<unknown[]> }>).notes;
      expect(await notes?.find()).toEqual([{ id: 'welcome', title: 'Welcome', pinned: true }]);
    } finally {
      db.close();
    }
  });

  it('accepts a module whose default export carries schema and migrations', async () => {
    const dbPath = join(dir, 'app.db');
    const r = await cli([
      'migrate',
      'run',
      dbPath,
      '--migrations',
      join(FIXTURES, 'migrations-default.mjs'),
    ]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/Ran 1 migration\(s\): 1/);
  });

  it('a failing migration exits 1 and names the version', async () => {
    const dbPath = join(dir, 'app.db');
    const r = await cli([
      'migrate',
      'run',
      dbPath,
      '--migrations',
      join(FIXTURES, 'migrations-failing.mjs'),
    ]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/migration 1 failed: nope/);
  });

  it('run with both --migrations and --versions is a usage error', async () => {
    const dbPath = join(dir, 'app.db');
    const r = await cli([
      'migrate',
      'run',
      dbPath,
      '--versions',
      '1',
      '--migrations',
      join(FIXTURES, 'migrations.mjs'),
    ]);
    expect(r.code).toBe(2);
  });

  it('a module without a migrations array exits 1', async () => {
    const dbPath = join(dir, 'app.db');
    const r = await cli(['migrate', 'status', dbPath, '--migrations', join(FIXTURES, 'nope.mjs')]);
    expect(r.code).toBe(1);
  });
});
