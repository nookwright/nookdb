// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open, s, toDescriptor, type SchemaDatabase } from 'nookdb';
import { Host, type ServerTransport, type SenderInfo } from '../main/host.js';
import { PermissiveAuthorizer, type Authorizer, type BridgeOp } from '../shared/authorizer.js';
import { canonicalize } from '../shared/canonical.js';
import type { Envelope } from '../shared/wire.js';
import { eventually, quietPeriod, waitForHelloAck, waitForResponse } from './helpers/wait.js';

const schema = {
  users: s
    .collection({
      id: s.id(),
      role: s.enum(['admin', 'user'] as const),
      n: s.number().optional(),
    })
    .index('role'),
};
const descriptor = canonicalize(JSON.parse(toDescriptor(schema as never)));
const sender: SenderInfo = { frameUrl: 'app://x/i.html', origin: null, webContentsId: 1 };

interface MemoryServer extends ServerTransport {
  sent: Envelope[];
  closed: number;
  /** Injects anything, including values that are not valid envelopes. */
  inject(raw: unknown): void;
}

function makeServer(): MemoryServer {
  const sent: Envelope[] = [];
  let handler: ((env: Envelope) => void) | null = null;
  let closeHandler: (() => void) | null = null;
  const server: MemoryServer = {
    sent,
    closed: 0,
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
      server.closed += 1;
      closeHandler?.();
    },
    inject: (raw) => handler?.(raw as Envelope),
  };
  return server;
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

async function connected(authorizer: Authorizer = new PermissiveAuthorizer()): Promise<{
  db: SchemaDatabase<typeof schema>;
  host: Host<typeof schema>;
  t: MemoryServer;
}> {
  const dir = await mkdtemp(join(tmpdir(), 'host-hard-'));
  const db = await open(join(dir, 'app.db'), { schema });
  const host = new Host(db, schema, authorizer);
  cleanups.push(async () => {
    await host.close();
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const t = makeServer();
  host.acceptClient(t, sender);
  t.inject({ type: 'hello', clientId: 'c1', descriptor });
  await waitForHelloAck(t);
  return { db, host, t };
}

function responseFor(
  t: MemoryServer,
  id: string,
): Extract<Envelope, { type: 'response' }> | undefined {
  return t.sent.find(
    (e): e is Extract<Envelope, { type: 'response' }> => e.type === 'response' && e.id === id,
  );
}

/**
 * Runs `change` and waits until an independent main-side live query has
 * seen it, then leaves a short quiet period. Any bridge subscription that
 * wrongly survived would have been notified of the same change by then.
 */
async function afterLiveDelivery(
  db: SchemaDatabase<typeof schema>,
  change: () => Promise<unknown>,
): Promise<void> {
  const probe = db.users.live();
  try {
    await probe.ready();
    const seen = probe.value.length;
    await change();
    await eventually(() => {
      expect(probe.value.length).not.toBe(seen);
    });
    await quietPeriod();
  } finally {
    probe.dispose();
  }
}

function errorKindFor(t: MemoryServer, id: string): string | undefined {
  const r = responseFor(t, id);
  return r !== undefined && !r.ok ? r.error.kind : undefined;
}

describe('Host — collection lookup', () => {
  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'close', 'transaction'])(
    'rejects the non-collection name %s with invalid_arg',
    async (name) => {
      const { t } = await connected();
      t.inject({ type: 'query', id: 'q1', collection: name, op: 'find', argsJson: '{}' });
      t.inject({
        type: 'subscribe',
        id: 'q2',
        subscriptionId: 'sub-1',
        collection: name,
        filterJson: '{}',
      });
      await waitForResponse(t, 'q1');
      await waitForResponse(t, 'q2');
      expect(errorKindFor(t, 'q1')).toBe('invalid_arg');
      expect(errorKindFor(t, 'q2')).toBe('invalid_arg');
    },
  );
});

