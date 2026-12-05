// @vitest-environment node
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { NookInvalidArgError, NookReferenceError, open, s } from 'nookdb';
import { Host, type ServerTransport, type SenderInfo } from '../main/host.js';
import { allowCollections, type Authorizer, type BridgeOp } from '../shared/authorizer.js';
import { NookForbiddenError } from '../shared/errors.js';
import { connectNook, type RemoteDatabase } from '../renderer/index.js';
import type { Envelope, Transport } from '../shared/wire.js';

const schema = {
  users: s.collection({ id: s.id(), name: s.string() }),
  posts: s.collection({
    id: s.id(),
    title: s.string(),
    authorId: s.ref('users'),
  }),
};

interface User {
  id: string;
  name: string;
}
interface PostWithAuthor {
  id: string;
  title: string;
  authorId: string;
  author: User;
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

/** Delegates to `inner` and records each operation it is asked about. */
function recording(inner: Authorizer): Authorizer & { ops: BridgeOp[] } {
  const ops: BridgeOp[] = [];
  return {
    ops,
    authorize(snd, op) {
      ops.push(op);
      return inner.authorize(snd, op);
    },
  };
}

async function withBridge(
  authorizer: Authorizer,
  fn: (remote: RemoteDatabase<typeof schema>) => Promise<void>,
): Promise<void> {
  const db = await open(':memory:', { schema });
  await db.users.insert({ id: 'u1', name: 'Ada' });
  await db.posts.insert({ id: 'p1', title: 'hello', authorId: 'u1' });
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

describe('relations over the bridge', () => {
  it('find / findOne include related documents and the authorizer sees them', async () => {
    const auth = recording(allowCollections(['users', 'posts']));
    await withBridge(auth, async (remote) => {
      const posts = await remote.posts.find({}, { include: ['author'] });
      expectTypeOf(posts).toEqualTypeOf<PostWithAuthor[]>();
      expect(posts).toEqual([
        { id: 'p1', title: 'hello', authorId: 'u1', author: { id: 'u1', name: 'Ada' } },
      ]);
      const one = await remote.posts.findOne({ id: 'p1' }, { include: ['author'] });
      expect(one?.author.name).toBe('Ada');
      expect(auth.ops[0]).toMatchObject({
        collection: 'posts',
        kind: 'find',
        include: [{ relation: 'author', collection: 'users' }],
        options: { include: ['author'] },
      });
      // A read without include carries no `include`.
      await remote.posts.find();
      expect(auth.ops.at(-1)).not.toHaveProperty('include');
    });
  });

  it('allowCollections refuses an include of a collection it does not allow', async () => {
    const auth = recording(allowCollections(['posts']));
    await withBridge(auth, async (remote) => {
      expect(await remote.posts.find()).toHaveLength(1);
      await expect(remote.posts.find({}, { include: ['author'] })).rejects.toThrow(
        NookForbiddenError,
      );
      const lq = remote.posts.live({}, { include: ['author'] });
      await expect(lq.ready()).rejects.toThrow(NookForbiddenError);
      lq.dispose();
    });
  });

  it('rejects an unknown relation before asking the authorizer', async () => {
    const auth = recording(allowCollections(['users', 'posts']));
    await withBridge(auth, async (remote) => {
      // @ts-expect-error not a relation of posts
      const err = await remote.posts.find({}, { include: ['nope'] }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NookInvalidArgError);
      expect(auth.ops).toHaveLength(0);
    });
  });

  it('live queries with include follow the included documents', async () => {
    await withBridge(allowCollections(['users', 'posts']), async (remote) => {
      const lq = remote.posts.live({}, { include: ['author'] });
      await lq.ready();
      expect(lq.value[0]?.author.name).toBe('Ada');
      await remote.users.update({ id: 'u1' }, { name: 'Ada L.' });
      await vi.waitFor(() => {
        expect(lq.value[0]?.author.name).toBe('Ada L.');
      });
      lq.dispose();
    });
  });

  it('reports integrity failures as NookReferenceError', async () => {
    await withBridge(allowCollections(['users', 'posts']), async (remote) => {
      await expect(remote.posts.insert({ title: 'x', authorId: 'ghost' })).rejects.toThrow(
        NookReferenceError,
      );
      await expect(remote.users.delete({ id: 'u1' })).rejects.toThrow(NookReferenceError);
    });
  });
});
