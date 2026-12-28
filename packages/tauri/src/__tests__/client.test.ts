import api from '@tauri-apps/api/package.json' with { type: 'json' };
import manifest from '../../package.json' with { type: 'json' };
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Channel } from '@tauri-apps/api/core';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import {
  LiveQuery,
  NookClosedError,
  NookConflictError,
  NookEncryptionError,
  NookError,
  NookInvalidArgError,
  NookMigrationError,
  NookSchemaError,
  s,
} from 'nookdb/schema';
import { connectNook, NookForbiddenError } from '../index.js';
import { toNookError } from '../errors.js';

const schema = {
  todos: s.collection({ id: s.id(), title: s.string(), done: s.boolean() }),
};

type Handler = (args: Record<string, unknown>) => unknown;

/** A scripted plugin: each command answers from `handlers`, calls are recorded. */
function plugin(overrides: Record<string, Handler> = {}) {
  const calls: { cmd: string; args: Record<string, unknown> }[] = [];
  const handlers: Record<string, Handler> = {
    open: () => ({
      connection: 7,
      changeLog: false,
      undoState: { canUndo: false, canRedo: false },
    }),
    migrate_plan: () => [],
    verify_references: () => null,
    close: () => null,
    ...overrides,
  };
  mockIPC((cmd, args) => {
    const name = cmd.replace(/^plugin:nookdb\|/, '');
    calls.push({ cmd: name, args: (args ?? {}) as Record<string, unknown> });
    const handler = handlers[name];
    if (handler === undefined) throw new Error(`unexpected command ${cmd}`);
    return handler((args ?? {}) as Record<string, unknown>);
  });
  return { calls, names: () => calls.map((c) => c.cmd) };
}

/** Delivers `message` on a channel the client passed to the plugin. */
function emit(channel: unknown, index: number, message: string): void {
  const internals = (
    globalThis as unknown as {
      __TAURI_INTERNALS__: { runCallback: (id: number, data: unknown) => void };
    }
  ).__TAURI_INTERNALS__;
  internals.runCallback((channel as Channel<string>).id, { index, message });
}

beforeEach(() => {
  (globalThis as { window?: unknown }).window = globalThis;
});

