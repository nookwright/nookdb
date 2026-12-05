// @vitest-environment node
import { describe, expect, expectTypeOf, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NookSchemaError, open, s, type SchemaShape } from 'nookdb';
import { Host, type ServerTransport, type SenderInfo } from '../main/host.js';
import { PermissiveAuthorizer } from '../shared/authorizer.js';
import { connectNook, type RemoteDatabase } from '../renderer/index.js';
import type { Envelope, Transport } from '../shared/wire.js';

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

describe('RemoteDatabase surface', () => {
  it('exposes collections, close and disconnect only', async () => {
    await withBridge(peopleSchema, (remote) => {
      expect(Object.keys(remote).sort()).toEqual(['close', 'disconnect', 'people']);
      return Promise.resolve();
    });
  });

  it('does not type main-process-only methods', () => {
    type Remote = RemoteDatabase<typeof peopleSchema>;
    expectTypeOf<Remote>().not.toHaveProperty('backup');
    expectTypeOf<Remote>().not.toHaveProperty('restore');
    expectTypeOf<Remote>().not.toHaveProperty('transaction');
    expectTypeOf<Remote>().not.toHaveProperty('listCollectionNames');
    expectTypeOf<Remote>().toHaveProperty('disconnect');
    expectTypeOf<Remote>().toHaveProperty('people');
  });
});

describe('connectNook reserved collection names', () => {
  it.each(['close', 'disconnect', 'backup', 'transaction'])(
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
