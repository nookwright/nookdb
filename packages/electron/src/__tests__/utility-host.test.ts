// @vitest-environment node
/**
 * The utility-process host, with the Electron pieces replaced by in-process
 * fakes: a fake `UtilityProcess` runs the real worker (`runUtilityWorker`)
 * in this process, and fake `MessagePortMain` pairs carry the renderer
 * traffic. The real process boundary is covered by the Playwright tests.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  NookClosedError,
  NookEncryptionError,
  NookInvalidArgError,
  NookMigrationError,
  NookStorageError,
  s,
} from 'nookdb';
import type { ElectronMessagePortMain } from '../main/index.js';
import type { AttachableWebContents } from '../main/attach.js';
import {
  allowCollections,
  type Authorizer,
  type BridgeOp,
  type SenderInfo,
} from '../shared/authorizer.js';
import { NookForbiddenError } from '../shared/errors.js';
import type { Envelope, Transport } from '../shared/wire.js';
import { connectNook } from '../renderer/index.js';
import {
  createUtilityHost,
  type OpenUtilityHostOptions,
  type UtilityDeps,
  type UtilityExitEvent,
  type UtilityProcessLike,
} from '../utility/index.js';
import type { ParentPortLike, PortMainLike } from '../utility/protocol.js';
import { runUtilityWorker } from '../utility/worker.js';
import { eventually } from './helpers/wait.js';

const schema = {
  todos: s.collection({ id: s.id(), title: s.string(), done: s.boolean().default(false) }),
  secrets: s.collection({ id: s.id(), value: s.string() }),
};

const sender: SenderInfo = { frameUrl: 'app://x/index.html', origin: null, webContentsId: 7 };

// ── Fake MessagePortMain ─────────────────────────────────────────────────────

class FakePort implements ElectronMessagePortMain, PortMainLike {
  peer: FakePort | undefined;
  closed = false;
  readonly #message: ((e: { data: unknown }) => void)[] = [];
  readonly #close: (() => void)[] = [];

  on(event: 'message', listener: (e: { data: unknown }) => void): this;
  on(event: 'close', listener: () => void): this;
  on(event: 'message' | 'close', listener: ((e: { data: unknown }) => void) | (() => void)): this {
    if (event === 'message') this.#message.push(listener);
    else this.#close.push(listener as () => void);
    return this;
  }
  postMessage(value: unknown): void {
    if (this.closed) return;
    const copy: unknown = structuredClone(value);
    const peer = this.peer;
    queueMicrotask(() => {
      if (peer === undefined || peer.closed) return;
      for (const l of peer.#message) l({ data: copy });
    });
  }
  start(): void {}
  close(): void {
    if (this.closed) return;
    this.#markClosed();
    // Messages posted before the close still arrive, as with real ports.
    const peer = this.peer;
    if (peer !== undefined) queueMicrotask(() => peer.#markClosed());
  }
  #markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    queueMicrotask(() => {
      for (const l of this.#close.splice(0)) l();
    });
  }
}

function channel(): { port1: FakePort; port2: FakePort } {
  const port1 = new FakePort();
  const port2 = new FakePort();
  port1.peer = port2;
  port2.peer = port1;
  return { port1, port2 };
}

/** The renderer end of a fake channel, as a `Transport` for `connectNook`. */
function rendererTransport(port: FakePort): Transport {
  let onMessage: ((env: Envelope) => void) | undefined;
  let onClose: (() => void) | undefined;
  port.on('message', (e) => onMessage?.(e.data as Envelope));
  port.on('close', () => onClose?.());
  return {
    postMessage: (env) => port.postMessage(env),
    onmessage: (h) => {
      onMessage = h;
    },
    onclose: (h) => {
      onClose = h;
    },
    close: () => port.close(),
  };
}

// ── Fake UtilityProcess ──────────────────────────────────────────────────────

let nextPid = 1000;