afterEach(() => {
  clearMocks();
  delete (globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
});

it('declares the tested Tauri API as a peer and pins the alpha', ({ task }) => {
  const alpha = task.file.projectName === 'tauri-3-alpha';
  if (!alpha) return expect(api.version).toMatch(/^2\./);
  expect(api.version).toBe('3.0.0-alpha.4');
  expect(manifest.peerDependencies['@tauri-apps/api']).toBe(`^2.0.0 || ${api.version}`);
});

describe('connectNook', () => {
  it('opens with the schema descriptor and runs collection operations over the plugin', async () => {
    const p = plugin({
      insert: () => null,
      find: () => JSON.stringify([{ id: 't1', title: 'milk', done: false }]),
      count: () => 1,
    });
    const db = await connectNook({ schema });
    const open = p.calls[0]!;
    expect(open.cmd).toBe('open');
    expect(open.args['options']).toEqual({});
    expect(Object.keys(JSON.parse(open.args['descriptor'] as string) as object)).toEqual(['todos']);
    expect(p.names()).toEqual(['open', 'verify_references']);

    await db.todos.insert({ id: 't1', title: 'milk', done: false });
    const insert = p.calls.find((c) => c.cmd === 'insert')!;
    expect(insert.args['collection']).toBe('todos');
    expect(JSON.parse(insert.args['docJson'] as string)).toMatchObject({ id: 't1', title: 'milk' });

    expect(await db.todos.find({ done: false })).toEqual([
      { id: 't1', title: 'milk', done: false },
    ]);
    const find = p.calls.find((c) => c.cmd === 'find')!;
    expect(JSON.parse(find.args['filterJson'] as string)).toEqual({ done: false });
    expect(await db.todos.count()).toBe(1);
  });

  it('rejects undefined mutation predicates before sending a broader filter to the plugin', async () => {
    const p = plugin({ begin_tx: () => 11, commit_tx: () => null });
    const db = await connectNook({ schema });
    const filter = { id: undefined } as never;
    await expect(db.todos.delete(filter)).rejects.toBeInstanceOf(NookInvalidArgError);
    await expect(db.todos.update(filter, { done: true })).rejects.toBeInstanceOf(
      NookInvalidArgError,
    );
    await db.transaction(async (tx) => {
      await expect(tx.todos.delete(filter)).rejects.toBeInstanceOf(NookInvalidArgError);
      await expect(tx.todos.update(filter, { done: true })).rejects.toBeInstanceOf(
        NookInvalidArgError,
      );
    });
    expect(p.names().slice(2)).toEqual(['begin_tx', 'commit_tx']);
  });

  it('refuses to run outside a Tauri webview', async () => {
    await expect(connectNook({ schema })).rejects.toThrow(/Tauri webview/);
  });

  it('validates options before touching the plugin', async () => {
    const p = plugin();
    await expect(
      connectNook({ schema, undo: { collections: ['nope' as 'todos'] } }),
    ).rejects.toThrow(/unknown collection 'nope'/);
    await expect(connectNook({ schema, changeLog: { maxEntries: 0 } })).rejects.toThrow(
      /positive integer/,
    );
    expect(p.calls).toEqual([]);
  });

  it('sends change log and undo options', async () => {
    const p = plugin({ watch_commits: () => ({ canUndo: false, canRedo: false }) });
    await connectNook({
      schema,
      changeLog: { maxEntries: 50 },
      undo: { collections: ['todos'], limit: 10 },
    });
    expect(p.calls[0]!.args['options']).toEqual({
      changeLog: { maxEntries: 50, maxAge: undefined },
      undo: { collections: ['todos'], limit: 10 },
    });
  });

  it('runs pending migrations in transactions that record their version', async () => {
    const p = plugin({
      migrate_plan: () => [1],
      begin_tx: () => 3,
      tx_insert: () => null,
      tx_record_migration: () => null,
      commit_tx: () => null,
    });
    await connectNook({
      schema,
      migrations: [
        {
          version: 1,
          up: async (tx) => {
            await tx.todos.insert({ id: 'seed', title: 'seed', done: false });
          },
        },
      ],
    });
    expect(p.names()).toEqual([
      'open',
      'migrate_plan',
      'begin_tx',
      'tx_insert',
      'tx_record_migration',
      'commit_tx',
      'verify_references',
    ]);
    expect(p.calls.find((c) => c.cmd === 'begin_tx')!.args['connection']).toBe(7);
  });

  it('closes the connection again when a migration fails', async () => {
    const p = plugin({
      migrate_plan: () => [1],
      begin_tx: () => 3,
      rollback_tx: () => null,
    });
    await expect(
      connectNook({
        schema,
        migrations: [
          {
            version: 1,
            up: () => {
              throw new Error('boom');
            },
          },
        ],
      }),
    ).rejects.toBeInstanceOf(NookMigrationError);
    expect(p.names()).toContain('rollback_tx');
    expect(p.names().at(-1)).toBe('close');
  });
});

describe('errors', () => {
  it('maps plugin rejections to the nookdb error classes', async () => {
    plugin({
      insert: () => {
        throw '[conflict] duplicate id t1';
      },
      count: () => {
        throw "[forbidden] collection 'todos' is not allowed for this window";
      },
      find: () => {
        throw 'nookdb.find not allowed. Permissions associated with this command: nookdb:allow-find';
      },
    });
    const db = await connectNook({ schema });
    const conflict = await db.todos
      .insert({ id: 't1', title: 'a', done: false })
      .catch((e: unknown) => e);
    expect(conflict).toBeInstanceOf(NookConflictError);
    expect((conflict as Error).message).toContain('duplicate id t1');
    const forbidden = await db.todos.count().catch((e: unknown) => e);
    expect(forbidden).toBeInstanceOf(NookForbiddenError);
    expect((forbidden as Error).message).toBe("collection 'todos' is not allowed for this window");
    const acl = await db.todos.find().catch((e: unknown) => e);
    expect(acl).toBeInstanceOf(NookForbiddenError);
    expect((acl as Error).message).toContain('nookdb:default');
  });

  it('maps a schema mismatch on open', async () => {
    plugin({
      open: () => {
        throw '[schema] the database is open with another schema';
      },
    });
    await expect(connectNook({ schema })).rejects.toBeInstanceOf(NookSchemaError);
  });

  it('explains a missing plugin', () => {
    const err = toNookError('plugin nookdb not found');
    expect(err).toBeInstanceOf(NookError);
    expect(err.message).toContain('tauri_plugin_nookdb::init()');
    expect(toNookError(new Error('something else')).message).toBe('something else');
  });
});

describe('live queries', () => {
  it('are LiveQuery objects fed by a channel', async () => {
    let channel: unknown;
    const p = plugin({
      live: (args) => {
        channel = args['onEmit'];
        return {
          subscriptionId: 's1',
          initialJson: JSON.stringify({ ok: true, value: [] }),
        };
      },
      live_cancel: () => null,
    });
    const db = await connectNook({ schema });
    const live = db.todos.live({ done: false });
    expect(live).toBeInstanceOf(LiveQuery);
    const seen: unknown[] = [];
    const unsubscribe = live.subscribe((rows) => seen.push(rows));
    await vi.waitFor(() => expect(seen).toEqual([[]]));
    const args = p.calls.find((c) => c.cmd === 'live')!.args;
    expect(args['connection']).toBe(7);
    expect(args['collection']).toBe('todos');
    expect(channel).toBeInstanceOf(Channel);

    emit(channel, 0, JSON.stringify({ ok: true, value: [{ id: 't1', title: 'a', done: false }] }));
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen[1]).toEqual([{ id: 't1', title: 'a', done: false }]);

    unsubscribe();
    live.dispose();
    await vi.waitFor(() => expect(p.names()).toContain('live_cancel'));
    expect(p.calls.find((c) => c.cmd === 'live_cancel')!.args).toEqual({ subscriptionId: 's1' });
  });

  it('ends pending reads when the connection closes', async () => {
    const p = plugin({
      live: () => ({ subscriptionId: 's1', initialJson: '{"ok":true,"value":[]}' }),
    });
    const db = await connectNook({ schema });
    const iter = db.todos.live()[Symbol.asyncIterator]();
    await iter.next();
    const pending = iter.next();
    db.close();
    await expect(pending).resolves.toMatchObject({ done: true });
    expect(p.names()).not.toContain('live_cancel');
  });

  it('count queries pass their kind', async () => {
    const p = plugin({
      live: () => ({ subscriptionId: 's2', initialJson: JSON.stringify({ ok: true, value: 3 }) }),
      live_cancel: () => null,
    });
    const db = await connectNook({ schema });
    const live = db.todos.liveCount();
    const seen: unknown[] = [];
    live.subscribe((n) => seen.push(n));
    await vi.waitFor(() => expect(seen).toEqual([3]));
    expect(p.calls.find((c) => c.cmd === 'live')!.args['kind']).toBe('count');
    live.dispose();
  });
});