describe('Host — envelope validation', () => {
  it.each([
    null,
    undefined,
    42,
    'nook',
    [],
    {},
    { type: 'nope' },
    { type: 'query' },
    { type: 'query', id: 7 },
  ])('drops %j without answering or crashing', async (raw) => {
    const { t } = await connected();
    const before = t.sent.length;
    t.inject(raw);
    // The port still works afterwards. Its answer also proves the dropped
    // value was already handled, since the host routes envelopes in order.
    t.inject({ type: 'query', id: 'ok', collection: 'users', op: 'count', argsJson: '{}' });
    await waitForResponse(t, 'ok');
    expect(t.sent.length).toBe(before + 1);
    expect(t.sent.at(-1)).toBe(responseFor(t, 'ok'));
    expect(responseFor(t, 'ok')?.ok).toBe(true);
  });

  it.each<[string, Record<string, unknown>]>([
    ['collection not a string', { collection: 5, op: 'find', argsJson: '{}' }],
    ['unknown op', { collection: 'users', op: 'drop', argsJson: '{}' }],
    ['argsJson missing', { collection: 'users', op: 'find' }],
    ['argsJson not JSON', { collection: 'users', op: 'find', argsJson: '{nope' }],
    ['filter is an array', { collection: 'users', op: 'find', argsJson: '[1]' }],
    ['filter is null', { collection: 'users', op: 'count', argsJson: 'null' }],
    ['doc is a string', { collection: 'users', op: 'insert', argsJson: '"x"' }],
    ['upsert doc is an array', { collection: 'users', op: 'upsert', argsJson: '[]' }],
    ['insertMany docs not an array', { collection: 'users', op: 'insertMany', argsJson: '{}' }],
    [
      'insertMany with a non-object document',
      { collection: 'users', op: 'insertMany', argsJson: '[{"role":"user"},3]' },
    ],
    [
      'insertMany with a null document',
      { collection: 'users', op: 'insertMany', argsJson: '[null]' },
    ],
    ['delete without filter', { collection: 'users', op: 'delete' }],
    ['delete with null filter', { collection: 'users', op: 'delete', argsJson: 'null' }],
    [
      'delete with non-finite operand',
      { collection: 'users', op: 'delete', argsJson: '{"n":1e999}' },
    ],
    [
      'update with non-finite operand',
      { collection: 'users', op: 'update', argsJson: '{"filter":{"n":1e999},"ops":{"n":2}}' },
    ],
    ['update args not an object', { collection: 'users', op: 'update', argsJson: '[]' }],
    ['update without ops', { collection: 'users', op: 'update', argsJson: '{"filter":{}}' }],
    ['update without filter', { collection: 'users', op: 'update', argsJson: '{"ops":{}}' }],
    [
      'update ops is an array',
      { collection: 'users', op: 'update', argsJson: '{"filter":{},"ops":[]}' },
    ],
    [
      'optionsJson not a string',
      { collection: 'users', op: 'find', argsJson: '{}', optionsJson: 3 },
    ],
    [
      'options not an object',
      { collection: 'users', op: 'find', argsJson: '{}', optionsJson: '5' },
    ],
  ])('answers a query with %s with invalid_arg and never runs it', async (_label, fields) => {
    const authorize = vi.fn(() => true);
    const { t } = await connected({ authorize });
    t.inject({ type: 'query', id: 'bad', ...fields });
    await waitForResponse(t, 'bad');
    expect(errorKindFor(t, 'bad')).toBe('invalid_arg');
    expect(authorize).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, unknown>]>([
    ['no subscriptionId', { collection: 'users', filterJson: '{}' }],
    ['filterJson not JSON', { subscriptionId: 's', collection: 'users', filterJson: 'x' }],
    ['filter is an array', { subscriptionId: 's', collection: 'users', filterJson: '[]' }],
  ])('answers a subscribe with %s with invalid_arg', async (_label, fields) => {
    const { t } = await connected();
    t.inject({ type: 'subscribe', id: 'bad', ...fields });
    await waitForResponse(t, 'bad');
    expect(errorKindFor(t, 'bad')).toBe('invalid_arg');
  });

  it('refuses a malformed hello and closes the port', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'host-hard-'));
    const db = await open(join(dir, 'app.db'), { schema });
    const host = new Host(db, schema, new PermissiveAuthorizer());
    cleanups.push(async () => {
      await host.close();
      db.close();
      await rm(dir, { recursive: true, force: true });
    });
    const t = makeServer();
    host.acceptClient(t, sender);
    t.inject({ type: 'hello', clientId: 'c1', descriptor: 12 });
    await waitForResponse(t, 'hello');
    expect(errorKindFor(t, 'hello')).toBe('schema');
    expect(t.closed).toBe(1);
  });
});

