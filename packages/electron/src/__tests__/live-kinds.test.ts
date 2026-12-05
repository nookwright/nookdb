// @vitest-environment node
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LiveQuery, NookInvalidArgError, open, s, toDescriptor } from 'nookdb';
import { Host, type ServerTransport, type SenderInfo } from '../main/host.js';
import type { Authorizer, BridgeOp } from '../shared/authorizer.js';
import { canonicalize } from '../shared/canonical.js';
import { connectNook, type RemoteDatabase } from '../renderer/index.js';
import { remoteLiveNative } from '../renderer/livenative.js';
import { RpcDispatcher } from '../shared/rpc.js';
import type { Envelope, Transport } from '../shared/wire.js';

const schema = {
  todos: s
    .collection({
      id: s.id(),
      title: s.string(),
      done: s.boolean().default(false),
      rank: s.number().optional(),
    })
    .index('done'),
};

interface Todo {
  id: string;
  title: string;
  done: boolean;
  rank?: number;
}

const sender: SenderInfo = { frameUrl: 'app://x/i.html', origin: null, webContentsId: 1 };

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
  return {
    client: {
      postMessage: (env) => deliver(toServer, env),
      onmessage: (h) => {
        toClient = h;
      },
      onclose: (h) => {
        closeHandlers.push(h);
      },
      close,
    },
    server: {
      postMessage: (env) => deliver(toClient, env),
      onmessage: (h) => {
        toServer = h;
      },
      onclose: (h) => {
        closeHandlers.push(h);
      },
      close,
    },
  };
}

/** Allows everything and records each operation the host authorizes. */
function recordingAuthorizer(): Authorizer & { ops: BridgeOp[] } {
  const ops: BridgeOp[] = [];
  return {
    ops,
    authorize(_sender, op) {
      ops.push(op);
      return true;
    },
  };
}

async function withBridge(
  authorizer: Authorizer,
  fn: (remote: RemoteDatabase<typeof schema>) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'live-kinds-'));
  const db = await open(join(dir, 'app.db'), { schema });
  const host = new Host(db, schema, authorizer);
  const { client, server } = makePortPair();
  host.acceptClient(server, sender);
  const remote = await connectNook({ schema, transport: client });
  try {
    await fn(remote);
  } finally {
    remote.disconnect();
    await host.close();
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
}

describe('renderer liveOne / liveCount over the bridge', () => {
  it('are typed per kind', async () => {
    await withBridge(recordingAuthorizer(), async (remote) => {
      const one = remote.todos.liveOne('x');
      const count = remote.todos.liveCount();
      expectTypeOf(one).toEqualTypeOf<LiveQuery<Todo, Todo | null>>();
      expectTypeOf(count.value).toEqualTypeOf<number>();
      await Promise.all([one.ready(), count.ready()]);
      one.dispose();
      count.dispose();
    });
  });

  it('liveOne follows a document by id and becomes null when it is deleted', async () => {
    await withBridge(recordingAuthorizer(), async (remote) => {
      const [id] = await remote.todos.insertMany([{ title: 'a' }]);
      const lq = remote.todos.liveOne(id!);
      expect(lq.value).toBeNull();
      await lq.ready();
      expect(lq.value?.title).toBe('a');
      await remote.todos.update({ id: id! }, { title: 'b' });
      await vi.waitFor(() => expect(lq.value?.title).toBe('b'));
      await remote.todos.delete({ id: id! });
      await vi.waitFor(() => expect(lq.value).toBeNull());
      lq.dispose();
    });
  });

  it('liveOne with a filter honors the sort', async () => {
    await withBridge(recordingAuthorizer(), async (remote) => {
      await remote.todos.insertMany([
        { title: 'b', rank: 2 },
        { title: 'a', rank: 1 },
      ]);
      const lq = remote.todos.liveOne({}, { sort: [['rank', 'desc']] });
      await lq.ready();
      expect(lq.value?.title).toBe('b');
      lq.dispose();
    });
  });

  it('liveCount tracks the count and emits only when it changes', async () => {
    await withBridge(recordingAuthorizer(), async (remote) => {
      const lq = remote.todos.liveCount({ done: false });
      const seen: number[] = [];
      lq.subscribe((n) => seen.push(n));
      await lq.ready();
      expect(lq.value).toBe(0);
      await remote.todos.insert({ title: 'done already', done: true });
      await remote.todos.insertMany([{ title: 'a' }, { title: 'b' }]);
      await vi.waitFor(() => expect(lq.value).toBe(2));
      expect(seen).toEqual([0, 2]);
      lq.dispose();
    });
  });

  it('the authorizer sees the kind of every subscription', async () => {
    const auth = recordingAuthorizer();
    await withBridge(auth, async (remote) => {
      const queries = [
        remote.todos.live({ done: true }, { limit: 5 }),
        remote.todos.liveOne('abc'),
        remote.todos.liveCount({ done: false }),
      ];
      await Promise.all(queries.map((q) => q.ready()));
      for (const q of queries) q.dispose();
    });
    const subs = auth.ops.filter((op) => op.kind === 'subscribe');
    expect(subs).toEqual([
      {
        collection: 'todos',
        kind: 'subscribe',
        filter: { done: true },
        options: { limit: 5 },
        liveKind: 'list',
      },
      { collection: 'todos', kind: 'subscribe', filter: { id: 'abc' }, liveKind: 'one' },
      { collection: 'todos', kind: 'subscribe', filter: { done: false }, liveKind: 'count' },
    ]);
  });

  it('liveOne rejects an argument that is neither an id nor a filter', async () => {
    await withBridge(recordingAuthorizer(), (remote) => {
      expect(() => remote.todos.liveOne(7 as unknown as string)).toThrow(NookInvalidArgError);
      return Promise.resolve();
    });
  });
});

