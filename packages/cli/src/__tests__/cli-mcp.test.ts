import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run } from '../runtime.js';

async function runCli(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  stdout.on('data', (c: Buffer) => out.push(c));
  stderr.on('data', (c: Buffer) => err.push(c));
  const code = await run(argv, { stdout, stderr });
  return {
    code,
    out: Buffer.concat(out).toString('utf8'),
    err: Buffer.concat(err).toString('utf8'),
  };
}

describe('CLI: mcp', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'nook-cli-mcp-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('is listed in the help', async () => {
    const { code, out } = await runCli(['--help']);
    expect(code).toBe(0);
    expect(out).toMatch(/mcp \[options\] <db>/);
  });

  it('documents its options', async () => {
    const { out } = await runCli(['mcp', '--help']);
    expect(out).toMatch(/--schema <module>/);
    expect(out).toMatch(/--write/);
    expect(out).toMatch(/--max-results <n>/);
  });

  it('exits 1 without starting when the database does not exist', async () => {
    const { code, err } = await runCli(['mcp', join(dir, 'absent.db')]);
    expect(code).toBe(1);
    expect(err).toMatch(/database file not found/);
  });

  it('exits 1 for a bad --max-results', async () => {
    const { code, err } = await runCli(['mcp', join(dir, 'absent.db'), '--max-results', 'lots']);
    expect(code).toBe(1);
    expect(err).toMatch(/--max-results must be a positive integer/);
  });

  it('missing <db> is a usage error', async () => {
    const { code } = await runCli(['mcp']);
    expect(code).toBe(2);
  });
});