class FakeUtility implements UtilityProcessLike {
  readonly pid = nextPid++;
  dead = false;
  readonly fromMain: unknown[] = [];
  readonly #listeners: Record<string, ((arg?: unknown) => void)[]> = {};
  readonly #toWorker: ((e: { data: unknown; ports: PortMainLike[] }) => void)[] = [];
  /** Renderer ports handed to the worker; a crash closes them. */
  readonly #ports: FakePort[] = [];

  constructor(modules: Record<string, unknown>) {
    const parentPort: ParentPortLike = {
      on: (_event, listener) => {
        this.#toWorker.push(listener);
      },
      postMessage: (message) => {
        if (this.dead) return;
        const copy: unknown = structuredClone(message);
        queueMicrotask(() => this.#emit('message', copy));
      },
    };
    runUtilityWorker(parentPort, {
      importModule: (url) =>
        url in modules
          ? Promise.resolve(modules[url])
          : Promise.reject(new Error(`Cannot find module '${url}'`)),
      exit: (code) => this.#exit(code),
    });
    queueMicrotask(() => this.#emit('spawn'));
  }

  on(event: string, listener: (arg: never) => void): this {
    (this.#listeners[event] ??= []).push(listener as (arg?: unknown) => void);
    return this;
  }

  postMessage(message: unknown, transfer: unknown[] = []): void {
    if (this.dead) return;
    this.fromMain.push(message);
    const ports = transfer as FakePort[];
    this.#ports.push(...ports);
    const copy: unknown = structuredClone(message);
    queueMicrotask(() => {
      for (const l of this.#toWorker) l({ data: copy, ports });
    });
  }

  /** Simulates the process dying: its ports close without a goodbye. */
  kill(): boolean {
    if (this.dead) return false;
    for (const p of this.#ports) p.close();
    // Release the in-process database the worker opened; nobody hears it.
    for (const l of this.#toWorker) l({ data: { type: 'nook:close' }, ports: [] });
    this.#exit(1);
    return true;
  }

  #exit(code: number): void {
    if (this.dead) return;
    this.dead = true;
    queueMicrotask(() => this.#emit('exit', code));
  }

  #emit(event: string, arg?: unknown): void {
    for (const l of this.#listeners[event] ?? []) l(arg);
  }
}

const MODULE = 'file:///app/db-host.js';

interface Harness {
  deps: UtilityDeps;
  processes: FakeUtility[];
}

function harness(modules: Record<string, unknown>): Harness {
  const processes: FakeUtility[] = [];
  return {
    processes,
    deps: {
      entry: '/fake/process.js',
      fork: () => {
        const p = new FakeUtility(modules);
        processes.push(p);
        return p;
      },
      newChannel: channel,
    },
  };
}

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) await h.close();
  vi.restoreAllMocks();
});

async function startHost(
  modules: Record<string, unknown>,
  options: Partial<OpenUtilityHostOptions> = {},
) {
  const h = harness(modules);
  const host = await createUtilityHost(':memory:', { module: MODULE, ...options }, h.deps);
  open.push(host);
  return { host, ...h };
}

async function connectRenderer(host: {
  connectPort(p: ElectronMessagePortMain, s: SenderInfo): void;
}) {
  const { port1, port2 } = channel();
  host.connectPort(port1, sender);
  return connectNook({ schema, transport: rendererTransport(port2) });
}

/** A BrowserWindow stand-in that records the ports posted to its page. */
function fakeWindow() {
  const posted: FakePort[] = [];
  const webContents: AttachableWebContents = {
    id: 7,
    getURL: () => 'app://x/index.html',
    isLoading: () => false,
    isDestroyed: () => false,
    postMessage: (_channel, _message, transfer) => {
      posted.push(...((transfer ?? []) as FakePort[]));
    },
    on() {
      return this;
    },
    removeListener() {
      return this;
    },
  };
  return { win: { webContents }, posted };
}

describe('openUtilityHost (in-process fakes)', () => {
  it('serves the todo flow, live queries and transactions', async () => {
    const { host } = await startHost({
      [MODULE]: { schema, authorizer: allowCollections(['todos']) },
    });
    const db = await connectRenderer(host);
    const lq = db.todos.liveCount({ done: false });
    const counts: number[] = [];
    lq.subscribe((n) => counts.push(n));
    await db.todos.insert({ id: 'a', title: 'write docs' });
    await db.transaction(async (tx) => {
      await tx.todos.insert({ id: 'b', title: 'ship' });
      await tx.todos.update({ id: 'a' }, { $set: { done: true } });
    });
    expect(await db.todos.find({}, { sort: { id: 'asc' } })).toEqual([
      { id: 'a', title: 'write docs', done: true },
      { id: 'b', title: 'ship', done: false },
    ]);
    await eventually(() => expect(counts.at(-1)).toBe(1));
    await expect(db.secrets.find()).rejects.toBeInstanceOf(NookForbiddenError);
    lq.dispose();
    db.close();
  });

  it('moves attachments over the routed port, in and out of transactions', async () => {
    const fileSchema = {
      files: s.collection({ id: s.id(), name: s.string(), file: s.attachment().optional() }),
    };
    const seen: BridgeOp[] = [];
    const authorizer: Authorizer = {
      authorize: (_who, op) => {
        seen.push(op);
        return true;
      },
    };
    const { host } = await startHost(
      { [MODULE]: { schema: fileSchema } },
      { authorizer, maxAttachmentSize: 1024 },
    );
    const { port1, port2 } = channel();
    host.connectPort(port1, sender);
    const db = await connectNook({ schema: fileSchema, transport: rendererTransport(port2) });
    await db.files.insert({ id: 'f', name: 'readme' });

    const data = new Uint8Array([1, 2, 3, 4, 5]);
    const meta = await db.files.putAttachment('f', 'file', data, { name: 'a.bin' });
    expect(meta).toMatchObject({ name: 'a.bin', size: 5 });
    const got = await db.files.getAttachment('f', 'file');
    expect(got?.meta).toEqual(meta);
    expect([...got!.data]).toEqual([...data]);

    // The utility process enforces its maxAttachmentSize before any content moves.
    await expect(db.files.putAttachment('f', 'file', new Uint8Array(1025))).rejects.toThrow(
      /attachment too large/,
    );

    await db.transaction(async (tx) => {
      await tx.files.putAttachment('f', 'file', new Uint8Array([9]), { name: 'b.bin' });
      expect((await tx.files.getAttachment('f', 'file'))?.meta.name).toBe('b.bin');
    });
    expect((await db.files.getAttachment('f', 'file'))?.meta.name).toBe('b.bin');
    expect(await db.files.removeAttachment('f', 'file')).toBe(true);

    // The main-process authorizer saw every attachment op, with txId inside the transaction.
    const attachmentOps = seen.filter((op) => op.kind.endsWith('Attachment'));
    expect(attachmentOps.map((op) => [op.kind, op.txId !== undefined])).toEqual([
      ['putAttachment', false],
      ['getAttachment', false],
      ['putAttachment', true],
      ['getAttachment', true],
      ['getAttachment', false],
      ['removeAttachment', false],
    ]);
    db.close();
  });

  it('reads the schema and authorizer from a default export too', async () => {
    const { host } = await startHost({
      [MODULE]: { default: { schema, authorizer: allowCollections(['todos']) } },
    });
    const db = await connectRenderer(host);
    await db.todos.insert({ id: 'a', title: 'x' });
    expect(await db.todos.count()).toBe(1);
    db.close();
  });

  it('asks a main-process authorizer once per operation', async () => {
    const seen: [SenderInfo, BridgeOp][] = [];
    const authorizer: Authorizer = {
      authorize: (who, op) => {
        seen.push([who, op]);
        return Promise.resolve(op.collection === 'todos');
      },
    };
    const { host } = await startHost({ [MODULE]: { schema } }, { authorizer });
    const db = await connectRenderer(host);
    await db.todos.insert({ id: 'a', title: 'x' });
    await expect(db.secrets.count()).rejects.toBeInstanceOf(NookForbiddenError);
    expect(seen.map(([, op]) => [op.collection, op.kind])).toEqual([
      ['todos', 'insert'],
      ['secrets', 'count'],
    ]);
    expect(seen[0]?.[0]).toEqual(sender);
    db.close();
  });

  it('reports an error thrown by the main-process authorizer to the renderer', async () => {
    const authorizer: Authorizer = {
      authorize: () => {
        throw new Error('[invalid_arg] nope');
      },
    };
    const { host } = await startHost({ [MODULE]: { schema } }, { authorizer });
    const db = await connectRenderer(host);
    await expect(db.todos.count()).rejects.toBeInstanceOf(NookInvalidArgError);
    db.close();
  });

  it('refuses everything and warns when there is no authorizer', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { host } = await startHost({ [MODULE]: { schema } });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no authorizer given'));
    const db = await connectRenderer(host);
    await expect(db.todos.count()).rejects.toBeInstanceOf(NookForbiddenError);
    db.close();
  });

  it('rejects with the typed error the utility process hit while opening', async () => {
    const h = harness({
      [MODULE]: {
        schema,
        authorizer: allowCollections([]),
        migrations: [{ version: 1, up: () => Promise.reject(new Error('bad')) }],
      },
      'file:///no-schema.js': { authorizer: allowCollections([]) },
      'file:///both.js': { schema, authorizer: allowCollections([]) },
    });
    await expect(createUtilityHost(':memory:', { module: MODULE }, h.deps)).rejects.toBeInstanceOf(
      NookMigrationError,
    );
    await expect(
      createUtilityHost(':memory:', { module: 'file:///no-schema.js' }, h.deps),
    ).rejects.toThrow(/does not export a schema/);
    await expect(
      createUtilityHost(
        ':memory:',
        { module: 'file:///both.js', authorizer: allowCollections([]) },
        h.deps,
      ),
    ).rejects.toThrow(/not both/);
    await expect(
      createUtilityHost(':memory:', { module: 'file:///missing.js' }, h.deps),
    ).rejects.toThrow(/Cannot find module/);
    // Every failed start was cleaned up.
    expect(h.processes.every((p) => p.dead)).toBe(true);
  });

  it('opens an encrypted database in the utility process with the key sent at start', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'utility-enc-'));
    try {
      const path = join(dir, 'app.db');
      const key = randomBytes(32);
      const original = Buffer.from(key);
      const fileSchema = {
        files: s.collection({ id: s.id(), file: s.attachment().optional() }),
      };
      const modules = { [MODULE]: { schema: fileSchema, authorizer: allowCollections(['files']) } };
      const h = harness(modules);
      const host = await createUtilityHost(path, { module: MODULE, encryption: { key } }, h.deps);
      const { port1, port2 } = channel();
      host.connectPort(port1, sender);
      const db = await connectNook({ schema: fileSchema, transport: rendererTransport(port2) });
      await db.files.insert({ id: 'f' });
      await db.files.putAttachment('f', 'file', Buffer.from('UTILITYSECRETMARKER'));
      expect((await db.files.getAttachment('f', 'file'))?.data).toEqual(
        new Uint8Array(Buffer.from('UTILITYSECRETMARKER')),
      );
      db.close();
      const init = h.processes[0]?.fromMain[0] as {
        options: { encryption?: { key: Uint8Array } };
      };
      expect(init.options.encryption?.key).not.toBe(key);
      await host.close();
      // The main process's copy is zeroed on close; the caller's key is untouched.
      expect(init.options.encryption?.key.every((b) => b === 0)).toBe(true);
      expect(key.equals(original)).toBe(true);
      expect((await readFile(path)).includes(Buffer.from('UTILITYSECRETMARKER'))).toBe(false);

      // A wrong key, or none, is refused with the typed error.
      await expect(
        createUtilityHost(
          path,
          { module: MODULE, encryption: { key: randomBytes(32) } },
          harness(modules).deps,
        ),
      ).rejects.toBeInstanceOf(NookEncryptionError);
      await expect(
        createUtilityHost(path, { module: MODULE }, harness(modules).deps),
      ).rejects.toBeInstanceOf(NookEncryptionError);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('checks its options before starting a process', async () => {
    const h = harness({});
    await expect(
      createUtilityHost(':memory:', { module: 'db-host.js' }, h.deps),
    ).rejects.toBeInstanceOf(NookInvalidArgError);
    await expect(
      createUtilityHost(':memory:', { module: MODULE, restart: { maxRestarts: -1 } }, h.deps),
    ).rejects.toBeInstanceOf(NookInvalidArgError);
    await expect(
      createUtilityHost(':memory:', { module: MODULE, transactions: { maxOpen: 0 } }, h.deps),
    ).rejects.toBeInstanceOf(NookInvalidArgError);
    await expect(
      createUtilityHost(':memory:', { module: MODULE, maxAttachmentSize: -1 }, h.deps),
    ).rejects.toBeInstanceOf(NookInvalidArgError);
    await expect(
      createUtilityHost(
        ':memory:',
        { module: MODULE, encryption: { key: new Uint8Array(31) } },
        h.deps,
      ),
    ).rejects.toThrow(/exactly 32 bytes/);
    expect(h.processes).toHaveLength(0);
  });

  it('a crash closes renderer connections; without restart the host stays down', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { host, processes } = await startHost({
      [MODULE]: { schema, authorizer: allowCollections(['todos']) },
    });
    const exits: UtilityExitEvent[] = [];
    host.onExit((e) => exits.push(e));
    const db = await connectRenderer(host);
    const liveErrors: unknown[] = [];
    db.todos.live().subscribe(
      () => {},
      (e) => liveErrors.push(e),
    );
    await db.todos.insert({ id: 'a', title: 'x' });
    expect(host.pid).toBe(processes[0]?.pid);

    processes[0]?.kill();
    await eventually(() => expect(exits).toEqual([{ code: 1, restarting: false, restarts: 0 }]));
    await eventually(() => expect(liveErrors[0]).toBeInstanceOf(NookClosedError));
    await expect(db.todos.count()).rejects.toBeInstanceOf(NookClosedError);
    expect(host.pid).toBeUndefined();
    expect(error).toHaveBeenCalledWith(expect.stringContaining('exited unexpectedly'));

    // A window connecting now gets a port that closes at once.
    await expect(connectRenderer(host)).rejects.toBeInstanceOf(NookClosedError);
    expect(processes).toHaveLength(1);
  });

  it('restarts after a crash and gives attached windows a fresh port', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { host, processes } = await startHost(
      { [MODULE]: { schema, authorizer: allowCollections(['todos']) } },
      { restart: { maxRestarts: 1 } },
    );
    const { win, posted } = fakeWindow();
    host.attach(win);
    expect(posted).toHaveLength(1);
    const first = await connectNook({ schema, transport: rendererTransport(posted[0]!) });
    await first.todos.insert({ id: 'a', title: 'x' });

    processes[0]?.kill();
    await eventually(() => expect(posted).toHaveLength(2));
    await expect(first.todos.count()).rejects.toBeInstanceOf(NookClosedError);
    expect(processes).toHaveLength(2);
    expect(host.pid).toBe(processes[1]?.pid);

    // The page reconnects on the new port; ':memory:' starts empty again.
    const second = await connectNook({ schema, transport: rendererTransport(posted[1]!) });
    expect(await second.todos.count()).toBe(0);
    await second.todos.insert({ id: 'b', title: 'y' });
    expect(await second.todos.count()).toBe(1);

    // The allowance is used up: the next crash is final.
    const exits: UtilityExitEvent[] = [];
    host.onExit((e) => exits.push(e));
    processes[1]?.kill();
    await eventually(() => expect(exits).toEqual([{ code: 1, restarting: false, restarts: 1 }]));
    expect(processes).toHaveLength(2);
  });

  it('detaching a window drops its connection in the utility process', async () => {
    const { host } = await startHost({
      [MODULE]: { schema, authorizer: allowCollections(['todos']) },
    });
    const { win, posted } = fakeWindow();
    const detach = host.attach(win);
    const db = await connectNook({ schema, transport: rendererTransport(posted[0]!) });
    await db.todos.count();
    detach();
    await eventually(() => expect(posted[0]?.closed).toBe(true));
    await expect(db.todos.count()).rejects.toBeInstanceOf(NookClosedError);
  });

  it('close() says goodbye to renderers and ends the process', async () => {
    const { host, processes } = await startHost({
      [MODULE]: { schema, authorizer: allowCollections(['todos']) },
    });
    const db = await connectRenderer(host);
    const liveErrors: unknown[] = [];
    db.todos.live().subscribe(
      () => {},
      (e) => liveErrors.push(e),
    );
    await db.todos.count();
    const closing = host.close();
    await expect(closing).resolves.toBeUndefined();
    expect(processes[0]?.dead).toBe(true);
    expect(processes[0]?.fromMain.at(-1)).toEqual({ type: 'nook:close' });
    await eventually(() => expect(liveErrors[0]).toBeInstanceOf(NookClosedError));
    expect((liveErrors[0] as Error).message).toContain('host closed');
    await expect(db.todos.count()).rejects.toBeInstanceOf(NookClosedError);
    // Idempotent.
    await expect(host.close()).resolves.toBeUndefined();
  });

  it('the process ending as the app quits is not a crash: no restart, no report', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const h = harness({ [MODULE]: { schema, authorizer: allowCollections(['todos']) } });
    const quitListeners = new Set<() => void>();
    h.deps.onQuit = (listener) => {
      quitListeners.add(listener);
      return () => quitListeners.delete(listener);
    };
    const host = await createUtilityHost(':memory:', { module: MODULE, restart: true }, h.deps);
    open.push(host);
    expect(quitListeners.size).toBe(1);
    const exits: UtilityExitEvent[] = [];
    host.onExit((e) => exits.push(e));
    const db = await connectRenderer(host);
    await db.todos.insert({ id: 'a', title: 'x' });

    // Electron fires `quit`, then ends every utility process.
    for (const l of [...quitListeners]) l();
    expect(h.processes[0]?.fromMain.at(-1)).toEqual({ type: 'nook:close' });
    h.processes[0]?.kill();
    await eventually(() => expect(host.pid).toBeUndefined());
    await new Promise((r) => setTimeout(r, 20));
    expect(h.processes).toHaveLength(1);
    expect(exits).toEqual([]);
    expect(error).not.toHaveBeenCalled();
  });

  it('close() stops watching for the app quitting', async () => {
    const h = harness({ [MODULE]: { schema, authorizer: allowCollections(['todos']) } });
    const quitListeners = new Set<() => void>();
    h.deps.onQuit = (listener) => {
      quitListeners.add(listener);
      return () => quitListeners.delete(listener);
    };
    const host = await createUtilityHost(':memory:', { module: MODULE }, h.deps);
    await host.close();
    expect(quitListeners.size).toBe(0);
  });

  it('rejects with NookStorageError when the process exits before it is ready', async () => {
    const h = harness({ [MODULE]: { schema } });
    const fork = h.deps.fork;
    h.deps.fork = (entry) => {
      const p = fork(entry);
      p.kill();
      return p;
    };
    await expect(createUtilityHost(':memory:', { module: MODULE }, h.deps)).rejects.toBeInstanceOf(
      NookStorageError,
    );
  });
});
