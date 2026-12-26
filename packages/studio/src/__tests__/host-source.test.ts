import { afterEach, describe, expect, it } from 'vitest';
import { open, type SchemaShape } from 'nookdb';
import {
  Host,
  PermissiveAuthorizer,
  type Authorizer,
  type ServerTransport,
} from '@nookdb/electron/main';
import { connectNook, type Transport } from '@nookdb/electron/renderer';
import { createStudioSource, type Explainer } from '../source/create-source.js';
import { parseDescriptor } from '../source/describe.js';
import { schemaFromDescriptor } from '../source/descriptor-schema.js';
import type { StudioChange } from '../source/types.js';
import { eventually, post, schema, user, type Schema } from './fixtures/schema.js';

type Envelope = Parameters<Transport['postMessage']>[0];

/** An in-memory port pair, like the Electron MessageChannel the bridge uses. */
function portPair(): { client: Transport; server: ServerTransport } {
  let toClient: ((env: Envelope) => void) | null = null;
  let toServer: ((env: Envelope) => void) | null = null;
  const closers: (() => void)[] = [];
  const close = (): void => {
    for (const h of closers.splice(0)) h();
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
        closers.push(h);
      },
      close,
    },
    server: {
      postMessage: (env) => deliver(toClient, env),
      onmessage: (h) => {
        toServer = h;
      },
      onclose: (h) => {
        closers.push(h);
      },
      close,
    },
  };
}

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

/**
 * A running "app": a main-process database behind a Host, and a Studio
 * renderer connected to it with a schema rebuilt from the descriptor, as
 * the Studio window does.
 */
async function bridged(
  options: {
    changeLog?: boolean;
    authorizer?: Authorizer;
    explain?: boolean;
    write?: boolean;
  } = {},
) {
  const db = await open(':memory:', {
    schema,
    ...(options.changeLog === true ? { changeLog: true } : {}),
  });
  await db.users.insertMany([user(1), user(2), user(3)]);
  await db.posts.insertMany([post(1, 'u01'), post(2, 'u02')]);
  const host = new Host<Schema>(db, schema, options.authorizer ?? new PermissiveAuthorizer());
  cleanup.push(async () => {
    await host.close();
    db.close();
  });
  const { client, server } = portPair();
  host.acceptClient(server, {
    frameUrl: 'file:///studio/index.html',
    origin: null,
    webContentsId: 7,
  });

  // What the Studio window gets from the main process: only the descriptor.
  const { toDescriptor } = await import('nookdb');
  const rebuilt: SchemaShape = schemaFromDescriptor(parseDescriptor(toDescriptor(schema)));
  const remote = await connectNook({ schema: rebuilt, transport: client });
  cleanup.push(() => remote.close());

  const main = db as unknown as Record<
    string,
    {
      explain: (f: unknown, o: unknown) => Promise<never>;
      explainSearch: (q: string, o: unknown) => Promise<never>;
      explainAggregate: (s: unknown) => Promise<never>;
    }
  >;
  const explainer: Explainer = {
    explain: (c, f, o) => main[c]!.explain(f, o),
    explainSearch: (c, q, o) => main[c]!.explainSearch(q, o),
    explainAggregate: (c, s) => main[c]!.explainAggregate(s),
  };
  const source = await createStudioSource(remote, {
    schema: rebuilt,
    mode: 'electron',
    title: 'My App',
    ...(options.write === undefined ? {} : { write: options.write }),
    ...(options.explain === false ? {} : { explainer }),
  });
  cleanup.push(() => source.close());
  return { db, source };
}

describe('createStudioSource over the Electron bridge', () => {
  it('reads through the host', async () => {
    const { source } = await bridged();
    expect(await source.counts()).toEqual({ posts: 2, users: 3 });
    const page = await source.find('users', { sort: [['age', 'desc']], limit: 2, offset: 0 });
    expect(page.rows.map((r) => r.id)).toEqual(['u03', 'u02']);
    expect(page.total).toBe(3);
    const hits = await source.find('posts', { search: 'cloud', limit: 10, offset: 0 });
    expect(hits.rows.map((r) => r.id)).toEqual(['p01']);
  });

  it('explains through the explainer, or says it cannot', async () => {
    const { source } = await bridged();
    expect((await source.info()).explain).toBe(true);
    const plan = await source.explain('users', {
      filter: { email: 'user1@example.com' },
      limit: 10,
      offset: 0,
    });
    expect(plan).toMatchObject({ kind: 'find', plan: { index: 'email' } });

    const { source: without } = await bridged({ explain: false });
    const info = await without.info();
    expect(info.explain).toBe(false);
    await expect(without.explain('users', { limit: 10, offset: 0 })).rejects.toThrow(
      /not available/,
    );
  });

  it('refreshes when the app writes (live queries over the bridge)', async () => {
    const { source, db } = await bridged();
    let changes = 0;
    source.watch('users', { limit: 50, offset: 0 }, () => changes++);
    let counts: Record<string, number> = {};
    source.watchCounts((c) => {
      counts = c;
    });
    await eventually(() => expect(counts.users).toBe(3));
    await db.users.insert(user(4));
    await eventually(() => expect(changes).toBeGreaterThan(0));
    await eventually(() => expect(counts.users).toBe(4));
  });

  it('streams changes from live queries without a change log', async () => {
    const { source, db } = await bridged();
    expect((await source.info()).changes).toBe('live');
    const seen: StudioChange[] = [];
    const stop = source.changes((c) => seen.push(c));
    await stop.ready;
    await db.posts.update({ id: 'p01' }, { title: 'Edited in the app' });
    await eventually(() => expect(seen).toHaveLength(1));
    expect(seen[0]).toMatchObject({ collection: 'posts', op: 'update', id: 'p01' });
  });

  it('reports a Studio write made immediately after subscribing over the bridge', async () => {
    const { source } = await bridged({ write: true });
    const seen: StudioChange[] = [];
    const stop = source.changes((c) => seen.push(c));
    await source.insert('users', user(4));
    await eventually(() => expect(seen).toHaveLength(1));
    expect(seen[0]).toMatchObject({ op: 'insert', collection: 'users', id: 'u04' });
    stop();
  });

  it('streams the change log over the bridge when the host records one', async () => {
    const { source, db } = await bridged({ changeLog: true });
    expect((await source.info()).changes).toBe('log');
    const seen: StudioChange[] = [];
    source.changes((c) => seen.push(c));
    await eventually(() => expect(seen).toHaveLength(5));
    await db.users.delete({ id: 'u03' });
    await eventually(() => expect(seen).toHaveLength(6));
    expect(seen[5]).toMatchObject({ collection: 'users', op: 'delete', id: 'u03', after: null });
  });

  it('falls back to live changes when the authorizer refuses the change log', async () => {
    const authorizer: Authorizer = { authorize: (_s, op) => op.kind !== 'changes' };
    const { source } = await bridged({ changeLog: true, authorizer });
    expect((await source.info()).changes).toBe('live');
  });

  it('writes through the host with write access', async () => {
    const { source, db } = await bridged({ write: true });
    const current = (await source.get('users', 'u02'))!;
    await source.update('users', 'u02', { ...current, role: 'admin' });
    expect((await db.users.findOne({ id: 'u02' }))!.role).toBe('admin');
    const stored = await source.insert('posts', {
      authorId: 'u01',
      title: 'T',
      body: 'B',
      published: true,
      score: null,
    });
    expect(typeof stored.id).toBe('string');
  });
});
