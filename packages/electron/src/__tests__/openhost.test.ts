// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { NookEncryptionError, s, toDescriptor } from 'nookdb';
import {
  allowCollections,
  openHost,
  PermissiveAuthorizer,
  type ElectronMessagePortMain,
  type HostHandle,
  type OpenHostOptions,
} from '@nookdb/electron/main';
import { canonicalize } from '../shared/canonical.js';
import type { Envelope } from '../shared/wire.js';
import { eventually } from './helpers/wait.js';

const schema = {
  todos: s.collection({ id: s.id(), title: s.string() }),
  secrets: s.collection({ id: s.id(), value: s.string() }),
};
const descriptor = canonicalize(JSON.parse(toDescriptor(schema as never)));

/** A fake MessagePortMain: records what the host posts, lets the test post to the host. */
class FakePort implements ElectronMessagePortMain {
  posted: Envelope[] = [];
  closed = false;
  #onMessage: ((e: { data: unknown }) => void) | undefined;
  #onClose: (() => void) | undefined;
  on(event: 'message', listener: (e: { data: unknown }) => void): this;
  on(event: 'close', listener: () => void): this;
  on(event: 'message' | 'close', listener: ((e: { data: unknown }) => void) | (() => void)): this {
    if (event === 'message') this.#onMessage = listener as (e: { data: unknown }) => void;
    else this.#onClose = listener as () => void;
    return this;
  }
  postMessage(value: unknown): void {
    this.posted.push(value as Envelope);
  }
  start(): void {}
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.#onClose?.();
  }
  send(data: unknown): void {
    this.#onMessage?.({ data });
  }
  responseFor(id: string): Extract<Envelope, { type: 'response' }> | undefined {
    return this.posted.find(
      (e): e is Extract<Envelope, { type: 'response' }> => e.type === 'response' && e.id === id,
    );
  }
}

const sender = { frameUrl: 'file:///app/index.html', origin: null, webContentsId: 3 };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const c of cleanups.splice(0)) await c();
});

async function hostWith(
  options: OpenHostOptions<typeof schema>,
): Promise<{ host: HostHandle; port: FakePort }> {
  const dir = await mkdtemp(join(tmpdir(), 'openhost-'));
  const host = await openHost(join(dir, 'app.db'), options);
  cleanups.push(async () => {
    await host.close();
    await rm(dir, { recursive: true, force: true });
  });
  const port = new FakePort();
  host.connectPort(port, sender);
  port.send({ type: 'hello', clientId: 'c1', descriptor });
  await eventually(() => expect(port.posted.some((e) => e.type === 'hello-ack')).toBe(true));
  return { host, port };
}

