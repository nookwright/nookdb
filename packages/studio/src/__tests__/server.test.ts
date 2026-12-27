import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { NookEncryptionError, open, s } from 'nookdb';
import { startStudioServer, type StudioServer } from '../server/server.js';
import { schema, user } from './fixtures/schema.js';

interface Res {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** A raw HTTP request, so tests can set any Host or Origin header. */
function http(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: { Host: `127.0.0.1:${String(port)}`, ...options.headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function api(
  server: StudioServer,
  method: string,
  params: unknown[] = [],
  headers: Record<string, string> = {},
) {
  return http(server.port, `/${server.token}/api`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ method, params }),
  });
}

let dir: string;
let uiDir: string;
let dbPath: string;
const servers: StudioServer[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'nook-studio-'));
  uiDir = join(dir, 'ui');
  await mkdir(join(uiDir, 'assets'), { recursive: true });
  await writeFile(join(uiDir, 'index.html'), '<!doctype html><title>studio</title>');
  await writeFile(join(uiDir, 'assets', 'app.js'), 'console.log(1)');
  await writeFile(join(dir, 'secret.txt'), 'do not serve');
  dbPath = join(dir, 'app.db');
  const db = await open(dbPath, { schema });
  await db.users.insertMany([user(1), user(2)]);
  db.close();
});

afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  await rm(dir, { recursive: true, force: true });
});

async function start(write = false): Promise<StudioServer> {
  const server = await startStudioServer({ path: dbPath, schema, write, uiDir });
  servers.push(server);
  return server;
}

