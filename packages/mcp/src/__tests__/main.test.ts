import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NookConflictError, NookError, open } from 'nookdb';
import { errorKind, formatError, main, runStdioServer } from '../index.js';

function capture(): { stream: PassThrough; text: () => string } {
  const stream = new PassThrough();
  const chunks: Buffer[] = [];
  stream.on('data', (c: Buffer) => chunks.push(c));
  return { stream, text: () => Buffer.concat(chunks).toString('utf8') };
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'nook-mcp-main-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('main (nookdb-mcp binary)', () => {
  it('prints usage for --help and exits 0', async () => {
    const err = capture();
    expect(await main(['--help'], err.stream)).toBe(0);
    expect(err.text()).toMatch(/Usage: nookdb-mcp <db-path>/);
  });

  it('exits 2 on a usage error', async () => {
    const err = capture();
    expect(await main([], err.stream)).toBe(2);
    expect(err.text()).toMatch(/\[invalid_arg\] missing the database path/);
  });

  it('exits 1 when the database cannot be opened', async () => {
    const err = capture();
    expect(await main([join(dir, 'absent.db')], err.stream)).toBe(1);
    expect(err.text()).toMatch(/\[invalid_arg\] database file not found/);
  });

  it('exits 1 for --write without --schema', async () => {
    const err = capture();
    expect(await main([join(dir, 'absent.db'), '--write'], err.stream)).toBe(1);
    expect(err.text()).toMatch(/--write needs --schema/);
  });
});

describe('runStdioServer', () => {
  it('answers JSON-RPC over the given streams and releases the file when stdin ends', async () => {
    const dbPath = join(dir, 'app.db');
    const db = await open(dbPath);
    await db.put('notes', Buffer.from('n1'), Buffer.from(JSON.stringify({ id: 'n1', text: 'hi' })));
    db.close();

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const lines: string[] = [];
    let buffer = '';
    stdout.on('data', (c: Buffer) => {
      buffer += c.toString('utf8');
      let i;
      while ((i = buffer.indexOf('\n')) >= 0) {
        lines.push(buffer.slice(0, i));
        buffer = buffer.slice(i + 1);
      }
    });
    const running = runStdioServer({ path: dbPath, stdin, stdout });
    const send = (msg: unknown): void => {
      stdin.write(JSON.stringify(msg) + '\n');
    };
    const waitFor = async (id: number): Promise<{ result?: unknown }> => {
      for (let tries = 0; tries < 200; tries++) {
        const hit = lines
          .map((l) => JSON.parse(l) as { id?: number; result?: unknown })
          .find((m) => m.id === id);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`no response for request ${String(id)}`);
    };

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'stdio-test', version: '0.0.0' },
      },
    });
    const init = (await waitFor(1)) as { result: { serverInfo: { name: string } } };
    expect(init.result.serverInfo.name).toBe('nookdb');
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'count', arguments: { collection: 'notes' } },
    });
    const count = (await waitFor(2)) as { result: { content: { text: string }[] } };
    expect(JSON.parse(count.result.content[0]!.text)).toEqual({ collection: 'notes', count: 1 });

    // A request still in flight when stdin ends is answered before closing.
    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'find', arguments: { collection: 'notes' } },
    });
    stdin.end();
    await running;
    const last = (await waitFor(3)) as { result: { content: { text: string }[] } };
    expect(JSON.parse(last.result.content[0]!.text)).toMatchObject({ returned: 1 });
    // The file is free again.
    const again = await open(dbPath);
    again.close();
  });
});

describe('error mapping', () => {
  it('names the nookdb error kind', () => {
    expect(errorKind(new NookConflictError('dup'))).toBe('conflict');
    expect(errorKind(new NookError('x'))).toBe('error');
    expect(errorKind(new TypeError('x'))).toBe('internal');
    expect(formatError(new NookConflictError('duplicate value'))).toBe(
      '[conflict] duplicate value',
    );
  });
});
