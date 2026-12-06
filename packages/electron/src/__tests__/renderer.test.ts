// @vitest-environment node
import { describe, expect, expectTypeOf, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  NookClosedError,
  NookConflictError,
  NookInvalidArgError,
  NookSchemaError,
  open,
  s,
  type SchemaShape,
} from 'nookdb';
import { Host, type ServerTransport, type SenderInfo } from '../main/host.js';
import { PermissiveAuthorizer } from '../shared/authorizer.js';
import {
  connectNook,
  NookClosedError as RendererClosedError,
  NookTimeoutError,
  type RemoteDatabase,
} from '../renderer/index.js';
import type { Envelope, Transport } from '../shared/wire.js';
import { eventually, quietPeriod } from './helpers/wait.js';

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

async function withBridge<TSchema extends SchemaShape>(
  schema: TSchema,
  fn: (remote: RemoteDatabase<TSchema>) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'renderer-'));
  const db = await open(join(dir, 'app.db'), { schema });
  const host = new Host(db, schema, new PermissiveAuthorizer());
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

const peopleSchema = {
  people: s.collection({
    uid: s.id(),
    name: s.string(),
    team: s.string(),
  }),
};

describe('renderer insertMany', () => {
  it('inserts the batch in the main process and returns the ids', async () => {
    await withBridge(peopleSchema, async (remote) => {
      const ids = await remote.people.insertMany([
        { uid: 'a', name: 'Ada', team: 'red' },
        { name: 'Bob', team: 'blue' },
      ]);
      expect(ids[0]).toBe('a');
      expect(ids).toHaveLength(2);
      // The id the main process generated is the stored one.
      expect((await remote.people.findOne({ uid: ids[1]! }))?.name).toBe('Bob');
      expect(await remote.people.count()).toBe(2);
    });
  });

  it('a failing batch writes nothing and the error names the document', async () => {
    await withBridge(peopleSchema, async (remote) => {
      await remote.people.insert({ uid: 'a', name: 'Ada', team: 'red' });
      const err: unknown = await remote.people
        .insertMany([
          { uid: 'b', name: 'Bob', team: 'red' },
          { uid: 'a', name: 'Again', team: 'red' },
        ])
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NookConflictError);
      expect((err as NookConflictError).index).toBe(1);
      expect(await remote.people.count()).toBe(1);
    });
  });

  it('a live query in the renderer sees the batch as one change', async () => {
    await withBridge(peopleSchema, async (remote) => {
      const lq = remote.people.live();
      await lq.ready();
      const seen: number[] = [];
      const off = lq.subscribe((docs) => seen.push(docs.length));
      await remote.people.insertMany([
        { name: 'A', team: 'x' },
        { name: 'B', team: 'x' },
        { name: 'C', team: 'x' },
      ]);
      await eventually(() => expect(seen.at(-1)).toBe(3));
      // The batch has been seen; a split change would show up in this window.
      await quietPeriod(50);
      off();
      lq.dispose();
      expect(seen).toEqual([0, 3]);
    });
  });
});

describe('renderer update with a custom id field', () => {
  it('patches only the matched doc and keeps every other doc', async () => {
    await withBridge(peopleSchema, async (remote) => {
      await remote.people.insert({ uid: 'a', name: 'Ada', team: 'red' });
      await remote.people.insert({ uid: 'b', name: 'Bob', team: 'red' });
      await remote.people.insert({ uid: 'c', name: 'Cy', team: 'blue' });

      expect(await remote.people.update({ name: 'Bob' }, { team: 'green' })).toBe(1);

      expect(await remote.people.find({}, { sort: { uid: 'asc' } })).toEqual([
        { uid: 'a', name: 'Ada', team: 'red' },
        { uid: 'b', name: 'Bob', team: 'green' },
        { uid: 'c', name: 'Cy', team: 'blue' },
      ]);
    });
  });

  it('rejects a patch that changes the id field and writes nothing', async () => {
    await withBridge(peopleSchema, async (remote) => {
      await remote.people.insert({ uid: 'a', name: 'Ada', team: 'red' });
      await remote.people.insert({ uid: 'b', name: 'Bob', team: 'red' });

      await expect(remote.people.update({ uid: 'a' }, { uid: 'z' })).rejects.toBeInstanceOf(
        NookSchemaError,
      );
      expect(await remote.people.count()).toBe(2);
      expect(await remote.people.findOne({ uid: 'a' })).toEqual({
        uid: 'a',
        name: 'Ada',
        team: 'red',
      });
    });
  });
});

