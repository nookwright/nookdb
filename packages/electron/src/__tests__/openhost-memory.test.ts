// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { s, toDescriptor } from 'nookdb';
import {
  openHost,
  PermissiveAuthorizer,
  type ElectronMessagePortMain,
  type HostHandle,
} from '@nookdb/electron/main';
import { canonicalize } from '../shared/canonical.js';
import type { Envelope } from '../shared/wire.js';

const schema = { todos: s.collection({ id: s.id(), title: s.string() }) };
const descriptor = canonicalize(JSON.parse(toDescriptor(schema as never)));
const sender = { frameUrl: 'file:///app/index.html', origin: null, webContentsId: 1 };

/** A fake MessagePortMain: records what the host posts, lets the test post to the host. */
class FakePort implements ElectronMessagePortMain {
  posted: Envelope[] = [];
  #onMessage: ((e: { data: unknown }) => void) | undefined;
  on(event: 'message', listener: (e: { data: unknown }) => void): this;
  on(event: 'close', listener: () => void): this;
  on(event: 'message' | 'close', listener: ((e: { data: unknown }) => void) | (() => void)): this {
    if (event === 'message') this.#onMessage = listener;
    return this;
  }
  postMessage(value: unknown): void {
    this.posted.push(value as Envelope);
  }
  start(): void {}
  close(): void {}
  send(data: unknown): void {
    this.#onMessage?.({ data });
  }
  responseFor(id: string): Extract<Envelope, { type: 'response' }> | undefined {
    return this.posted.find(
      (e): e is Extract<Envelope, { type: 'response' }> => e.type === 'response' && e.id === id,
    );
  }
}

const hosts: HostHandle[] = [];
afterEach(async () => {
  for (const h of hosts.splice(0)) await h.close();
});

async function memoryHost(): Promise<FakePort> {
  const host = await openHost(':memory:', { schema, authorizer: new PermissiveAuthorizer() });
  hosts.push(host);
  const port = new FakePort();
  host.connectPort(port, sender);
  port.send({ type: 'hello', clientId: 'c1', descriptor });
  await vi.waitFor(() => expect(port.posted.some((e) => e.type === 'hello-ack')).toBe(true));
  return port;
}

describe("openHost(':memory:')", () => {
  it('serves renderer reads and writes from an in-memory database', async () => {
    const port = await memoryHost();
    port.send({
      type: 'query',
      id: 'i',
      collection: 'todos',
      op: 'insert',
      argsJson: '{"id":"t1","title":"write tests"}',
    });
    await vi.waitFor(() => expect(port.responseFor('i')).toMatchObject({ ok: true }));
    port.send({ type: 'query', id: 'f', collection: 'todos', op: 'find', argsJson: '{}' });
    await vi.waitFor(() =>
      expect(port.responseFor('f')).toMatchObject({
        ok: true,
        value: [{ id: 't1', title: 'write tests' }],
      }),
    );
  });

  it('gives every host its own database', async () => {
    const a = await memoryHost();
    const b = await memoryHost();
    a.send({
      type: 'query',
      id: 'i',
      collection: 'todos',
      op: 'insert',
      argsJson: '{"title":"a"}',
    });
    await vi.waitFor(() => expect(a.responseFor('i')).toMatchObject({ ok: true }));
    b.send({ type: 'query', id: 'c', collection: 'todos', op: 'count', argsJson: '{}' });
    await vi.waitFor(() => expect(b.responseFor('c')).toMatchObject({ ok: true, value: 0 }));
  });
});