describe('Host — authorizer arguments', () => {
  it.each(['delete', 'update'])(
    'never widens %s if the authorizer drops the filter',
    async (op) => {
      const { db, t } = await connected({
        authorize: (_sender, request) => {
          delete request.filter;
          return true;
        },
      });
      const user = { id: 'a', role: 'user' } as const;
      await db.users.insert(user);
      const filter = { id: 'other' };
      const argsJson = JSON.stringify(
        op === 'delete' ? filter : { filter, ops: { role: 'admin' } },
      );
      t.inject({ type: 'query', id: 'q', collection: 'users', op, argsJson });
      await waitForResponse(t, 'q');
      expect(errorKindFor(t, 'q')).toBe('invalid_arg');
      expect(await db.users.find()).toEqual([user]);
    },
  );

  it('receives parsed filter, doc and options for every op kind', async () => {
    const ops: BridgeOp[] = [];
    const { t } = await connected({
      authorize: (_s, op) => {
        ops.push(op);
        return true;
      },
    });
    const options = { sort: { n: 'asc' }, limit: 2 };
    t.inject({
      type: 'query',
      id: 'i',
      collection: 'users',
      op: 'insert',
      argsJson: '{"role":"admin","n":1}',
    });
    await waitForResponse(t, 'i');
    t.inject({
      type: 'query',
      id: 'f',
      collection: 'users',
      op: 'find',
      argsJson: '{"role":"admin"}',
      optionsJson: JSON.stringify(options),
    });
    t.inject({ type: 'query', id: 'o', collection: 'users', op: 'findOne', argsJson: '{}' });
    t.inject({
      type: 'query',
      id: 'c',
      collection: 'users',
      op: 'count',
      argsJson: '{}',
      optionsJson: '{"limit":1}',
    });
    t.inject({
      type: 'subscribe',
      id: 's',
      subscriptionId: 'sub-1',
      collection: 'users',
      filterJson: '{"role":"user"}',
      optionsJson: '{"limit":5}',
    });
    for (const id of ['f', 'o', 'c', 's']) await waitForResponse(t, id);
    t.inject({
      type: 'query',
      id: 'd',
      collection: 'users',
      op: 'delete',
      argsJson: '{"role":"admin"}',
    });
    await waitForResponse(t, 'd');

    expect(ops).toEqual([
      // The host fills the generated id (and defaults) before authorizing.
      { collection: 'users', kind: 'insert', doc: { id: expect.any(String), role: 'admin', n: 1 } },
      { collection: 'users', kind: 'find', filter: { role: 'admin' }, options },
      { collection: 'users', kind: 'findOne', filter: {} },
      { collection: 'users', kind: 'count', filter: {}, options: { limit: 1 } },
      {
        collection: 'users',
        kind: 'subscribe',
        filter: { role: 'user' },
        options: { limit: 5 },
        liveKind: 'list',
      },
      { collection: 'users', kind: 'delete', filter: { role: 'admin' } },
    ]);
    for (const id of ['i', 'f', 'o', 'c', 's', 'd']) expect(responseFor(t, id)?.ok).toBe(true);
  });

  it('receives update as one op with its filter and operators, and upsert with its doc', async () => {
    const ops: BridgeOp[] = [];
    const { t } = await connected({
      authorize: (_s, op) => {
        ops.push(op);
        return true;
      },
    });
    t.inject({
      type: 'query',
      id: 'u1',
      collection: 'users',
      op: 'upsert',
      argsJson: '{"id":"a","role":"user","n":1}',
    });
    await waitForResponse(t, 'u1');
    t.inject({
      type: 'query',
      id: 'u2',
      collection: 'users',
      op: 'update',
      argsJson: '{"filter":{"role":"user"},"ops":{"$inc":{"n":2}}}',
      optionsJson: '{"limit":1}',
    });
    await waitForResponse(t, 'u2');
    expect(ops).toEqual([
      { collection: 'users', kind: 'upsert', doc: { id: 'a', role: 'user', n: 1 } },
      { collection: 'users', kind: 'update', filter: { role: 'user' }, update: { $inc: { n: 2 } } },
    ]);
    expect(responseFor(t, 'u1')).toMatchObject({ ok: true, value: 'inserted' });
    expect(responseFor(t, 'u2')).toMatchObject({ ok: true, value: 1 });
  });

  it('receives insertMany as one op with every document', async () => {
    const ops: BridgeOp[] = [];
    const { t, db } = await connected({
      authorize: (_s, op) => {
        ops.push(op);
        return true;
      },
    });
    t.inject({
      type: 'query',
      id: 'm',
      collection: 'users',
      op: 'insertMany',
      argsJson: '[{"id":"a","role":"user"},{"id":"b","role":"admin"}]',
    });
    await waitForResponse(t, 'm');
    expect(ops).toEqual([
      {
        collection: 'users',
        kind: 'insertMany',
        docs: [
          { id: 'a', role: 'user' },
          { id: 'b', role: 'admin' },
        ],
      },
    ]);
    expect(responseFor(t, 'm')).toMatchObject({ ok: true, value: ['a', 'b'] });
    expect(await db.users.count()).toBe(2);
  });

  it('a denied insertMany writes nothing', async () => {
    const { t, db } = await connected({ authorize: (_s, op) => op.kind !== 'insertMany' });
    t.inject({
      type: 'query',
      id: 'm',
      collection: 'users',
      op: 'insertMany',
      argsJson: '[{"role":"user"}]',
    });
    await waitForResponse(t, 'm');
    expect(errorKindFor(t, 'm')).toBe('forbidden');
    expect(await db.users.count()).toBe(0);
  });

  it('a denied update never runs', async () => {
    const { t } = await connected({ authorize: (_s, op) => op.kind !== 'update' });
    t.inject({
      type: 'query',
      id: 'ins',
      collection: 'users',
      op: 'insert',
      argsJson: '{"id":"a","role":"user"}',
    });
    await waitForResponse(t, 'ins');
    t.inject({
      type: 'query',
      id: 'upd',
      collection: 'users',
      op: 'update',
      argsJson: '{"filter":{},"ops":{"role":"admin"}}',
    });
    await waitForResponse(t, 'upd');
    t.inject({ type: 'query', id: 'chk', collection: 'users', op: 'find', argsJson: '{}' });
    await waitForResponse(t, 'chk');
    expect(errorKindFor(t, 'upd')).toBe('forbidden');
    expect(responseFor(t, 'chk')).toMatchObject({ ok: true, value: [{ id: 'a', role: 'user' }] });
  });
});