const countersSchema = {
  counters: s
    .collection({
      id: s.id(),
      name: s.string(),
      n: s.number().int(),
      tags: s.array(s.string()).optional(),
    })
    .uniqueIndex('name'),
};

describe('renderer update and upsert', () => {
  it('sends update operators to the host as one request', async () => {
    await withBridge(countersSchema, async (remote) => {
      await remote.counters.insert({ id: 'a', name: 'a', n: 1 });
      await remote.counters.insert({ id: 'b', name: 'b', n: 5 });
      expect(await remote.counters.update({}, { $inc: { n: 1 }, $push: { tags: 'x' } })).toBe(2);
      expect(await remote.counters.update({ id: 'a' }, { tags: undefined })).toBe(1);
      expect(await remote.counters.find({}, { sort: { id: 'asc' } })).toEqual([
        { id: 'a', name: 'a', n: 2 },
        { id: 'b', name: 'b', n: 6, tags: ['x'] },
      ]);
    });
  });

  it('an update that conflicts on any document changes none of them', async () => {
    await withBridge(countersSchema, async (remote) => {
      await remote.counters.insert({ id: 'a', name: 'a', n: 1 });
      await remote.counters.insert({ id: 'b', name: 'b', n: 1 });
      await expect(remote.counters.update({}, { name: 'same' })).rejects.toBeInstanceOf(
        NookConflictError,
      );
      expect((await remote.counters.find({}, { sort: { id: 'asc' } })).map((c) => c.name)).toEqual([
        'a',
        'b',
      ]);
    });
  });

  it('upsert inserts, then replaces', async () => {
    await withBridge(countersSchema, async (remote) => {
      expect(await remote.counters.upsert({ id: 'a', name: 'a', n: 1, tags: ['t'] })).toBe(
        'inserted',
      );
      expect(await remote.counters.upsert({ id: 'a', name: 'a2', n: 2 })).toBe('replaced');
      expect(await remote.counters.find()).toEqual([{ id: 'a', name: 'a2', n: 2 }]);
    });
  });
});

describe('RemoteDatabase surface', () => {
  it('exposes collections, close, disconnect, transaction and the history members only', async () => {
    await withBridge(peopleSchema, (remote) => {
      expect(Object.keys(remote).sort()).toEqual(
        [
          'canRedo',
          'canUndo',
          'changeLog',
          'changes',
          'clearUndo',
          'close',
          'disconnect',
          'onUndoChange',
          'people',
          'redo',
          'transaction',
          'undo',
        ].sort(),
      );
      return Promise.resolve();
    });
  });

  it('does not type main-process-only methods', () => {
    type Remote = RemoteDatabase<typeof peopleSchema>;
    expectTypeOf<Remote>().not.toHaveProperty('backup');
    expectTypeOf<Remote>().not.toHaveProperty('restore');
    expectTypeOf<Remote>().toHaveProperty('transaction');
    expectTypeOf<Remote>().not.toHaveProperty('listCollectionNames');
    expectTypeOf<Remote>().toHaveProperty('disconnect');
    expectTypeOf<Remote>().toHaveProperty('people');
  });
});

describe('connectNook reserved collection names', () => {
  it.each(['close', 'disconnect', 'backup', 'transaction', 'undo', 'changes'])(
    'rejects a collection named %s before connecting',
    async (name) => {
      const schema = { [name]: s.collection({ id: s.id() }) };
      const { client } = makePortPair();
      let posted = false;
      const spy: Transport = {
        ...client,
        postMessage: (env) => {
          posted = true;
          client.postMessage(env);
        },
      };
      const err = await connectNook({ schema, transport: spy }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NookSchemaError);
      expect((err as Error).message).toContain(`'${name}'`);
      expect(posted).toBe(false);
    },
  );
});

