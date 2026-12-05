// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  NookChangeLogTrimmedError,
  NookClosedError,
  NookInvalidArgError,
  NookUndoConflictError,
  open,
  s,
  type SchemaDatabase,
} from 'nookdb';
import { Host, type ServerTransport, type SenderInfo } from '../main/host.js';
import {
  allowCollections,
  PermissiveAuthorizer,
  type Authorizer,
  type BridgeOp,
} from '../shared/authorizer.js';
import { NookForbiddenError } from '../shared/errors.js';
import { connectNook, type RemoteDatabase } from '../renderer/index.js';
import type { Envelope, Transport } from '../shared/wire.js';
import { parseRequest } from '../main/validate.js';
import { eventually } from './helpers/wait.js';

const sender: SenderInfo = { frameUrl: 'app://x/i.html', origin: null, webContentsId: 1 };

const schema = {
  notes: s.collection({ id: s.id(), title: s.string() }),
  secrets: s.collection({ id: s.id(), value: s.string() }),
};
type Schema = typeof schema;

function makePortPair(): { client: Transport; server: ServerTransport; sent: Envelope[] } {
  let toClient: ((env: Envelope) => void) | null = null;
  let toServer: ((env: Envelope) => void) | null = null;
  const closeHandlers: (() => void)[] = [];
  const sent: Envelope[] = [];
  const close = (): void => {
    for (const h of closeHandlers.splice(0)) h();
  };
  const deliver = (h: ((env: Envelope) => void) | null, env: Envelope): void => {
    const copy = structuredClone(env);
    queueMicrotask(() => h?.(copy));
  };
  return {
    sent,
    client: {
      postMessage: (env) => {
        sent.push(env);
        deliver(toServer, env);
      },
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

function idOf(r: IteratorResult<{ id: string | null }>): string | null | undefined {
  return r.done === true ? undefined : r.value.id;
}

interface Bridge {
  db: SchemaDatabase<Schema>;
  remote: RemoteDatabase<Schema>;
  host: Host<Schema>;
  sent: Envelope[];
  ops: BridgeOp[];
}

async function withBridge(
  fn: (b: Bridge) => Promise<void>,
  opts: { authorizer?: Authorizer; undoCollections?: string[] } = {},
): Promise<void> {
  const db = await open(':memory:', {
    schema,
    changeLog: true,
    undo:
      opts.undoCollections === undefined
        ? true
        : { collections: opts.undoCollections as ('notes' | 'secrets')[] },
  });
  const ops: BridgeOp[] = [];
  const inner = opts.authorizer ?? new PermissiveAuthorizer();
  const recording: Authorizer = {
    authorize: (who, op) => {
      ops.push(structuredClone(op));
      return inner.authorize(who, op);
    },
  };
  const host = new Host(db, schema, recording, {
    undoCollections: opts.undoCollections ?? Object.keys(schema),
  });
  const { client, server, sent } = makePortPair();
  host.acceptClient(server, sender);
  const remote = await connectNook({ schema, transport: client });
  try {
    await fn({ db, remote, host, sent, ops });
  } finally {
    remote.disconnect();
    await host.close();
    db.close();
  }
}

describe('change log over the bridge', () => {
  it('reads pages and streams entries written in the main process', async () => {
    await withBridge(async ({ db, remote }) => {
      await db.notes.insert({ id: 'a', title: 'A' });
      const page = await remote.changeLog.read();
      expect(page.entries.map((e) => [e.seq, e.op, e.id])).toEqual([[1, 'insert', 'a']]);
      expect(await remote.changeLog.seq()).toBe(1);

      const stream = remote.changes();
      expect(idOf(await stream.next())).toBe('a');
      const next = stream.next();
      await remote.notes.insert({ id: 'b', title: 'B' });
      expect(idOf(await next)).toBe('b');
      stream.close();
    });
  });

  it('has no gap and no duplicate under concurrent writes', async () => {
    await withBridge(async ({ db, remote }) => {
      await db.notes.insertMany(
        Array.from({ length: 30 }, (_, i) => ({ id: `p${String(i)}`, title: 'x' })),
      );
      const stream = remote.changes({ pageSize: 4 });
      const got: number[] = [];
      const reading = (async () => {
        for await (const e of stream) {
          got.push(e.seq);
          if (got.length === 90) break;
        }
      })();
      await Promise.all(
        Array.from({ length: 60 }, (_, i) => db.notes.insert({ id: `w${String(i)}`, title: 'x' })),
      );
      await reading;
      expect(got).toEqual(Array.from({ length: 90 }, (_, i) => i + 1));
    });
  });

  it('raises NookChangeLogTrimmedError for a trimmed cursor', async () => {
    const db = await open(':memory:', { schema, changeLog: { maxEntries: 1 } });
    const host = new Host(db, schema, new PermissiveAuthorizer());
    const { client, server } = makePortPair();
    host.acceptClient(server, sender);
    const remote = await connectNook({ schema, transport: client });
    try {
      await db.notes.insert({ id: 'a', title: 'A' });
      await db.notes.insert({ id: 'b', title: 'B' });
      await expect(remote.changes({ since: 0 }).next()).rejects.toBeInstanceOf(
        NookChangeLogTrimmedError,
      );
    } finally {
      remote.disconnect();
      await host.close();
      db.close();
    }
  });

  it('asks the authorizer with the collections read', async () => {
    await withBridge(
      async ({ remote, ops }) => {
        await remote.changeLog.read({ collections: ['notes'] });
        await expect(remote.changeLog.read()).rejects.toBeInstanceOf(NookForbiddenError);
        expect(ops.map((o) => [o.kind, o.collection, o.collections])).toEqual([
          ['changes', '*', ['notes']],
          ['changes', '*', ['notes', 'secrets']],
        ]);
      },
      { authorizer: allowCollections(['notes']) },
    );
  });

  it('rejects unknown collections and bad arguments', async () => {
    await withBridge(async ({ remote }) => {
      await expect(
        remote.changeLog.read({ collections: ['nope' as 'notes'] }),
      ).rejects.toBeInstanceOf(NookInvalidArgError);
    });
    expect(parseRequest({ type: 'history', id: 'x', action: 'drop' }).kind).toBe('invalid');
    expect(
      parseRequest({ type: 'history', id: 'x', action: 'read', argsJson: '{"since":-1,"limit":1}' })
        .kind,
    ).toBe('invalid');
    expect(
      parseRequest({
        type: 'history',
        id: 'x',
        action: 'read',
        argsJson: '{"since":0,"limit":100000}',
      }).kind,
    ).toBe('invalid');
  });

  it('ends a pending stream with NookClosedError when the host closes', async () => {
    await withBridge(async ({ remote, host }) => {
      const stream = remote.changes();
      const pending = stream.next();
      await eventually(() => {
        // The stream reached its idle wait once it registered its watch.
        expect(remote.canUndo).toBe(false);
      });
      await host.close();
      await expect(pending).rejects.toBeInstanceOf(NookClosedError);
    });
  });
});

describe('undo over the bridge', () => {
  it('undoes and redoes, keeping canUndo / canRedo in sync', async () => {
    await withBridge(async ({ remote }) => {
      const states: { canUndo: boolean; canRedo: boolean }[] = [];
      const off = remote.onUndoChange((st) => states.push(st));
      await remote.notes.insert({ id: 'a', title: 'A' });
      await eventually(() => expect(remote.canUndo).toBe(true));
      expect(await remote.undo()).toBe(true);
      expect(remote.canRedo).toBe(true);
      expect(await remote.notes.count()).toBe(0);
      expect(await remote.redo()).toBe(true);
      expect(await remote.notes.count()).toBe(1);
      await eventually(() => expect(states.at(-1)).toEqual({ canUndo: true, canRedo: false }));
      off();
    });
  });

  it('raises NookUndoConflictError with the document', async () => {
    await withBridge(async ({ db, remote }) => {
      await db.notes.insert({ id: 'a', title: 'A' });
      await db.transaction(
        async (tx) => {
          await tx.notes.update({ id: 'a' }, { title: 'Sync' });
        },
        { undoable: false },
      );
      const err = await remote.undo().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NookUndoConflictError);
      expect((err as NookUndoConflictError).collection).toBe('notes');
      expect((err as NookUndoConflictError).id).toBe('a');
      await remote.clearUndo();
      expect(remote.canUndo).toBe(false);
    });
  });

  it('authorizes undo with the undoable collections and pings with watchHistory', async () => {
    await withBridge(
      async ({ remote, ops }) => {
        const off = remote.onUndoChange(() => {});
        await eventually(() => expect(ops.some((o) => o.kind === 'watchHistory')).toBe(true));
        expect(await remote.undo()).toBe(false);
        off();
        expect(ops.find((o) => o.kind === 'undo')).toEqual({
          collection: '*',
          kind: 'undo',
          collections: ['notes'],
        });
        expect(ops.find((o) => o.kind === 'watchHistory')).toEqual({
          collection: '*',
          kind: 'watchHistory',
        });
      },
      { undoCollections: ['notes'] },
    );
  });

  it('refuses undo when the authorizer does not cover every undoable collection', async () => {
    await withBridge(
      async ({ remote }) => {
        await expect(remote.undo()).rejects.toBeInstanceOf(NookForbiddenError);
      },
      { authorizer: allowCollections(['notes']) },
    );
  });

  it('sends history-unwatch when the last listener leaves', async () => {
    await withBridge(async ({ remote, sent }) => {
      const off = remote.onUndoChange(() => {});
      await eventually(() => expect(sent.some((e) => e.type === 'history-watch')).toBe(true));
      off();
      await eventually(() => expect(sent.some((e) => e.type === 'history-unwatch')).toBe(true));
    });
  });
});

describe('allowCollections and history operations', () => {
  const who = sender;
  const auth = allowCollections(['notes']);
  it('allows a history operation only when every collection is allowed', () => {
    expect(auth.authorize(who, { collection: '*', kind: 'changes', collections: ['notes'] })).toBe(
      true,
    );
    expect(
      auth.authorize(who, { collection: '*', kind: 'undo', collections: ['notes', 'secrets'] }),
    ).toBe(false);
    expect(auth.authorize(who, { collection: '*', kind: 'watchHistory' })).toBe(true);
  });
});