describe('Studio server', () => {
  it('listens on 127.0.0.1 with a random port and a long random token in the URL', async () => {
    const a = await start();
    expect(a.url).toBe(`http://127.0.0.1:${String(a.port)}/${a.token}/`);
    expect(a.port).toBeGreaterThan(0);
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    await a.close();
    servers.length = 0;
    const b = await start();
    expect(b.token).not.toBe(a.token);
  });

  it('is not reachable on other addresses', async () => {
    const server = await start();
    const reached = await new Promise<boolean>((resolve) => {
      const sock = connect({ host: '::1', port: server.port });
      sock.once('connect', () => {
        sock.destroy();
        resolve(true);
      });
      sock.once('error', () => resolve(false));
    });
    expect(reached).toBe(false);
  });

  it('answers 404 to every request without the token', async () => {
    const server = await start();
    for (const path of [
      '/',
      '/index.html',
      '/assets/app.js',
      '/api',
      '/events',
      `/${server.token.slice(0, -1)}/`,
      `/${server.token}x/`,
      `/x${server.token}/api`,
    ]) {
      const res = await http(server.port, path);
      expect(res.status, path).toBe(404);
      expect(res.body, path).toBe('Not found');
    }
    const post = await http(server.port, '/api', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"method":"counts"}',
    });
    expect(post.status).toBe(404);
  });

  it('serves the page and assets under the token, with strict headers', async () => {
    const server = await start();
    const page = await http(server.port, `/${server.token}/`);
    expect(page.status).toBe(200);
    expect(page.body).toContain('studio');
    expect(page.headers['content-security-policy']).toContain("default-src 'none'");
    expect(page.headers['referrer-policy']).toBe('no-referrer');
    expect(page.headers['x-frame-options']).toBe('DENY');
    expect(page.headers['cache-control']).toBe('no-store');
    expect((await http(server.port, `/${server.token}/assets/app.js`)).status).toBe(200);
    const bare = await http(server.port, `/${server.token}`);
    expect(bare.status).toBe(308);
    expect(bare.headers.location).toBe(`/${server.token}/`);
  });

  it('rejects UI links that resolve outside the asset directory', async () => {
    await symlink(dir, join(uiDir, 'outside'), 'junction');
    const server = await start();
    const res = await http(server.port, '/' + server.token + '/outside/secret.txt');
    expect(res.status).toBe(404);
    expect(res.body).not.toContain('do not serve');
  });

  it('never serves files outside the UI directory', async () => {
    const server = await start();
    for (const path of [
      '/../secret.txt',
      '/%2e%2e/secret.txt',
      '/..%2fsecret.txt',
      '/assets/../../secret.txt',
      '/..%5csecret.txt',
      '/assets%5c..%5c..%5csecret.txt',
      '/%2e%2e%2f%2e%2e%2fsecret.txt',
      '/index.html%00',
    ]) {
      const res = await http(server.port, `/${server.token}${path}`);
      expect(res.status, path).toBe(404);
      expect(res.body).not.toContain('do not serve');
    }
  });

  it('refuses a foreign Host header (DNS rebinding)', async () => {
    const server = await start();
    const res = await http(server.port, `/${server.token}/`, {
      headers: { Host: `evil.example:${String(server.port)}` },
    });
    expect(res.status).toBe(421);
    const ok = await http(server.port, `/${server.token}/`, {
      headers: { Host: `localhost:${String(server.port)}` },
    });
    expect(ok.status).toBe(200);
  });

  it('takes API calls only as JSON POSTs from its own origin', async () => {
    const server = await start();
    expect((await http(server.port, `/${server.token}/api`)).status).toBe(405);
    const plain = await http(server.port, `/${server.token}/api`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: '{"method":"counts"}',
    });
    expect(plain.status).toBe(415);
    const foreign = await api(server, 'counts', [], { Origin: 'https://evil.example' });
    expect(foreign.status).toBe(403);
    const own = await api(server, 'counts', [], {
      Origin: `http://127.0.0.1:${String(server.port)}`,
    });
    expect(own.status).toBe(200);
    expect(JSON.parse(own.body)).toEqual({ ok: true, value: { posts: 0, users: 2 } });
  });

  it('reports errors with their kind', async () => {
    const server = await start();
    const unknown = await api(server, 'drop');
    expect(unknown.status).toBe(400);
    expect(JSON.parse(unknown.body).error).toMatchObject({ kind: 'invalid_arg' });
    const bad = await api(server, 'find', ['nope', { limit: 10, offset: 0 }]);
    expect(JSON.parse(bad.body).error.message).toMatch(/unknown collection/);
    const junk = await http(server.port, `/${server.token}/api`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not json',
    });
    expect(junk.status).toBe(400);
  });

  it('is read-only by default: writes get 403 and change nothing', async () => {
    const server = await start();
    const info = JSON.parse((await api(server, 'info')).body).value;
    expect(info.write).toBe(false);
    for (const [method, params] of [
      ['insert', ['users', user(9)]],
      ['update', ['users', 'u01', user(1, { name: 'X' })]],
      ['remove', ['users', 'u01']],
    ] as const) {
      const res = await api(server, method, [...params]);
      expect(res.status, method).toBe(403);
      expect(JSON.parse(res.body).error.kind).toBe('forbidden');
    }
    await server.close();
    servers.length = 0;
    const db = await open(dbPath, { schema });
    expect(await db.users.count()).toBe(2);
    expect((await db.users.findOne({ id: 'u01' }))!.name).toBe('User 1');
    db.close();
  });

  it('writes with --write and tells open pages about the commit', async () => {
    const server = await start(true);
    const events = await new Promise<{ chunks: string[]; close: () => void }>((resolve, reject) => {
      const chunks: string[] = [];
      const req = request(
        {
          host: '127.0.0.1',
          port: server.port,
          path: `/${server.token}/events`,
          headers: { Host: `127.0.0.1:${String(server.port)}` },
        },
        (res) => {
          expect(res.headers['content-type']).toMatch(/text\/event-stream/);
          res.on('data', (c: Buffer) => chunks.push(c.toString('utf8')));
          resolve({ chunks, close: () => req.destroy() });
        },
      );
      req.on('error', reject);
      req.end();
    });
    const res = await api(server, 'insert', ['users', user(3)]);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).value).toMatchObject({ id: 'u03' });
    const t0 = Date.now();
    const both = (): boolean =>
      events.chunks.join('').includes('event: commit') &&
      events.chunks.join('').includes('event: change');
    while (!both() && Date.now() - t0 < 3000) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(events.chunks.join('')).toContain('event: commit');
    expect(events.chunks.join('')).toContain('event: change');
    events.close();
  });

  it('refuses missing files, :memory: and a file another handle holds', async () => {
    await expect(
      startStudioServer({ path: join(dir, 'absent.db'), schema, uiDir }),
    ).rejects.toThrow(/database file not found/);
    await expect(startStudioServer({ path: ':memory:', schema, uiDir })).rejects.toThrow(
      /:memory:/,
    );
    const db = await open(dbPath, { schema });
    try {
      await expect(startStudioServer({ path: dbPath, schema, uiDir })).rejects.toThrow(/in use/);
    } finally {
      db.close();
    }
  });

  it('opens an encrypted file with its key and refuses it without', async () => {
    const notes = { notes: s.collection({ id: s.id(), text: s.string() }) };
    const path = join(dir, 'enc.db');
    const key = randomBytes(32);
    const db = await open(path, { schema: notes, encryption: { key } });
    await db.notes.insert({ id: 'n1', text: 'hello' });
    db.close();
    await expect(startStudioServer({ path, schema: notes, uiDir })).rejects.toBeInstanceOf(
      NookEncryptionError,
    );
    const server = await startStudioServer({ path, schema: notes, uiDir, encryption: { key } });
    servers.push(server);
    const res = await api(server, 'counts');
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).value).toMatchObject({ notes: 1 });
  });

  it('releases the file on close', async () => {
    const server = await start();
    await server.close();
    await server.close();
    servers.length = 0;
    const db = await open(dbPath, { schema });
    db.close();
  });
});