describe('transactions', () => {
  it('run over begin/op/commit with the transaction id', async () => {
    const p = plugin({
      begin_tx: () => 11,
      tx_insert: () => null,
      tx_count: () => 1,
      commit_tx: () => null,
    });
    const db = await connectNook({ schema });
    const n = await db.transaction(async (tx) => {
      await tx.todos.insert({ id: 't1', title: 'a', done: false });
      return tx.todos.count();
    });
    expect(n).toBe(1);
    expect(p.names().slice(2)).toEqual(['begin_tx', 'tx_insert', 'tx_count', 'commit_tx']);
    expect(p.calls.find((c) => c.cmd === 'begin_tx')!.args['connection']).toBe(7);
    expect(p.calls.find((c) => c.cmd === 'tx_insert')!.args['tx']).toBe(11);
    expect(p.calls.find((c) => c.cmd === 'commit_tx')!.args).toEqual({ tx: 11 });
  });

  it('roll back when the body throws', async () => {
    const p = plugin({ begin_tx: () => 12, rollback_tx: () => null });
    const db = await connectNook({ schema });
    await expect(
      db.transaction(() => {
        throw new Error('nope');
      }),
    ).rejects.toThrow('nope');
    expect(p.names().slice(2)).toEqual(['begin_tx', 'rollback_tx']);
  });
});