describe('renderer subscribe envelope', () => {
  it('carries liveKind for one and count, and nothing for a list', async () => {
    const sent: Envelope[] = [];
    const t: Transport = {
      postMessage: (env) => sent.push(env),
      onmessage: () => {},
      onclose: () => {},
      close: () => {},
    };
    const live = remoteLiveNative(t, new RpcDispatcher(t));
    const queries = [
      new LiveQuery(live, 'todos', {}),
      new LiveQuery(live, 'todos', {}, undefined, 'one'),
      new LiveQuery(live, 'todos', {}, undefined, 'count'),
    ];
    await vi.waitFor(() => expect(sent.filter((e) => e.type === 'subscribe')).toHaveLength(3));
    const subs = sent.filter(
      (e): e is Extract<Envelope, { type: 'subscribe' }> => e.type === 'subscribe',
    );
    expect('liveKind' in subs[0]!).toBe(false);
    expect(subs[1]!.liveKind).toBe('one');
    expect(subs[2]!.liveKind).toBe('count');
    for (const q of queries) q.dispose();
  });
});

describe('Host — subscribe validation', () => {
  async function hostReply(subscribe: Record<string, unknown>): Promise<Envelope | undefined> {
    const dir = await mkdtemp(join(tmpdir(), 'live-kinds-host-'));
    const db = await open(join(dir, 'app.db'), { schema });
    const host = new Host(db, schema, recordingAuthorizer());
    const sent: Envelope[] = [];
    let handler: ((env: Envelope) => void) | null = null;
    host.acceptClient(
      {
        postMessage: (env) => sent.push(env),
        onmessage: (h) => {
          handler = h;
        },
        onclose: () => {},
        close: () => {},
      },
      sender,
    );
    try {
      handler!({
        type: 'hello',
        clientId: 'c1',
        descriptor: canonicalize(JSON.parse(toDescriptor(schema as never))),
      });
      await vi.waitFor(() => expect(sent.some((e) => e.type === 'hello-ack')).toBe(true));
      handler!({
        type: 'subscribe',
        id: 's1',
        subscriptionId: 'sub-1',
        collection: 'todos',
        filterJson: '{}',
        ...subscribe,
      } as Envelope);
      await vi.waitFor(() =>
        expect(sent.some((e) => e.type === 'response' && e.id === 's1')).toBe(true),
      );
      return sent.find((e) => e.type === 'response' && e.id === 's1');
    } finally {
      await host.close();
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  }

  it('rejects an unknown liveKind', async () => {
    const reply = await hostReply({ liveKind: 'many' });
    expect(reply).toMatchObject({ ok: false, error: { kind: 'invalid_arg' } });
  });

  it('rejects options on a count subscription', async () => {
    const reply = await hostReply({ liveKind: 'count', optionsJson: '{"limit":1}' });
    expect(reply).toMatchObject({ ok: false, error: { kind: 'invalid_arg' } });
  });

  it('answers a count subscription with a number snapshot', async () => {
    const reply = await hostReply({ liveKind: 'count' });
    expect(reply).toMatchObject({
      ok: true,
      value: { subscriptionId: 'sub-1', initialJson: '{"ok":true,"value":0}' },
    });
  });
});
