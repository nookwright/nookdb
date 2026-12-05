// @vitest-environment node
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { open, s, type LiveQuery, type SearchHit } from 'nookdb';
import { Host, type ServerTransport, type SenderInfo } from '../main/host.js';
import { parseRequest } from '../main/validate.js';
import type { Authorizer, BridgeOp } from '../shared/authorizer.js';
import { connectNook, type RemoteDatabase } from '../renderer/index.js';
import type { Envelope, Transport } from '../shared/wire.js';

const schema = {
  notes: s.collection({
    id: s.id(),
    title: s.string().searchable(),
    tags: s.array(s.string()).searchable().default([]),
    secret: s.boolean().default(false),
  }),
};

interface Note {
  id: string;
  title: string;
  tags: string[];
  secret: boolean;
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
  const db = await open(':memory:', { schema });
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
  }
}

const ids = (hits: readonly SearchHit<Note>[]) => hits.map((h) => h.doc.id);

describe('search over the bridge', () => {
  it('runs a typed search with filter, fields and pagination', async () => {
    await withBridge(recordingAuthorizer(), async (remote) => {
      await remote.notes.insertMany([
        { id: 'a', title: 'İstanbul notes', tags: ['travel'] },
        { id: 'b', title: 'Groceries', tags: ['istanbul market'], secret: true },
        { id: 'c', title: 'nookdb design' },
      ]);
      const hits = await remote.notes.search('ISTANBUL');
      expectTypeOf(hits).toEqualTypeOf<SearchHit<Note>[]>();
      expect(ids(hits).sort()).toEqual(['a', 'b']);
      expect(hits[0]?.score).toBeGreaterThan(0);
      expect(ids(await remote.notes.search('istanbul', { filter: { secret: false } }))).toEqual([
        'a',
      ]);
      expect(ids(await remote.notes.search('istanbul', { fields: ['tags'] }))).toEqual(['b']);
      expect(await remote.notes.search('istanbul', { limit: 1, offset: 2 })).toEqual([]);
      expect(ids(await remote.notes.search('nook*'))).toEqual(['c']);
      // explainSearch stays in the main process.
      expect('explainSearch' in remote.notes).toBe(false);
    });
  });

  it('keeps a liveSearch current', async () => {
    await withBridge(recordingAuthorizer(), async (remote) => {
      const lq = remote.notes.liveSearch('nook*', { filter: { secret: false } });
      expectTypeOf(lq).toEqualTypeOf<LiveQuery<Note, SearchHit<Note>[]>>();
      expect(lq.kind).toBe('search');
      await lq.ready();
      expect(lq.value).toEqual([]);
      await remote.notes.insert({ id: 'x', title: 'nookdb' });
      await vi.waitFor(() => expect(ids(lq.value)).toEqual(['x']));
      await remote.notes.update({ id: 'x' }, { secret: true });
      await vi.waitFor(() => expect(lq.value).toEqual([]));
      lq.dispose();
    });
  });

  it('shows the authorizer the query, fields, filter and pagination', async () => {
    const auth = recordingAuthorizer();
    await withBridge(auth, async (remote) => {
      await remote.notes.search('local first', {
        filter: { secret: false },
        fields: ['title'],
        limit: 3,
      });
      const lq = remote.notes.liveSearch('nook*', { offset: 1 });
      await lq.ready();
      lq.dispose();
    });
    expect(auth.ops.filter((op) => op.kind === 'search' || op.kind === 'subscribe')).toEqual([
      {
        collection: 'notes',
        kind: 'search',
        filter: { secret: false },
        options: { limit: 3 },
        search: { query: 'local first', fields: ['title'] },
      },
      {
        collection: 'notes',
        kind: 'subscribe',
        filter: {},
        options: { offset: 1 },
        liveKind: 'search',
        search: { query: 'nook*' },
      },
    ]);
  });

  it('an authorizer can refuse searches', async () => {
    const denySearch: Authorizer = {
      authorize: (_s, op) => op.kind !== 'search' && op.liveKind !== 'search',
    };
    await withBridge(denySearch, async (remote) => {
      await remote.notes.insert({ title: 'visible' });
      await expect(remote.notes.search('visible')).rejects.toThrow(/authorizer denied search/);
      const lq = remote.notes.liveSearch('visible');
      await expect(lq.ready()).rejects.toThrow(/authorizer denied subscribe/);
      lq.dispose();
      expect(await remote.notes.count()).toBe(1);
    });
  });
});

describe('search request validation', () => {
  const query = (argsJson: string, optionsJson?: string) =>
    parseRequest({
      type: 'query',
      id: 'r1',
      collection: 'notes',
      op: 'search',
      argsJson,
      ...(optionsJson === undefined ? {} : { optionsJson }),
    });
  const subscribe = (optionsJson: string) =>
    parseRequest({
      type: 'subscribe',
      id: 'r2',
      subscriptionId: 's1',
      collection: 'notes',
      filterJson: '{}',
      optionsJson,
      liveKind: 'search',
    });

  it('accepts well-formed searches', () => {
    expect(
      query('{"query":"a","filter":{"secret":false}}', '{"limit":2,"fields":["title"]}'),
    ).toMatchObject({
      kind: 'query',
      op: 'search',
      payload: { secret: false },
      options: { limit: 2 },
      search: { query: 'a', fields: ['title'] },
    });
    expect(query('{"query":"a"}')).toMatchObject({ payload: {}, options: undefined });
    expect(subscribe('{"query":"a","offset":1}')).toMatchObject({
      kind: 'subscribe',
      liveKind: 'search',
      options: { offset: 1 },
      search: { query: 'a' },
    });
  });

  it('rejects malformed searches', () => {
    for (const bad of [
      query('{"filter":{}}'),
      query('{"query":1}'),
      query('{"query":"a","filter":[]}'),
      query('{"query":"a"}', '{"fields":"title"}'),
      query('{"query":"a"}', '{"sort":[["title","asc"]]}'),
      query('{"query":"a"}', '{"query":"b"}'),
      subscribe('{"limit":1}'),
      subscribe('{"query":"a","fields":[1]}'),
    ]) {
      expect(bad.kind).toBe('invalid');
    }
  });

  it('rejects include on a search or a live search', () => {
    for (const bad of [
      query('{"query":"a"}', '{"include":["author"]}'),
      subscribe('{"query":"a","include":["author"]}'),
    ]) {
      expect(bad).toMatchObject({ kind: 'invalid', message: expect.stringMatching(/include/) });
    }
  });
});