describe('encryption', () => {
  it('is not supported: rekey(key) is refused without calling the plugin', async () => {
    const p = plugin({});
    const db = await connectNook({ schema });
    await expect(db.rekey(new Uint8Array(32))).rejects.toBeInstanceOf(NookEncryptionError);
    await expect(db.rekey(null)).resolves.toBeUndefined();
    expect(p.names().slice(2)).toEqual([]);
  });
});

describe('attachments', () => {
  it('are refused with a clear error, without calling the plugin', async () => {
    const files = {
      files: s.collection({ id: s.id(), file: s.attachment().optional() }),
    };
    const p = plugin({ begin_tx: () => 13, rollback_tx: () => null });
    const db = await connectNook({ schema: files });
    const unsupported = /attachments are not supported with @nookdb\/tauri yet/;
    await expect(db.files.putAttachment('f', 'file', new Uint8Array([1]))).rejects.toThrow(
      unsupported,
    );
    await expect(db.files.getAttachment('f', 'file')).rejects.toBeInstanceOf(NookError);
    await expect(db.files.openAttachmentStream('f', 'file')).rejects.toThrow(unsupported);
    await expect(db.files.removeAttachment('f', 'file')).rejects.toThrow(unsupported);
    await expect(
      db.transaction((tx) => tx.files.putAttachment('f', 'file', new Uint8Array([1]))),
    ).rejects.toThrow(unsupported);
    expect(p.names().slice(2)).toEqual(['begin_tx', 'rollback_tx']);
  });
});

describe('undo and the change log', () => {
  it('keeps canUndo current from commit pings and undo results', async () => {
    let commits: unknown;
    const p = plugin({
      open: () => ({
        connection: 7,
        changeLog: true,
        undoState: { canUndo: false, canRedo: false },
      }),
      watch_commits: (args) => {
        commits = args['onCommit'];
        return { canUndo: false, canRedo: false };
      },
      undo: () => JSON.stringify({ status: 'applied', state: { canUndo: false, canRedo: true } }),
      clear_undo: () => ({ canUndo: false, canRedo: false }),
      change_log_read: () => JSON.stringify({ entries: [], nextSeq: 0 }),
      unwatch_commits: () => null,
    });
    const db = await connectNook({ schema, changeLog: true, undo: true });
    await vi.waitFor(() => expect(p.names()).toContain('watch_commits'));
    expect(db.canUndo).toBe(false);

    emit(commits, 0, JSON.stringify({ canUndo: true, canRedo: false }));
    expect(db.canUndo).toBe(true);

    expect(await db.undo()).toBe(true);
    expect(db.canUndo).toBe(false);
    expect(db.canRedo).toBe(true);

    await db.clearUndo();
    expect(db.canRedo).toBe(false);

    await db.changeLog.read({ since: 0, limit: 5 });
    expect(p.calls.find((c) => c.cmd === 'change_log_read')!.args).toMatchObject({
      since: 0,
      limit: 5,
    });
  });
});

describe('close', () => {
  it('closes the connection and rejects later calls', async () => {
    const p = plugin({ count: () => 0 });
    const db = await connectNook({ schema });
    db.close();
    await vi.waitFor(() => expect(p.names()).toContain('close'));
    expect(p.calls.find((c) => c.cmd === 'close')!.args).toEqual({ connection: 7 });
    await expect(db.todos.count()).rejects.toBeInstanceOf(NookClosedError);
    expect(p.names().filter((n) => n === 'count')).toEqual([]);
  });
});