describe('connectNook robustness', () => {
  it('rejects with NookTimeoutError when the host never answers the handshake', async () => {
    const { client } = makePortPair(); // nobody listens on the server side
    await expect(
      connectNook({ schema: peopleSchema, transport: client, timeoutMs: 30 }),
    ).rejects.toBeInstanceOf(NookTimeoutError);
  });

  it('a call the host does not answer rejects with NookTimeoutError', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'renderer-'));
    const db = await open(join(dir, 'app.db'), { schema: peopleSchema });
    // An authorizer that never decides keeps the call pending forever.
    const host = new Host(db, peopleSchema, { authorize: () => new Promise<boolean>(() => {}) });
    const { client, server } = makePortPair();
    host.acceptClient(server, sender);
    try {
      const remote = await connectNook({ schema: peopleSchema, transport: client, timeoutMs: 500 });
      await expect(remote.people.count()).rejects.toBeInstanceOf(NookTimeoutError);
    } finally {
      await host.close();
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('when the host closes, pending calls reject and live queries get onError with NookClosedError', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'renderer-'));
    const db = await open(join(dir, 'app.db'), { schema: peopleSchema });
    let release: (() => void) | undefined;
    const host = new Host(db, peopleSchema, {
      authorize: (_s, op) =>
        op.kind === 'count' ? new Promise<boolean>((r) => (release = () => r(true))) : true,
    });
    const { client, server } = makePortPair();
    host.acceptClient(server, sender);
    try {
      const remote = await connectNook({ schema: peopleSchema, transport: client });
      const lq = remote.people.live();
      await lq.ready();
      const errors: unknown[] = [];
      lq.subscribe(
        () => {},
        (e) => errors.push(e),
      );
      const pending = remote.people.count();
      // Close only once the count is parked in the authorizer.
      await eventually(() => expect(release).toBeDefined());
      await host.close();
      await expect(pending).rejects.toBeInstanceOf(NookClosedError);
      await eventually(() => expect(errors).toHaveLength(1));
      expect(errors[0]).toBeInstanceOf(NookClosedError);
      await expect(remote.people.find()).rejects.toBeInstanceOf(NookClosedError);
      // The renderer entry exports the same class, for pages that import
      // nothing else from nookdb.
      expect(RendererClosedError).toBe(NookClosedError);
      expect(errors[0]).toBeInstanceOf(RendererClosedError);
    } finally {
      release?.();
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reports a host error by its explicit kind', async () => {
    await withBridge(peopleSchema, async (remote) => {
      await expect(remote.people.find({ name: { $regex: 'x' } } as never)).rejects.toBeInstanceOf(
        NookInvalidArgError,
      );
    });
  });
});

describe('connectNook with a schema that differs from the host', () => {
  it('rejects with a NookSchemaError that says what to fix', async () => {
    const hostSchema = { people: s.collection({ uid: s.id(), name: s.string() }) };
    const rendererSchema = {
      people: s.collection({ uid: s.id(), name: s.string(), team: s.string() }),
    };
    const dir = await mkdtemp(join(tmpdir(), 'renderer-mismatch-'));
    const db = await open(join(dir, 'app.db'), { schema: hostSchema });
    const host = new Host(db, hostSchema, new PermissiveAuthorizer());
    const { client, server } = makePortPair();
    // A real MessagePort delivers the messages posted before a close first.
    const ordered: ServerTransport = {
      ...server,
      close: () => queueMicrotask(() => server.close()),
    };
    host.acceptClient(ordered, sender);
    try {
      const err = await connectNook({ schema: rendererSchema, transport: client }).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(NookSchemaError);
      expect((err as Error).message).toMatch(/descriptor mismatch/);
      expect((err as Error).message).toMatch(/same schema/);
    } finally {
      await host.close();
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
