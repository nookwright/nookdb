// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NookSchemaError, open, s, toDescriptor } from 'nookdb';
import { Host, type ServerTransport, type SenderInfo } from '../main/host.js';
import { PermissiveAuthorizer } from '../shared/authorizer.js';
import { canonicalize } from '../shared/canonical.js';
import { connectNook } from '../renderer/index.js';
import type { Envelope, Transport } from '../shared/wire.js';

const sender: SenderInfo = { frameUrl: 'app://x/i.html', origin: null, webContentsId: 1 };
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** An in-memory port pair: what one side posts, the other side receives. */
function makePortPair(): { client: Transport; server: ServerTransport } {
  let toClient: ((env: Envelope) => void) | null = null;
  let toServer: ((env: Envelope) => void) | null = null;
  const closeHandlers: (() => void)[] = [];
  const close = (): void => {
    for (const h of closeHandlers.splice(0)) h();
  };
  const deliver = (h: ((env: Envelope) => void) | null, env: Envelope): void => {
    const copy = structuredClone(env);
    queueMicrotask(() => h?.(copy));
  };
  const side = (post: (env: Envelope) => void, set: (h: (env: Envelope) => void) => void) => ({
    postMessage: post,
    onmessage: set,
    onclose: (h: () => void) => {
      closeHandlers.push(h);
    },
    close,
  });
  return {
    client: side(
      (env) => deliver(toServer, env),
      (h) => {
        toClient = h;
      },
    ),
    server: side(
      (env) => deliver(toClient, env),
      (h) => {
        toServer = h;
      },
    ),
  };
}

const schema = {
  posts: s.collection({ id: s.id(), title: s.string() }).timestamps().index('updatedAt'),
};

describe('timestamps over the bridge', () => {
  it('a renderer write is stamped by the main process', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'renderer-ts-'));
    const db = await open(join(dir, 'app.db'), { schema });
    const host = new Host(db, schema, new PermissiveAuthorizer());
    const { client, server } = makePortPair();
    host.acceptClient(server, sender);
    const remote = await connectNook({ schema, transport: client });
    try {
      await remote.posts.insert({ id: 'p', title: 'From the renderer' });
      const inserted = (await db.posts.findOne({ id: 'p' }))!;
      expect(inserted.createdAt).toMatch(ISO);
      expect(inserted.updatedAt).toBe(inserted.createdAt);

      await new Promise((r) => setTimeout(r, 5));
      await remote.posts.update({ id: 'p' }, { title: 'Edited' });
      const edited = (await remote.posts.findOne({ id: 'p' }))!;
      expect(edited.createdAt).toBe(inserted.createdAt);
      expect(edited.updatedAt > inserted.updatedAt).toBe(true);

      await expect(
        remote.posts.update({ id: 'p' }, { updatedAt: '2000-01-01T00:00:00.000Z' }),
      ).rejects.toBeInstanceOf(NookSchemaError);
    } finally {
      remote.disconnect();
      await host.close();
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('the handshake descriptor includes the timestamps', () => {
    const descriptor = canonicalize(JSON.parse(toDescriptor(schema)));
    expect(descriptor).toContain('"timestamps":{"createdAt":"createdAt","updatedAt":"updatedAt"}');
    const renamed = {
      posts: s
        .collection({ id: s.id(), title: s.string() })
        .timestamps({ updatedAt: 'modified' })
        .index('modified'),
    };
    expect(canonicalize(JSON.parse(toDescriptor(renamed)))).not.toBe(descriptor);
  });
});
