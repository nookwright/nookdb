// @vitest-environment node
// A document inserted from the renderer must be stored exactly as the same
// insert made in the main process: generated id, literal and function
// defaults, dates serialized the same way.
import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open, s, type SchemaShape } from 'nookdb';
import { Host, type ServerTransport, type SenderInfo } from '../main/host.js';
import { PermissiveAuthorizer, type Authorizer, type BridgeOp } from '../shared/authorizer.js';
import { connectNook } from '../renderer/index.js';
import type { Envelope, Transport } from '../shared/wire.js';

const sender: SenderInfo = { frameUrl: 'app://x/i.html', origin: null, webContentsId: 1 };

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

let counter = 0;
const schema = {
  notes: s.collection({
    id: s.id(),
    title: s.string(),
    done: s.boolean().default(false),
    tags: s.array(s.string()).default([]),
    priority: s.number().default(() => ++counter),
    createdAt: s.date().default(() => new Date('2026-01-02T03:04:05.000Z')),
    kind: s.enum(['a', 'b']).default('a'),
  }),
} satisfies SchemaShape;

async function withBoth(
  fn: (
    main: Awaited<ReturnType<typeof open<typeof schema>>>,
    remote: Awaited<ReturnType<typeof connectNook<typeof schema>>>,
  ) => Promise<void>,
  authorizer: Authorizer = new PermissiveAuthorizer(),
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'defaults-parity-'));
  const db = await open(join(dir, 'app.db'), { schema });
  const host = new Host(db, schema, authorizer);
  const { client, server } = makePortPair();
  host.acceptClient(server, sender);
  const remote = await connectNook({ schema, transport: client });
  try {
    await fn(db, remote);
  } finally {
    remote.disconnect();
    await host.close();
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function withoutVolatile(doc: Record<string, unknown>): Record<string, unknown> {
  const rest = { ...doc };
  delete rest['id'];
  delete rest['priority'];
  return rest;
}

describe('renderer writes fill schema defaults like main-process writes', () => {
  it('insert', async () => {
    await withBoth(async (main, remote) => {
      await main.notes.insert({ id: 'm', title: 'x' });
      await remote.notes.insert({ id: 'r', title: 'x' });
      const m = (await main.notes.findOne({ id: 'm' })) as Record<string, unknown>;
      const r = (await main.notes.findOne({ id: 'r' })) as Record<string, unknown>;
      expect(withoutVolatile(r)).toEqual(withoutVolatile(m));
      expect(r).toMatchObject({
        done: false,
        tags: [],
        kind: 'a',
        createdAt: '2026-01-02T03:04:05.000Z',
      });
      expect(typeof r['priority']).toBe('number');
    });
  });

  it('insert without an id generates a UUID v7 on both sides', async () => {
    await withBoth(async (main, remote) => {
      await main.notes.insert({ title: 'main' });
      await remote.notes.insert({ title: 'remote' });
      const all = (await main.notes.find()) as Record<string, unknown>[];
      expect(all).toHaveLength(2);
      for (const d of all) expect(d['id']).toMatch(UUID_V7);
      const byTitle: Record<string, Record<string, unknown>> = Object.fromEntries(
        all.map((d) => [d['title'], withoutVolatile(d)]),
      );
      expect({ ...byTitle['remote'], title: 'main' }).toEqual(byTitle['main']);
    });
  });

  it('insertMany', async () => {
    await withBoth(async (main, remote) => {
      const ids = await remote.notes.insertMany([{ title: 'a' }, { id: 'given', title: 'b' }]);
      expect(ids[0]).toMatch(UUID_V7);
      expect(ids[1]).toBe('given');
      await main.notes.insertMany([{ id: 'm', title: 'b' }]);
      const r = (await main.notes.findOne({ id: 'given' })) as Record<string, unknown>;
      const m = (await main.notes.findOne({ id: 'm' })) as Record<string, unknown>;
      expect(withoutVolatile(r)).toEqual(withoutVolatile(m));
      const generated = (await main.notes.findOne({ id: ids[0]! })) as Record<
        string,
        unknown
      >;
      expect(generated).toMatchObject({ title: 'a', done: false, tags: [], kind: 'a' });
    });
  });

  it('upsert (insert branch)', async () => {
    await withBoth(async (main, remote) => {
      await remote.notes.upsert({ id: 'r', title: 'x' });
      await main.notes.upsert({ id: 'm', title: 'x' });
      const r = (await main.notes.findOne({ id: 'r' })) as Record<string, unknown>;
      const m = (await main.notes.findOne({ id: 'm' })) as Record<string, unknown>;
      expect(withoutVolatile(r)).toEqual(withoutVolatile(m));
      expect(r).toMatchObject({ done: false, createdAt: '2026-01-02T03:04:05.000Z' });
    });
  });

  it('inside a renderer transaction', async () => {
    await withBoth(async (main, remote) => {
      await remote.transaction(async (tx) => {
        await tx.notes.insert({ id: 'r', title: 'x' });
      });
      await main.transaction(async (tx) => {
        await tx.notes.insert({ id: 'm', title: 'x' });
      });
      const r = (await main.notes.findOne({ id: 'r' })) as Record<string, unknown>;
      const m = (await main.notes.findOne({ id: 'm' })) as Record<string, unknown>;
      expect(withoutVolatile(r)).toEqual(withoutVolatile(m));
    });
  });
});

describe('the host fills defaults before the authorizer runs', () => {
  it('the authorizer sees the document that is stored', async () => {
    const seen: BridgeOp[] = [];
    const recording: Authorizer = {
      authorize: (_sender, op) => {
        seen.push(structuredClone(op));
        return true;
      },
    };
    await withBoth(async (main, remote) => {
      await remote.notes.insert({ title: 'one' });
      await remote.notes.insertMany([{ title: 'two' }]);
      await remote.notes.upsert({ id: 'u', title: 'three' });
      const writes = seen.filter((op) => op.kind !== 'find');
      const authorized = writes.flatMap((op) => (op.kind === 'insertMany' ? op.docs : [op.doc]));
      expect(authorized).toHaveLength(3);
      for (const doc of authorized) {
        const d = doc!;
        expect(typeof d['id']).toBe('string');
        const stored = await main.notes.findOne({ id: d['id'] as string });
        expect(stored).toEqual(d);
      }
    }, recording);
  });
});
