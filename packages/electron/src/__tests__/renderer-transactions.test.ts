// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  NookClosedError,
  NookConflictError,
  NookInvalidArgError,
  NookTransactionError,
  open,
  s,
  type SchemaDatabase,
} from 'nookdb';
import { Host, type ServerTransport, type SenderInfo } from '../main/host.js';
import { openHost } from '../main/index.js';
import { PortTransactions, resolveTransactionOptions } from '../main/transactions.js';
import { PermissiveAuthorizer, type Authorizer, type BridgeOp } from '../shared/authorizer.js';
import { NookForbiddenError } from '../shared/errors.js';
import { connectNook, type RemoteDatabase } from '../renderer/index.js';
import type { Envelope, Transport } from '../shared/wire.js';
import { eventually, waitForResponse } from './helpers/wait.js';

const schema = {
  notes: s.collection({ id: s.id(), title: s.string() }),
  secrets: s.collection({ id: s.id(), value: s.string() }).uniqueIndex('value'),
};
type Schema = typeof schema;

function sender(webContentsId: number): SenderInfo {
  return { frameUrl: 'app://x/i.html', origin: null, webContentsId };
}

interface PortPair {
  client: Transport;
  server: ServerTransport;
  /** Envelopes the client posted. */
  sent: Envelope[];
  /** Envelopes the host posted. */
  received: Envelope[];
  /** Posts a raw value to the host, as a misbehaving renderer could. */
  inject(env: unknown): void;
}