describe('openHost without an authorizer', () => {
  it('refuses every renderer operation and warns once at open', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { port } = await hostWith({ schema });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/authorizer/);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/PermissiveAuthorizer/);

    port.send({ type: 'query', id: 'q1', collection: 'todos', op: 'find', argsJson: '{}' });
    port.send({
      type: 'query',
      id: 'q2',
      collection: 'todos',
      op: 'insert',
      argsJson: '{"title":"x"}',
    });
    port.send({
      type: 'subscribe',
      id: 'q3',
      subscriptionId: 's',
      collection: 'todos',
      filterJson: '{}',
    });
    for (const id of ['q1', 'q2', 'q3']) {
      await eventually(() => expect(port.responseFor(id)).toBeDefined());
      const r = port.responseFor(id)!;
      expect(r.ok ? undefined : r.error.kind).toBe('forbidden');
    }
  });

  it('does not warn when an authorizer is given', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await hostWith({ schema, authorizer: new PermissiveAuthorizer() });
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('allowCollections', () => {
  it('allows the named collections and refuses the others', async () => {
    const { port } = await hostWith({ schema, authorizer: allowCollections(['todos']) });
    port.send({ type: 'query', id: 'a', collection: 'todos', op: 'count', argsJson: '{}' });
    port.send({ type: 'query', id: 'b', collection: 'secrets', op: 'count', argsJson: '{}' });
    await eventually(() => expect(port.responseFor('b')).toBeDefined());
    await eventually(() => expect(port.responseFor('a')).toBeDefined());
    expect(port.responseFor('a')).toMatchObject({ ok: true, value: 0 });
    const b = port.responseFor('b')!;
    expect(b.ok ? undefined : b.error.kind).toBe('forbidden');
  });
});

describe('openHost migrations', () => {
  it('runs the given migrations before renderers connect', async () => {
    const { port } = await hostWith({
      schema,
      authorizer: new PermissiveAuthorizer(),
      migrations: [
        { version: 1, up: async (tx) => tx.todos.insert({ id: 't1', title: 'from a migration' }) },
      ],
    });
    port.send({ type: 'query', id: 'f', collection: 'todos', op: 'find', argsJson: '{}' });
    await eventually(() => expect(port.responseFor('f')).toBeDefined());
    expect(port.responseFor('f')).toMatchObject({
      ok: true,
      value: [{ id: 't1', title: 'from a migration' }],
    });
  });
});

describe('openHost encryption', () => {
  it('opens an encrypted database, keeps it encrypted, and refuses a wrong key', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'openhost-enc-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, 'app.db');
    const key = randomBytes(32);
    const host = await openHost(path, {
      schema,
      authorizer: new PermissiveAuthorizer(),
      encryption: { key },
    });
    const port = new FakePort();
    host.connectPort(port, sender);
    port.send({ type: 'hello', clientId: 'c1', descriptor });
    await eventually(() => expect(port.posted.some((e) => e.type === 'hello-ack')).toBe(true));
    port.send({
      type: 'query',
      id: 'i',
      collection: 'secrets',
      op: 'insert',
      argsJson: '{"id":"s1","value":"RENDERERSECRETMARKER"}',
    });
    await eventually(() => expect(port.responseFor('i')).toMatchObject({ ok: true }));
    port.send({ type: 'query', id: 'f', collection: 'secrets', op: 'find', argsJson: '{}' });
    await eventually(() => expect(port.responseFor('f')).toBeDefined());
    expect(port.responseFor('f')).toMatchObject({
      ok: true,
      value: [{ id: 's1', value: 'RENDERERSECRETMARKER' }],
    });
    await host.close();
    expect((await readFile(path)).includes(Buffer.from('RENDERERSECRETMARKER'))).toBe(false);

    await expect(
      openHost(path, {
        schema,
        authorizer: new PermissiveAuthorizer(),
        encryption: { key: randomBytes(32) },
      }),
    ).rejects.toBeInstanceOf(NookEncryptionError);
    await expect(
      openHost(path, { schema, authorizer: new PermissiveAuthorizer() }),
    ).rejects.toBeInstanceOf(NookEncryptionError);
  });
  it('takes encryption together with transactions and maxAttachmentSize, and keeps the dev-tool record', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'openhost-enc-files-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, 'files.db');
    const fileSchema = {
      files: s.collection({ id: s.id(), file: s.attachment().optional() }),
    };
    const host = await openHost(path, {
      schema: fileSchema,
      authorizer: new PermissiveAuthorizer(),
      encryption: { key: randomBytes(32) },
      transactions: { timeoutMs: 5_000, maxOpen: 2 },
      maxAttachmentSize: 64,
      changeLog: true,
    });
    const internals = (host as unknown as Record<symbol, unknown>)[
      Symbol.for('nookdb.host.internals')
    ] as {
      db: {
        files: {
          insert(doc: object): Promise<unknown>;
          putAttachment(id: string, field: string, data: Uint8Array, o?: object): Promise<unknown>;
        };
      };
      schema: unknown;
      changeLog: boolean;
    };
    expect(internals.schema).toBe(fileSchema);
    expect(internals.changeLog).toBe(true);
    await internals.db.files.insert({ id: 'f' });
    await internals.db.files.putAttachment('f', 'file', Buffer.from('ATTACHMENTSECRETMARKER'), {
      name: 'ATTACHMENTNAMEMARKER.txt',
    });
    await expect(internals.db.files.putAttachment('f', 'file', new Uint8Array(65))).rejects.toThrow(
      /too large/,
    );
    await host.close();
    const bytes = await readFile(path);
    expect(bytes.includes(Buffer.from('ATTACHMENTSECRETMARKER'))).toBe(false);
    expect(bytes.includes(Buffer.from('ATTACHMENTNAMEMARKER'))).toBe(false);
  });
});

describe('HostHandle.close', () => {
  it('says bye on every connected port and closes it', async () => {
    const { host, port } = await hostWith({ schema, authorizer: new PermissiveAuthorizer() });
    await host.close();
    expect(port.posted.at(-1)).toEqual({ type: 'bye', reason: 'host closed' });
    expect(port.closed).toBe(true);
  });

  it('survives garbage posted on a port', async () => {
    const { port } = await hostWith({ schema, authorizer: new PermissiveAuthorizer() });
    port.send(undefined);
    port.send({ type: 'query', id: 9 });
    port.send({ type: 'query', id: 'ok', collection: 'todos', op: 'count', argsJson: '{}' });
    await eventually(() => expect(port.responseFor('ok')).toMatchObject({ ok: true }));
  });
});