describe('Host — error kinds', () => {
  it('reports an unclassified error as kind "internal" with its message', async () => {
    const { t } = await connected({
      authorize: () => {
        throw new TypeError('lookup table missing');
      },
    });
    t.inject({ type: 'query', id: 'q', collection: 'users', op: 'find', argsJson: '{}' });
    await waitForResponse(t, 'q');
    const r = responseFor(t, 'q');
    expect(r?.ok).toBe(false);
    expect(r !== undefined && !r.ok ? r.error : undefined).toEqual({
      kind: 'internal',
      message: 'lookup table missing',
    });
  });

  it('reads the kind from a "[kind] message" error the authorizer throws', async () => {
    const { t } = await connected({
      authorize: () => {
        throw new Error('[storage] permission lookup failed');
      },
    });
    t.inject({ type: 'query', id: 'q', collection: 'users', op: 'find', argsJson: '{}' });
    await waitForResponse(t, 'q');
    const r = responseFor(t, 'q');
    expect(r !== undefined && !r.ok ? r.error : undefined).toEqual({
      kind: 'storage',
      message: 'permission lookup failed',
    });
  });

  it('keeps the kind of a typed core error', async () => {
    const { t } = await connected();
    t.inject({
      type: 'query',
      id: 'q',
      collection: 'users',
      op: 'find',
      argsJson: '{"role":{"$regex":"a"}}',
    });
    await waitForResponse(t, 'q');
    expect(errorKindFor(t, 'q')).toBe('invalid_arg');
  });
});

describe('Host — subscriptions', () => {
  it('a duplicate subscriptionId disposes the previous live query', async () => {
    const { db, t } = await connected();
    for (const id of ['s1', 's2']) {
      t.inject({
        type: 'subscribe',
        id,
        subscriptionId: 'dup',
        collection: 'users',
        filterJson: '{}',
      });
      await waitForResponse(t, id);
    }
    expect(responseFor(t, 's2')?.ok).toBe(true);
    const before = t.sent.length;
    await db.users.insert({ role: 'admin' });
    // The live subscription's emit is the positive signal; the quiet period
    // then gives a leaked first subscription the chance to emit as well.
    await eventually(() => {
      expect(t.sent.slice(before).some((e) => e.type === 'subscribe-emit')).toBe(true);
    });
    await quietPeriod();
    const emits = t.sent.slice(before).filter((e) => e.type === 'subscribe-emit');
    expect(emits).toHaveLength(1);
  });

  it('a cancel that arrives while the subscription is registering still releases it', async () => {
    const { db, t } = await connected();
    t.inject({
      type: 'subscribe',
      id: 's1',
      subscriptionId: 'early',
      collection: 'users',
      filterJson: '{}',
    });
    t.inject({ type: 'subscribe-cancel', subscriptionId: 'early' });
    // The cancelled registration never answers, so watch the change land
    // through an independent live query instead.
    const before = t.sent.length;
    await afterLiveDelivery(db, () => db.users.insert({ role: 'admin' }));
    expect(t.sent.slice(before).filter((e) => e.type === 'subscribe-emit')).toHaveLength(0);
  });

  it('a subscription that finishes registering after the port closed is released', async () => {
    const { db, t } = await connected();
    t.inject({
      type: 'subscribe',
      id: 's1',
      subscriptionId: 'late',
      collection: 'users',
      filterJson: '{}',
    });
    t.close();
    const before = t.sent.length;
    await afterLiveDelivery(db, () => db.users.insert({ role: 'admin' }));
    expect(t.sent.slice(before).filter((e) => e.type === 'subscribe-emit')).toHaveLength(0);
  });
});

describe('Host — close', () => {
  it('says bye to every connected port and closes it', async () => {
    const { host, t } = await connected();
    await host.close();
    expect(t.sent.at(-1)).toEqual({ type: 'bye', reason: 'host closed' });
    expect(t.closed).toBe(1);
  });
});