function makePortPair(): PortPair {
  let toClient: ((env: Envelope) => void) | null = null;
  let toServer: ((env: Envelope) => void) | null = null;
  const closeHandlers: (() => void)[] = [];
  const sent: Envelope[] = [];
  const received: Envelope[] = [];
  const close = (): void => {
    for (const h of closeHandlers.splice(0)) h();
  };
  const deliver = (h: ((env: Envelope) => void) | null, env: unknown): void => {
    const copy = structuredClone(env) as Envelope;
    queueMicrotask(() => h?.(copy));
  };
  return {
    sent,
    received,
    inject: (env) => deliver(toServer, env),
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
      postMessage: (env) => {
        received.push(env);
        deliver(toClient, env);
      },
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

interface Bridge {
  db: SchemaDatabase<Schema>;
  host: Host<Schema>;
  /** Connects one more renderer; `n` becomes its webContentsId. */
  connect: (n?: number) => Promise<{ remote: RemoteDatabase<Schema>; pair: PortPair }>;
  remote: RemoteDatabase<Schema>;
  pair: PortPair;
  /** Every op the authorizer saw, in order. */
  ops: BridgeOp[];
}

async function withBridge(
  fn: (b: Bridge) => Promise<void>,
  opts: {
    authorizer?: Authorizer;
    timeoutMs?: number;
    maxOpen?: number;
  } = {},
): Promise<void> {
  const db = await open(':memory:', { schema, changeLog: true, undo: true });
  const ops: BridgeOp[] = [];
  const inner = opts.authorizer ?? new PermissiveAuthorizer();
  const recording: Authorizer = {
    authorize: (who, op) => {
      ops.push(structuredClone(op));
      return inner.authorize(who, op);
    },
  };
  const host = new Host(
    db,
    schema,
    recording,
    { undoCollections: Object.keys(schema) },
    {
      transactions: {
        ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
        ...(opts.maxOpen === undefined ? {} : { maxOpen: opts.maxOpen }),
      },
    },
  );
  const remotes: RemoteDatabase<Schema>[] = [];
  const connect = async (n = remotes.length + 1) => {
    const pair = makePortPair();
    host.acceptClient(pair.server, sender(n));
    const remote = await connectNook({ schema, transport: pair.client });
    remotes.push(remote);
    return { remote, pair };
  };
  const first = await connect();
  try {
    await fn({ db, host, connect, remote: first.remote, pair: first.pair, ops });
  } finally {
    for (const r of remotes) r.disconnect();
    await host.close();
    db.close();
  }
}

describe('renderer mutation filters', () => {
  it.each([
    ['explicit undefined', undefined],
    ['undefined field', { id: undefined }],
    ['nested undefined', { $or: [{ title: undefined }] }],
    ['non-plain object', new Map([['id', 'other']])],
  ] as const)('rejects %s before posting a query, including in transactions', async (_, filter) => {
    await withBridge(async ({ db, remote, pair }) => {
      const note = { id: 'a', title: 'A' };
      await db.notes.insert(note);
      const invalid = filter as never;
      const patch = { title: 'changed' };
      await expect(remote.notes.delete(invalid)).rejects.toBeInstanceOf(NookInvalidArgError);
      await expect(remote.notes.update(invalid, patch)).rejects.toBeInstanceOf(NookInvalidArgError);
      await remote.transaction(async (tx) => {
        await expect(tx.notes.delete(invalid)).rejects.toBeInstanceOf(NookInvalidArgError);
        await expect(tx.notes.update(invalid, patch)).rejects.toBeInstanceOf(NookInvalidArgError);
      });
      expect(pair.sent.filter((e) => e.type === 'query')).toEqual([]);
      expect(await db.notes.find()).toEqual([note]);
    });
  });

  it('preserves intentional all-row writes', async () => {
    await withBridge(async ({ db, remote }) => {
      await db.notes.insert({ title: 'A' });
      expect(await remote.notes.update({}, { title: 'B' })).toBe(1);
      expect(await remote.notes.delete()).toBe(1);
      await remote.transaction(async (tx) => {
        await tx.notes.insert({ title: 'C' });
        expect(await tx.notes.delete({})).toBe(1);
      });
      expect(await db.notes.count()).toBe(0);
    });
  });
});

describe('renderer transactions', () => {
  it('commits every write of the callback together and returns its result', async () => {
    await withBridge(async ({ db, remote }) => {
      const result = await remote.transaction(async (tx) => {
        await tx.notes.insert({ id: 'a', title: 'A' });
        await tx.notes.insertMany([
          { id: 'b', title: 'B' },
          { id: 'c', title: 'C' },
        ]);
        await tx.notes.update({ id: 'a' }, { $set: { title: 'A2' } });
        expect(await tx.notes.upsert({ id: 'd', title: 'D' })).toBe('inserted');
        expect(await tx.notes.delete({ id: 'c' })).toBe(1);
        return 'done';
      });
      expect(result).toBe('done');
      const rows = await db.notes.find({}, { sort: { id: 'asc' } });
      expect(rows).toEqual([
        { id: 'a', title: 'A2' },
        { id: 'b', title: 'B' },
        { id: 'd', title: 'D' },
      ]);
    });
  });

  it('reads its own writes; nobody else sees them before the commit', async () => {
    await withBridge(async ({ db, remote }) => {
      await remote.transaction(async (tx) => {
        await tx.notes.insert({ id: 'a', title: 'local first' });
        expect(await tx.notes.find()).toEqual([{ id: 'a', title: 'local first' }]);
        expect(await tx.notes.findOne({ id: 'a' })).toEqual({ id: 'a', title: 'local first' });
        expect(await tx.notes.count()).toBe(1);
        expect(await tx.notes.aggregate({ count: true })).toEqual([{ count: 1 }]);
        // Outside the transaction: the renderer's own handle and the main process.
        expect(await remote.notes.count()).toBe(0);
        expect(await db.notes.count()).toBe(0);
      });
      expect(await remote.notes.count()).toBe(1);
    });
  });

  it('rolls back when the callback throws, and rethrows its error', async () => {
    await withBridge(async ({ db, remote, pair }) => {
      const boom = new Error('boom');
      await expect(
        remote.transaction(async (tx) => {
          await tx.notes.insert({ id: 'a', title: 'A' });
          throw boom;
        }),
      ).rejects.toBe(boom);
      expect(await db.notes.count()).toBe(0);
      expect(pair.sent.some((e) => e.type === 'tx' && e.action === 'rollback')).toBe(true);
      expect(pair.sent.some((e) => e.type === 'tx' && e.action === 'commit')).toBe(false);
    });
  });

  it('rejects calls on tx after the transaction ended', async () => {
    await withBridge(async ({ remote }) => {
      let leaked: Parameters<Parameters<typeof remote.transaction>[0]>[0] | undefined;
      await remote.transaction(async (tx) => {
        leaked = tx;
        await tx.notes.insert({ id: 'a', title: 'A' });
      });
      await expect(leaked?.notes.insert({ id: 'b', title: 'B' })).rejects.toBeInstanceOf(
        NookTransactionError,
      );
    });
  });

  it('authorizes every operation, with the transaction id, but not begin and commit', async () => {
    const authorizer: Authorizer = {
      authorize: (_who, op) => op.collection !== 'secrets',
    };
    await withBridge(
      async ({ db, remote, ops }) => {
        await remote.transaction(async (tx) => {
          await tx.notes.insert({ id: 'a', title: 'A' });
          // A refused call rejects; the transaction goes on.
          await expect(tx.secrets.insert({ id: 's', value: 'x' })).rejects.toBeInstanceOf(
            NookForbiddenError,
          );
          await tx.notes.insert({ id: 'b', title: 'B' });
        });
        expect((await db.notes.find()).map((n) => n.id).sort()).toEqual(['a', 'b']);
        expect(await db.secrets.count()).toBe(0);
        const txIds = new Set(ops.map((op) => op.txId));
        expect(txIds.size).toBe(1);
        expect([...txIds][0]).toMatch(/^t\d+$/);
        expect(ops.map((op) => [op.collection, op.kind])).toEqual([
          ['notes', 'insert'],
          ['secrets', 'insert'],
          ['notes', 'insert'],
        ]);
      },
      { authorizer },
    );
  });

  it('rolls back when a refused call is not caught', async () => {
    await withBridge(
      async ({ db, remote }) => {
        await expect(
          remote.transaction(async (tx) => {
            await tx.notes.insert({ id: 'a', title: 'A' });
            await tx.secrets.insert({ id: 's', value: 'x' });
          }),
        ).rejects.toBeInstanceOf(NookForbiddenError);
        expect(await db.notes.count()).toBe(0);
      },
      { authorizer: { authorize: (_who, op) => op.collection !== 'secrets' } },
    );
  });

  it('rolls back a transaction that outlives the timeout', async () => {
    await withBridge(
      async ({ db, remote }) => {
        await expect(
          remote.transaction(async (tx) => {
            await tx.notes.insert({ id: 'a', title: 'A' });
            // Keep using the transaction until the host has rolled it back.
            await eventually(async () => {
              await expect(tx.notes.count()).rejects.toThrow(/timed out after 50 ms/);
            });
          }),
        ).rejects.toThrow(/timed out after 50 ms/);
        expect(await db.notes.count()).toBe(0);
        // The connection is still usable.
        await remote.transaction(async (tx) => {
          await tx.notes.insert({ id: 'b', title: 'B' });
        });
        expect(await db.notes.count()).toBe(1);
      },
      { timeoutMs: 50 },
    );
  });

  it('a commit after the timeout rejects with NookTransactionError', async () => {
    await withBridge(
      async ({ db, remote }) => {
        const err = await remote
          .transaction(async (tx) => {
            await tx.notes.insert({ id: 'a', title: 'A' });
            await eventually(async () => {
              await expect(tx.notes.count()).rejects.toThrow(NookTransactionError);
            });
            // Swallow the failure: the commit itself must report it.
          })
          .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(NookTransactionError);
        expect(await db.notes.count()).toBe(0);
      },
      { timeoutMs: 50 },
    );
  });

  it('limits the open transactions of one connection', async () => {
    await withBridge(
      async ({ remote, connect }) => {
        let release: () => void = () => {};
        const held = new Promise<void>((r) => {
          release = r;
        });
        const started: Promise<unknown>[] = [];
        let opened = 0;
        for (let i = 0; i < 2; i++) {
          started.push(
            remote.transaction(async (tx) => {
              await tx.notes.count();
              opened += 1;
              await held;
            }),
          );
        }
        await eventually(() => expect(opened).toBe(2));
        await expect(remote.transaction(() => Promise.resolve())).rejects.toThrow(
          /too many open transactions/,
        );
        // Another window has its own allowance.
        const other = await connect();
        await expect(other.remote.transaction(() => Promise.resolve('ok'))).resolves.toBe('ok');
        release();
        await Promise.all(started);
        await expect(remote.transaction(() => Promise.resolve('again'))).resolves.toBe('again');
      },
      { maxOpen: 2 },
    );
  });

  it('runs concurrent transactions from two windows without blocking writers', async () => {
    await withBridge(async ({ db, remote, connect }) => {
      const other = (await connect()).remote;
      let releaseFirst: () => void = () => {};
      const firstMayCommit = new Promise<void>((r) => {
        releaseFirst = r;
      });
      let firstWrote = false;
      const first = remote.transaction(async (tx) => {
        await tx.notes.insert({ id: 'w1', title: 'from window 1' });
        firstWrote = true;
        await firstMayCommit;
        // Sees the other window's commit and its own write.
        return (await tx.notes.find({}, { sort: { id: 'asc' } })).map((n) => n.id);
      });
      await eventually(() => expect(firstWrote).toBe(true));
      // Neither another window's transaction nor a main-process write waits for it.
      await other.transaction(async (tx) => {
        await tx.notes.insert({ id: 'w2', title: 'from window 2' });
        expect(await tx.notes.findOne({ id: 'w1' })).toBeNull();
      });
      await db.notes.insert({ id: 'main', title: 'from main' });
      releaseFirst();
      expect(await first).toEqual(['main', 'w1', 'w2']);
      expect(await db.notes.count()).toBe(3);
    });
  });

  it('fails the commit when another writer took a unique value meanwhile', async () => {
    await withBridge(async ({ db, remote }) => {
      await expect(
        remote.transaction(async (tx) => {
          await tx.secrets.insert({ id: 's1', value: 'same' });
          await db.secrets.insert({ id: 's2', value: 'same' });
        }),
      ).rejects.toBeInstanceOf(NookConflictError);
      expect((await db.secrets.find()).map((x) => x.id)).toEqual(['s2']);
    });
  });

  it('is one undo step; undoable: false stays out of the history', async () => {
    await withBridge(async ({ db, remote }) => {
      await remote.transaction(async (tx) => {
        await tx.notes.insert({ id: 'a', title: 'A' });
        await tx.notes.insert({ id: 'b', title: 'B' });
      });
      expect(await remote.undo()).toBe(true);
      expect(await db.notes.count()).toBe(0);
      expect(db.canUndo).toBe(false);

      await remote.transaction(
        async (tx) => {
          await tx.notes.insert({ id: 'c', title: 'C' });
        },
        { undoable: false },
      );
      expect(await db.notes.count()).toBe(1);
      expect(db.canUndo).toBe(false);
    });
  });

  it('is recorded in the change log as one commit', async () => {
    await withBridge(async ({ db, remote }) => {
      await remote.transaction(async (tx) => {
        await tx.notes.insert({ id: 'a', title: 'A' });
        await tx.notes.insert({ id: 'b', title: 'B' });
      });
      const { entries } = await db.changeLog.read();
      expect(entries.map((e) => e.id)).toEqual(['a', 'b']);
      expect(new Set(entries.map((e) => e.tx)).size).toBe(1);
    });
  });

  it('rolls back what a renderer left open when its connection closes', async () => {
    await withBridge(async ({ db, remote }) => {
      let wrote = false;
      const pending = remote.transaction(async (tx) => {
        await tx.notes.insert({ id: 'a', title: 'A' });
        wrote = true;
        // The window goes away while the callback is still running.
        await tx.notes.insert({ id: 'b', title: 'B' }).catch(() => {});
        await new Promise(() => {});
      });
      void pending.catch(() => {});
      await eventually(() => expect(wrote).toBe(true));
      remote.disconnect();
      expect(await db.notes.count()).toBe(0);
    });
  });

  it('answers malformed transaction requests with invalid_arg and unknown ids with transaction', async () => {
    await withBridge(async ({ pair }) => {
      pair.inject({ type: 'tx', id: 'bad-action', action: 'explode' });
      pair.inject({ type: 'tx', id: 'no-tx-id', action: 'commit' });
      pair.inject({ type: 'tx', id: 'bad-undoable', action: 'begin', undoable: 'yes' });
      pair.inject({
        type: 'query',
        id: 'bad-tx-id',
        collection: 'notes',
        op: 'count',
        argsJson: '{}',
        txId: 7,
      });
      pair.inject({ type: 'tx', id: 'unknown', action: 'commit', txId: 'nope' });
      pair.inject({
        type: 'query',
        id: 'unknown-query',
        collection: 'notes',
        op: 'count',
        argsJson: '{}',
        txId: 'nope',
      });
      pair.inject({ type: 'tx', id: 'unknown-rollback', action: 'rollback', txId: 'nope' });
      const log = { sent: pair.received };
      for (const id of ['bad-action', 'no-tx-id', 'bad-undoable', 'bad-tx-id']) {
        const r = await waitForResponse(log, id);
        expect(r.ok ? 'ok' : r.error.kind).toBe('invalid_arg');
      }
      for (const id of ['unknown', 'unknown-query']) {
        const r = await waitForResponse(log, id);
        expect(r.ok ? 'ok' : r.error.kind).toBe('transaction');
      }
      // Rolling back something that is not open is harmless.
      expect((await waitForResponse(log, 'unknown-rollback')).ok).toBe(true);
    });
  });

  it('keeps a transaction to the connection that opened it', async () => {
    await withBridge(async ({ remote, pair, connect }) => {
      const other = await connect();
      await remote.transaction(async (tx) => {
        await tx.notes.insert({ id: 'a', title: 'A' });
        const begun = pair.received.find(
          (e) => e.type === 'response' && e.ok && typeof e.value === 'object' && e.value !== null,
        );
        const txId = (begun as { value: { txId: string } }).value.txId;
        other.pair.inject({
          type: 'query',
          id: 'borrowed',
          collection: 'notes',
          op: 'insert',
          argsJson: '{"id":"z","title":"Z"}',
          txId,
        });
        const r = await waitForResponse({ sent: other.pair.received }, 'borrowed');
        expect(r.ok ? 'ok' : r.error.kind).toBe('transaction');
      });
    });
  });
});

describe('PortTransactions', () => {
  it('rolls back every open transaction on dispose and refuses new work', async () => {
    const db = await open(':memory:', { schema });
    try {
      const txs = new PortTransactions(db as never, resolveTransactionOptions(undefined));
      const a = await txs.begin(true);
      const b = await txs.begin(true);
      const notes = txs.collection(a, 'notes') as { insert(doc: unknown): Promise<void> };
      await notes.insert({ id: 'x', title: 'X' });
      expect(txs.size).toBe(2);
      txs.dispose();
      expect(txs.size).toBe(0);
      await expect(txs.commit(a)).rejects.toThrow(/connection closed/);
      await expect(txs.commit(b)).rejects.toBeInstanceOf(NookTransactionError);
      await expect(txs.begin(true)).rejects.toBeInstanceOf(NookClosedError);
      expect(await db.notes.count()).toBe(0);
    } finally {
      db.close();
    }
  });

  it('checks its limits', () => {
    expect(resolveTransactionOptions(undefined)).toEqual({ timeoutMs: 30_000, maxOpen: 16 });
    expect(resolveTransactionOptions({ timeoutMs: 0, maxOpen: 1 })).toEqual({
      timeoutMs: 0,
      maxOpen: 1,
    });
    expect(() => resolveTransactionOptions({ timeoutMs: -1 })).toThrow(NookInvalidArgError);
    expect(() => resolveTransactionOptions({ maxOpen: 0 })).toThrow(NookInvalidArgError);
    expect(() => resolveTransactionOptions({ maxOpen: 1.5 })).toThrow(NookInvalidArgError);
  });

  it('openHost refuses bad transaction limits before opening the file', async () => {
    await expect(
      openHost(':memory:', {
        schema,
        authorizer: new PermissiveAuthorizer(),
        transactions: { maxOpen: 0 },
      }),
    ).rejects.toBeInstanceOf(NookInvalidArgError);
  });
});
