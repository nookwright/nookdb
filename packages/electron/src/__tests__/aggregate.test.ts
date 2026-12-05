// @vitest-environment node
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { NookSchemaError, open, s, type LiveQuery } from 'nookdb';
import { Host, type ServerTransport, type SenderInfo } from '../main/host.js';
import { parseRequest } from '../main/validate.js';
import type { Authorizer, BridgeOp } from '../shared/authorizer.js';
import { NookForbiddenError } from '../shared/errors.js';
import { connectNook, type RemoteDatabase } from '../renderer/index.js';
import type { Envelope, Transport } from '../shared/wire.js';

const schema = {
  orders: s
    .collection({
      id: s.id(),
      status: s.enum(['paid', 'open']),
      total: s.number(),
      customer: s.string().optional(),
    })
    .index('status'),
  secrets: s.collection({ id: s.id(), n: s.number() }),
};

interface Order {
  id: string;
  status: 'paid' | 'open';
  total: number;
  customer?: string;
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
function recordingAuthorizer(
  allow: (op: BridgeOp) => boolean = () => true,
): Authorizer & { ops: BridgeOp[] } {
  const ops: BridgeOp[] = [];
  return {
    ops,
    authorize(_sender, op) {
      ops.push(op);
      return allow(op);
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

describe('aggregate over the bridge', () => {
  it('runs in the main process and returns typed rows', async () => {
    await withBridge(recordingAuthorizer(), async (remote) => {
      await remote.orders.insertMany([
        { status: 'paid', total: 10, customer: 'ann' },
        { status: 'paid', total: 5 },
        { status: 'open', total: 1, customer: 'ann' },
      ]);
      const rows = await remote.orders.aggregate({
        filter: { total: { $gt: 1 } },
        groupBy: 'status',
        count: true,
        sum: 'total',
        max: 'customer',
      });
      expectTypeOf(rows).toEqualTypeOf<
        {
          status: 'paid' | 'open';
          count: number;
          sum: { total: number };
          max: { customer: string | null };
        }[]
      >();
      expect(rows).toEqual([
        { status: 'paid', count: 2, sum: { total: 15 }, max: { customer: 'ann' } },
      ]);
    });
  });

  it('reports core validation errors with their type', async () => {
    await withBridge(recordingAuthorizer(), async (remote) => {
      // @ts-expect-error — sum takes number fields only.
      await expect(remote.orders.aggregate({ sum: 'status' })).rejects.toThrow(NookSchemaError);
    });
  });

  it('liveAggregate emits only when the rows change', async () => {
    await withBridge(recordingAuthorizer(), async (remote) => {
      const lq = remote.orders.liveAggregate({
        filter: { status: 'paid' },
        count: true,
        sum: 'total',
      });
      expectTypeOf(lq).toEqualTypeOf<
        LiveQuery<Order, { count: number; sum: { total: number } }[]>
      >();
      const seen: unknown[] = [];
      lq.subscribe((rows) => seen.push(rows));
      await lq.ready();
      expect(lq.value).toEqual([{ count: 0, sum: { total: 0 } }]);
      await remote.orders.insert({ status: 'open', total: 3 });
      await remote.orders.insert({ status: 'paid', total: 4 });
      await vi.waitFor(() => expect(seen).toHaveLength(2));
      expect(seen[1]).toEqual([{ count: 1, sum: { total: 4 } }]);
      lq.dispose();
    });
  });

  it('the authorizer sees the filter and the aggregation, and can refuse it', async () => {
    const auth = recordingAuthorizer((op) => op.collection !== 'secrets');
    await withBridge(auth, async (remote) => {
      await remote.orders.aggregate({ filter: { status: 'paid' }, groupBy: 'status', count: true });
      const lq = remote.orders.liveAggregate({ sum: 'total', sort: { 'sum.total': 'desc' } });
      await lq.ready();
      lq.dispose();
      await expect(remote.secrets.aggregate({ sum: 'n' })).rejects.toThrow(NookForbiddenError);
    });
    expect(auth.ops.filter((op) => op.collection === 'orders')).toEqual([
      {
        collection: 'orders',
        kind: 'aggregate',
        filter: { status: 'paid' },
        aggregate: { groupBy: ['status'], count: true },
      },
      {
        collection: 'orders',
        kind: 'subscribe',
        filter: {},
        liveKind: 'aggregate',
        aggregate: { sum: ['total'], sort: [['sum.total', 'desc']] },
      },
    ]);
  });
});

describe('aggregate envelope validation', () => {
  const query = (extra: Record<string, unknown>): unknown => ({
    type: 'query',
    id: 'r1',
    collection: 'orders',
    op: 'aggregate',
    argsJson: '{}',
    ...extra,
  });

  it('parses the filter and the aggregation', () => {
    expect(parseRequest(query({ optionsJson: '{"count":true}' }))).toMatchObject({
      kind: 'query',
      op: 'aggregate',
      payload: {},
      aggregate: { count: true },
      options: undefined,
    });
    expect(
      parseRequest({
        type: 'subscribe',
        id: 'r2',
        subscriptionId: 's1',
        collection: 'orders',
        filterJson: '{"status":"paid"}',
        optionsJson: '{"sum":["total"]}',
        liveKind: 'aggregate',
      }),
    ).toMatchObject({
      kind: 'subscribe',
      liveKind: 'aggregate',
      filter: { status: 'paid' },
      aggregate: { sum: ['total'] },
      options: undefined,
    });
  });

  it('refuses a missing, non-object or filter-carrying aggregation', () => {
    for (const extra of [
      {},
      { optionsJson: '[1]' },
      { optionsJson: 'nope' },
      { optionsJson: '{"filter":{}}' },
      { argsJson: '[]', optionsJson: '{"count":true}' },
    ]) {
      const r = parseRequest(query(extra));
      expect(r.kind, JSON.stringify(extra)).toBe('invalid');
    }
  });
});
