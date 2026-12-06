// @vitest-environment node
/**
 * Regression tests for the bridge's handling of a hostile renderer: what a
 * compromised page can reach, and what it can make the main process hold.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { open, s, toDescriptor, type SchemaDatabase, type SchemaShape } from 'nookdb';
import { Host, type HostOptions, type ServerTransport, type SenderInfo } from '../main/host.js';
import {
  allowCollections,
  PermissiveAuthorizer,
  type Authorizer,
  type BridgeOp,
} from '../shared/authorizer.js';
import { canonicalize } from '../shared/canonical.js';
import type { Envelope } from '../shared/wire.js';
import { eventually, waitForHelloAck, waitForResponse } from './helpers/wait.js';

const sender: SenderInfo = { frameUrl: 'app://x/i.html', origin: null, webContentsId: 1 };

interface MemoryServer extends ServerTransport {
  sent: Envelope[];
  inject(raw: unknown): void;
}

function makeServer(): MemoryServer {
  const sent: Envelope[] = [];
  let handler: ((env: Envelope) => void) | null = null;
  let closeHandler: (() => void) | null = null;
  return {
    sent,
    postMessage: (env) => {
      sent.push(env);
    },
    onmessage: (h) => {
      handler = h;
    },
    onclose: (h) => {
      closeHandler = h;
    },
    close: () => {
      closeHandler?.();
    },
    inject: (raw) => handler?.(raw as Envelope),
  };
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

async function connect<T extends SchemaShape>(
  schema: T,
  authorizer: Authorizer,
  options?: HostOptions,
): Promise<{ db: SchemaDatabase<T>; t: MemoryServer }> {
  const db = await open(':memory:', { schema });
  const host = new Host(db, schema, authorizer, undefined, options);
  cleanups.push(async () => {
    await host.close();
    db.close();
  });
  const t = makeServer();
  host.acceptClient(t, sender);
  const descriptor = canonicalize(JSON.parse(toDescriptor(schema as never)) as unknown);
  t.inject({ type: 'hello', clientId: 'c1', descriptor });
  await waitForHelloAck(t);
  return { db, t };
}

function response(t: MemoryServer, id: string): Extract<Envelope, { type: 'response' }> {
  const r = t.sent.find(
    (e): e is Extract<Envelope, { type: 'response' }> => e.type === 'response' && e.id === id,
  );
  if (r === undefined) throw new Error(`no response ${id}`);
  return r;
}

describe('deletes that cascade into other collections', () => {
  const schema = {
    users: s.collection({ id: s.id(), name: s.string() }),
    posts: s.collection({
      id: s.id(),
      authorId: s.ref('users', { onDelete: 'cascade' }),
    }),
    comments: s.collection({
      id: s.id(),
      postId: s.ref('posts', { onDelete: 'cascade' }),
    }),
    likes: s.collection({
      id: s.id(),
      userId: s.ref('users', { onDelete: 'setNull' }).nullable(),
    }),
    tags: s.collection({ id: s.id(), userId: s.ref('users') }),
  };

  it('tells the authorizer every collection a delete may also write', async () => {
    const seen: BridgeOp[] = [];
    const { t } = await connect(schema, {
      authorize: (_s, op) => {
        seen.push(structuredClone(op));
        return true;
      },
    });
    t.inject({ type: 'query', id: 'd', collection: 'users', op: 'delete', argsJson: '{}' });
    await waitForResponse(t, 'd');
    const op = seen.find((o) => o.kind === 'delete');
    expect([...(op?.cascades ?? [])].sort()).toEqual(['comments', 'likes', 'posts']);
  });

  it('has no cascades for a delete that reaches no other collection', async () => {
    const seen: BridgeOp[] = [];
    const { t } = await connect(schema, {
      authorize: (_s, op) => {
        seen.push(structuredClone(op));
        return true;
      },
    });
    t.inject({ type: 'query', id: 'd', collection: 'comments', op: 'delete', argsJson: '{}' });
    await waitForResponse(t, 'd');
    expect(seen.find((o) => o.kind === 'delete')?.cascades).toBeUndefined();
  });

  it('allowCollections refuses a delete that would cascade into a collection it does not allow', async () => {
    const { db, t } = await connect(schema, allowCollections(['users']));
    await db.users.insert({ id: 'u1', name: 'a' });
    await db.posts.insert({ id: 'p1', authorId: 'u1' });
    t.inject({
      type: 'query',
      id: 'd',
      collection: 'users',
      op: 'delete',
      argsJson: '{"id":"u1"}',
    });
    await waitForResponse(t, 'd');
    const r = response(t, 'd');
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error.kind).toBe('forbidden');
    expect(await db.posts.count({})).toBe(1);
    expect(await db.users.count({})).toBe(1);
  });

  it('allowCollections allows it once every reached collection is named', async () => {
    const { db, t } = await connect(
      schema,
      allowCollections(['users', 'posts', 'comments', 'likes']),
    );
    await db.users.insert({ id: 'u1', name: 'a' });
    await db.posts.insert({ id: 'p1', authorId: 'u1' });
    t.inject({
      type: 'query',
      id: 'd',
      collection: 'users',
      op: 'delete',
      argsJson: '{"id":"u1"}',
    });
    await waitForResponse(t, 'd');
    expect(response(t, 'd').ok).toBe(true);
    expect(await db.posts.count({})).toBe(0);
  });
});

describe('subscriptions per port', () => {
  const schema = { items: s.collection({ id: s.id(), n: s.number() }) };

  function subscribe(t: MemoryServer, id: string, subscriptionId: string): void {
    t.inject({ type: 'subscribe', id, subscriptionId, collection: 'items', filterJson: '{}' });
  }

  it('refuses a subscription past maxSubscriptions', async () => {
    const { t } = await connect(schema, new PermissiveAuthorizer(), { maxSubscriptions: 2 });
    subscribe(t, 'a', 's1');
    subscribe(t, 'b', 's2');
    await waitForResponse(t, 'a');
    await waitForResponse(t, 'b');
    subscribe(t, 'c', 's3');
    await waitForResponse(t, 'c');
    const r = response(t, 'c');
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error.kind).toBe('invalid_arg');
    expect(!r.ok && r.error.message).toMatch(/too many subscriptions/);
  });

  it('counts subscriptions still registering', async () => {
    const { t } = await connect(schema, new PermissiveAuthorizer(), { maxSubscriptions: 2 });
    subscribe(t, 'a', 's1');
    subscribe(t, 'b', 's2');
    subscribe(t, 'c', 's3');
    await waitForResponse(t, 'a');
    await waitForResponse(t, 'b');
    await waitForResponse(t, 'c');
    expect(response(t, 'c').ok).toBe(false);
  });

  it('refuses a maxSubscriptions that is not a positive integer', async () => {
    const db = await open(':memory:', { schema });
    try {
      for (const bad of [0, -1, 1.5, Number.NaN]) {
        expect(
          () =>
            new Host(db, schema, new PermissiveAuthorizer(), undefined, { maxSubscriptions: bad }),
        ).toThrow(/maxSubscriptions must be a positive integer/);
      }
    } finally {
      db.close();
    }
  });

  it('still lets a port replace one of its subscriptions, or add one after cancelling', async () => {
    const { t } = await connect(schema, new PermissiveAuthorizer(), { maxSubscriptions: 2 });
    subscribe(t, 'a', 's1');
    subscribe(t, 'b', 's2');
    await waitForResponse(t, 'a');
    await waitForResponse(t, 'b');
    subscribe(t, 'c', 's2');
    await waitForResponse(t, 'c');
    expect(response(t, 'c').ok).toBe(true);
    t.inject({ type: 'subscribe-cancel', subscriptionId: 's1' });
    subscribe(t, 'd', 's3');
    await waitForResponse(t, 'd');
    expect(response(t, 'd').ok).toBe(true);
  });
});

describe('attachment reads the authorizer refuses', () => {
  const schema = {
    notes: s.collection({ id: s.id(), file: s.attachment().optional() }),
  };

  it('releases the stream it opened to read the metadata', async () => {
    const { db, t } = await connect(schema, {
      authorize: (_s, op) => op.kind !== 'getAttachment',
    });
    await db.notes.insert({ id: 'n' });
    await db.notes.putAttachment('n', 'file', new Uint8Array([1, 2, 3]), { name: 'a.bin' });
    let cancelled = 0;
    const notes = db.notes as unknown as {
      openAttachmentStream: (
        id: string,
        field: string,
      ) => Promise<{ meta: unknown; stream: ReadableStream<Uint8Array> } | null>;
    };
    const original = notes.openAttachmentStream.bind(notes);
    notes.openAttachmentStream = async (id, field) => {
      const opened = await original(id, field);
      if (opened === null) return null;
      const reader = opened.stream.getReader();
      const stream = new ReadableStream<Uint8Array>({
        async pull(c) {
          const { done, value } = await reader.read();
          if (done) c.close();
          else c.enqueue(value);
        },
        async cancel() {
          cancelled += 1;
          await reader.cancel();
        },
      });
      return { meta: opened.meta, stream };
    };
    t.inject({
      type: 'attachment-get',
      id: 'g',
      collection: 'notes',
      docId: 'n',
      field: 'file',
    });
    await waitForResponse(t, 'g');
    const r = response(t, 'g');
    expect(!r.ok && r.error.kind).toBe('forbidden');
    expect(t.sent.some((e) => e.type === 'attachment-data')).toBe(false);
    await eventually(() => {
      expect(cancelled).toBe(1);
    });
  });
});
