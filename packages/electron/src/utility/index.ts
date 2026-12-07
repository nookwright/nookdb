/**
 * @nookdb/electron/utility: run the database host in an Electron utility
 * process instead of the main process.
 *
 *     const host = await openUtilityHost(join(app.getPath('userData'), 'app.db'), {
 *       module: join(here, 'db-host.js'), // exports `schema` (and `authorizer`, `migrations`)
 *     });
 *     host.attach(win);
 *
 * Database work (queries, commits, live query re-runs) then happens off the
 * main process, which only forwards each window's port once: renderers
 * talk to the utility process directly and use the same `connectNook` as
 * with `openHost`.
 *
 * Code cannot be sent to another process, so everything that is code (the
 * schema, migrations, and usually the authorizer) lives in a module the
 * utility process imports. An authorizer passed here instead stays in the
 * main process and is asked once per renderer operation, at the cost of a
 * round trip through the main process.
 *
 * Like `main/index.ts`, this file never imports `electron` statically.
 */

import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ENCRYPTION_KEY_BYTES, NookInvalidArgError, NookStorageError } from 'nookdb';
import type { ChangeLogOptions, EncryptionOptions, UndoOptions } from 'nookdb';
import { checkMaxSubscriptions, type ElectronMessagePortMain } from '../main/index.js';
import { serializeError } from '../main/host.js';
import { attachWindowControl, type AttachableWindow, type AttachedWindow } from '../main/attach.js';
import { resolveTransactionOptions, type HostTransactionOptions } from '../main/transactions.js';
import type { Authorizer, SenderInfo } from '../shared/authorizer.js';
import { inElectron } from '../shared/runtime.js';
import { mapBridgeError } from '../shared/errors.js';
import type { FromUtility, ToUtility, UtilityOpenOptions } from './protocol.js';

export type { AttachableWindow, Authorizer, SenderInfo, HostTransactionOptions };

/** Restarts allowed with `restart: true`. */
export const DEFAULT_MAX_RESTARTS = 3;

/** How long `close()` waits for the utility process to exit before killing it. */
const CLOSE_GRACE_MS = 5_000;

export interface OpenUtilityHostOptions {
  /**
   * Absolute path (or `file:` URL) of the host module the utility process
   * imports. It exports `schema` (required) and, optionally, `authorizer`
   * and `migrations`, by name or on its default export. Build it as its
   * own entry: it runs in a separate process.
   */
  module: string;
  /**
   * An authorizer that runs here, in the main process. Each renderer
   * operation then waits for a round trip to the main process. Prefer
   * exporting `authorizer` from the host module, which runs next to the
   * database; use this one when the decision needs main-process state.
   * Giving both is an error. With neither, every renderer operation is
   * refused.
   */
  authorizer?: Authorizer;
  /** Records a change log, as for `openHost`. */
  changeLog?: boolean | ChangeLogOptions;
  /** Enables undo/redo, as for `openHost`. */
  undo?: boolean | UndoOptions;
  /** Limits on renderer transactions, as for `openHost`. */
  transactions?: HostTransactionOptions;
  /**
   * The largest attachment, in bytes, as for `openHost` (default 64 MiB).
   * Renderer uploads go straight to the utility process, which refuses one
   * declaring more before any content is sent.
   */
  maxAttachmentSize?: number;
  /** Live subscriptions one window may hold at once, as for `openHost` (default 1024). */
  maxSubscriptions?: number;
  /**
   * Encrypts the database at rest, as for `openHost`. The utility process
   * opens the database, so the key is sent to it once, over its parent
   * port (never over a renderer port), and it holds the key in memory
   * while the database is open. The main process keeps its own copy for
   * the host's lifetime so a restart can reopen the database, and zeroes
   * it on `close()`. A wrong or missing key makes `openUtilityHost` reject
   * with `NookEncryptionError`.
   */
  encryption?: EncryptionOptions;
  /**
   * Starts a new utility process when it exits unexpectedly. `true` allows
   * {@link DEFAULT_MAX_RESTARTS} restarts; `{ maxRestarts }` sets the number.
   * Off by default. Renderers connected to the process that exited see
   * `NookClosedError`; after the restart every attached window is given a
   * fresh port, and a page reconnects by calling `connectNook()` again.
   */
  restart?: boolean | { maxRestarts?: number };
}

/** What `onExit` listeners receive when the utility process exits unexpectedly. */
export interface UtilityExitEvent {
  /** The process's exit code. */
  code: number;
  /** `true` when a new utility process is being started. */
  restarting: boolean;
  /** Restarts so far, including the one being started. */
  restarts: number;
}

export interface UtilityHostHandle {
  /** Gives a window its port, as `HostHandle.attach` does for `openHost`. */
  attach(win: AttachableWindow): () => void;
  /** Serves one `MessagePortMain` you created yourself, as `HostHandle.connectPort`. */
  connectPort(port: ElectronMessagePortMain, sender: SenderInfo): void;
  /**
   * Detaches every window, closes the database in the utility process and
   * waits for the process to exit.
   */
  close(): Promise<void>;
  /** The utility process's id, while one is running. */
  readonly pid: number | undefined;
  /**
   * Calls `listener` each time the utility process exits unexpectedly
   * (not after `close()`). Returns a function that removes it.
   */
  onExit(listener: (event: UtilityExitEvent) => void): () => void;
}

/** The parts of an Electron `UtilityProcess` the host uses. */
export interface UtilityProcessLike {
  readonly pid: number | undefined;
  postMessage(message: unknown, transfer?: unknown[]): void;
  on(event: 'spawn', listener: () => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  kill(): boolean;
}

/** How the host starts processes and makes channels; Electron's, or a test's. */
export interface UtilityDeps {
  /** Starts the utility process running `entry`. */
  fork: (entry: string) => UtilityProcessLike;
  /** Makes a new `MessageChannelMain`. */
  newChannel: () => { port1: ElectronMessagePortMain; port2: ElectronMessagePortMain };
  /** The script the utility process runs. */
  entry: string;
  /**
   * Calls `listener` once when the app quits (Electron's `app` `quit`
   * event), and returns a function that removes it. Electron ends every
   * utility process right after that event, which is not a crash.
   */
  onQuit?: (listener: () => void) => () => void;
}

function electronDeps(): UtilityDeps {
  let mod: unknown;
  try {
    mod = inElectron() ? createRequire(import.meta.url)('electron') : undefined;
  } catch {
    mod = undefined;
  }
  const electron = mod as
    | {
        app?: {
          once(event: 'quit', listener: () => void): unknown;
          removeListener(event: 'quit', listener: () => void): unknown;
        };
        utilityProcess?: {
          fork(path: string, args: string[], options: object): UtilityProcessLike;
        };
        MessageChannelMain?: new () => {
          port1: ElectronMessagePortMain;
          port2: ElectronMessagePortMain;
        };
      }
    | undefined;
  const utilityProcess = electron?.utilityProcess;
  const Channel = electron?.MessageChannelMain;
  if (utilityProcess === undefined || Channel === undefined) {
    throw new NookInvalidArgError(
      'openUtilityHost: utilityProcess is not available. Call it from the Electron main process (Electron 28 or newer)',
    );
  }
  const app = electron?.app;
  return {
    fork: (entry) => utilityProcess.fork(entry, [], { serviceName: 'nookdb' }),
    newChannel: () => new Channel(),
    entry: fileURLToPath(new URL('./process.js', import.meta.url)),
    ...(app === undefined
      ? {}
      : {
          onQuit: (listener: () => void) => {
            app.once('quit', listener);
            return () => {
              app.removeListener('quit', listener);
            };
          },
        }),
  };
}

/** The `file:` URL of the host module. */
function moduleUrlOf(module: unknown): string {
  if (typeof module !== 'string' || module === '') {
    throw new NookInvalidArgError(
      'openUtilityHost: `module` must be the path of the module that exports the schema',
    );
  }
  if (module.startsWith('file:')) return module;
  if (!isAbsolute(module)) {
    throw new NookInvalidArgError(
      `openUtilityHost: \`module\` must be an absolute path or a file: URL, got ${JSON.stringify(module)}`,
    );
  }
  return pathToFileURL(module).href;
}

/**
 * A copy of the key of `encryption`, checked to be 32 bytes, or
 * `undefined`. Errors never include the key's bytes.
 */
function encryptionCopy(encryption: unknown): { key: Uint8Array } | undefined {
  if (encryption === undefined) return undefined;
  const key: unknown =
    typeof encryption === 'object' && encryption !== null
      ? (encryption as { key?: unknown }).key
      : undefined;
  if (!(key instanceof Uint8Array) || key.byteLength !== ENCRYPTION_KEY_BYTES) {
    throw new NookInvalidArgError(
      `openUtilityHost: encryption.key must be a Buffer or Uint8Array of exactly ${String(ENCRYPTION_KEY_BYTES)} bytes`,
    );
  }
  return { key: new Uint8Array(key) };
}

function maxRestartsOf(restart: OpenUtilityHostOptions['restart']): number {
  if (restart === undefined || restart === false) return 0;
  if (restart === true) return DEFAULT_MAX_RESTARTS;
  const n = restart.maxRestarts ?? DEFAULT_MAX_RESTARTS;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) {
    throw new NookInvalidArgError(
      `openUtilityHost: restart.maxRestarts must be a non-negative integer, got ${String(n)}`,
    );
  }
  return n;
}

/**
 * Starts a utility process that opens the database at `path` (`':memory:'`
 * works too) and serves renderers, and resolves once it is ready. Must be
 * called in the Electron main process.
 *
 * Rejects with the typed error the utility process hit while opening (for
 * example `NookMigrationError`, or `NookInvalidArgError` for a module that
 * exports no schema), or with `NookStorageError` when the process exits
 * before it is ready.
 */
export async function openUtilityHost(
  path: string,
  options: OpenUtilityHostOptions,
): Promise<UtilityHostHandle> {
  // Checked before Electron is touched, so bad options fail the same way everywhere.
  moduleUrlOf(options.module);
  return createUtilityHost(path, options, electronDeps());
}

interface Attachment {
  control: AttachedWindow | undefined;
  /** The process generation the window's current port was made for. */
  generation: number;
}

interface Queued {
  connectionId: number;
  port: ElectronMessagePortMain;
  sender: SenderInfo;
}

/**
 * {@link openUtilityHost} with the process and channel factories passed
 * in. Exported for tests; applications use `openUtilityHost`.
 *
 * @internal
 */
export async function createUtilityHost(
  path: string,
  options: OpenUtilityHostOptions,
  deps: UtilityDeps,
): Promise<UtilityHostHandle> {
  const moduleUrl = moduleUrlOf(options.module);
  const maxRestarts = maxRestartsOf(options.restart);
  if (options.transactions !== undefined) resolveTransactionOptions(options.transactions);
  const { maxAttachmentSize } = options;
  if (
    maxAttachmentSize !== undefined &&
    (typeof maxAttachmentSize !== 'number' ||
      !Number.isSafeInteger(maxAttachmentSize) ||
      maxAttachmentSize < 0)
  ) {
    throw new NookInvalidArgError('maxAttachmentSize must be a non-negative integer');
  }
  checkMaxSubscriptions(options.maxSubscriptions);
  const encryption = encryptionCopy(options.encryption);
  const mainAuthorizer = options.authorizer;
  const openOptions: UtilityOpenOptions = {
    ...(options.changeLog === undefined ? {} : { changeLog: options.changeLog }),
    ...(options.undo === undefined ? {} : { undo: options.undo }),
    ...(options.transactions === undefined ? {} : { transactions: options.transactions }),
    ...(maxAttachmentSize === undefined ? {} : { maxAttachmentSize }),
    ...(options.maxSubscriptions === undefined
      ? {}
      : { maxSubscriptions: options.maxSubscriptions }),
    ...(encryption === undefined ? {} : { encryption }),
  };
  const forgetKey = (): void => {
    encryption?.key.fill(0);
  };
  const init: ToUtility = {
    type: 'nook:init',
    path,
    moduleUrl,
    options: openOptions,
    authorizeInMain: mainAuthorizer !== undefined,
  };

  let child: UtilityProcessLike | undefined;
  let ready = false;
  let closing: Promise<void> | undefined;
  /** The app is quitting: Electron ends the utility process, which is not a crash. */
  let quitting = false;
  let dead = false;
  let generation = 0;
  let restarts = 0;
  let nextConnectionId = 1;
  let hasAuthorizer = mainAuthorizer !== undefined;
  const queue: Queued[] = [];
  const attachments = new Set<Attachment>();
  const exitListeners = new Set<(event: UtilityExitEvent) => void>();
  /** Resolves when the current child exits. */
  let exited: Promise<void> = Promise.resolve();

  const post = (msg: ToUtility, transfer?: unknown[]): void => {
    child?.postMessage(msg, transfer);
  };

  const answerAuthorize = async (
    target: UtilityProcessLike,
    msg: Extract<FromUtility, { type: 'nook:authorize' }>,
  ): Promise<void> => {
    let reply: ToUtility;
    try {
      const allowed = await Promise.resolve(mainAuthorizer?.authorize(msg.sender, msg.op) ?? false);
      reply = { type: 'nook:authorized', id: msg.id, allowed: Boolean(allowed) };
    } catch (err) {
      reply = { type: 'nook:authorized', id: msg.id, allowed: false, error: serializeError(err) };
    }
    if (target === child) target.postMessage(reply);
  };

  const flushQueue = (): void => {
    for (const q of queue.splice(0)) {
      post({ type: 'nook:connect', connectionId: q.connectionId, sender: q.sender }, [q.port]);
    }
  };

  const closeQueue = (): void => {
    for (const q of queue.splice(0)) q.port.close();
  };

  /** Forks a utility process and resolves once it opened the database. */
  const start = (): Promise<void> => {
    const proc = deps.fork(deps.entry);
    child = proc;
    ready = false;
    let markExited: () => void = () => {};
    exited = new Promise<void>((r) => {
      markExited = r;
    });
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      proc.on('spawn', () => {
        proc.postMessage(init);
      });
      proc.on('message', (raw: unknown) => {
        const msg = raw as FromUtility;
        switch (msg.type) {
          case 'nook:ready':
            if (settled) return;
            settled = true;
            ready = true;
            hasAuthorizer = msg.hasAuthorizer;
            resolve();
            return;
          case 'nook:init-error':
            if (settled) return;
            settled = true;
            // Not a crash: forget the process before ending it.
            if (child === proc) child = undefined;
            proc.kill();
            reject(mapBridgeError(msg.error));
            return;
          case 'nook:authorize':
            void answerAuthorize(proc, msg);
            return;
          case 'nook:closed':
            return;
        }
      });
      proc.on('exit', (code: number) => {
        markExited();
        if (proc !== child) return;
        ready = false;
        child = undefined;
        if (!settled) {
          settled = true;
          reject(
            new NookStorageError(
              `the database process exited before it was ready (exit code ${String(code)})`,
            ),
          );
          return;
        }
        if (closing === undefined && !quitting) onCrash(code);
      });
    });
  };

  const die = (): void => {
    dead = true;
    closeQueue();
    // No process will open the database again.
    forgetKey();
  };

  const onCrash = (code: number): void => {
    const restarting = !dead && restarts < maxRestarts;
    if (restarting) restarts += 1;
    console.error(
      `[nookdb] the database utility process exited unexpectedly (exit code ${String(code)})` +
        (restarting
          ? `; restarting (${String(restarts)} of ${String(maxRestarts)})`
          : '; renderers are disconnected'),
    );
    for (const l of [...exitListeners]) {
      try {
        l({ code, restarting, restarts });
      } catch (err) {
        console.error('[nookdb] onExit listener failed', err);
      }
    }
    if (!restarting) {
      die();
      return;
    }
    generation += 1;
    start().then(
      () => {
        if (closing !== undefined) return;
        flushQueue();
        for (const att of attachments) {
          if (att.generation < generation) att.control?.reconnect();
        }
      },
      (err: unknown) => {
        die();
        if (closing !== undefined) return;
        console.error('[nookdb] the database utility process could not be restarted', err);
      },
    );
  };

  /** Routes `port` to the utility process; returns a function that drops it. */
  const connect = (
    port: ElectronMessagePortMain,
    sender: SenderInfo,
    attachment?: Attachment,
  ): (() => void) => {
    if (dead || closing !== undefined) {
      // The renderer still gets its port, and sees it close at once.
      port.close();
      return () => {};
    }
    const connectionId = nextConnectionId++;
    if (attachment !== undefined) attachment.generation = generation;
    if (ready) post({ type: 'nook:connect', connectionId, sender }, [port]);
    else queue.push({ connectionId, port, sender });
    return () => {
      const i = queue.findIndex((q) => q.connectionId === connectionId);
      if (i >= 0) {
        queue.splice(i, 1)[0]?.port.close();
        return;
      }
      if (ready) post({ type: 'nook:disconnect', connectionId });
    };
  };

  try {
    await start();
  } catch (err) {
    child?.kill();
    forgetKey();
    throw err;
  }
  // Quitting ends the utility process: no crash report, no restart. The
  // close request may not arrive before Electron ends the process; the
  // database's commits are durable either way.
  const stopWatchingQuit = deps.onQuit?.(() => {
    quitting = true;
    if (ready) post({ type: 'nook:close' });
    die();
  });
  if (!hasAuthorizer) {
    console.warn(
      '[nookdb] openUtilityHost: no authorizer given, so every renderer operation is refused. ' +
        'Export one from the host module, e.g. export const authorizer = ' +
        "allowCollections(['todos']), or pass { authorizer } to openUtilityHost.",
    );
  }

  const handle: UtilityHostHandle = {
    get pid(): number | undefined {
      return child?.pid;
    },
    connectPort(port: ElectronMessagePortMain, sender: SenderInfo): void {
      connect(port, sender);
    },
    attach(win: AttachableWindow): () => void {
      const attachment: Attachment = { control: undefined, generation };
      const control = attachWindowControl(win, {
        newChannel: () => deps.newChannel(),
        connect: (port, sender) => connect(port, sender, attachment),
        onDetach: () => attachments.delete(attachment),
      });
      attachment.control = control;
      attachments.add(attachment);
      return control.detach;
    },
    onExit(listener: (event: UtilityExitEvent) => void): () => void {
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    },
    close(): Promise<void> {
      closing ??= (async () => {
        stopWatchingQuit?.();
        for (const att of [...attachments]) att.control?.detach();
        closeQueue();
        const proc = child;
        if (proc === undefined) return;
        const gone = exited;
        if (ready) post({ type: 'nook:close' });
        else proc.kill();
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          gone,
          new Promise<void>((r) => {
            timer = setTimeout(() => {
              proc.kill();
              r();
            }, CLOSE_GRACE_MS);
          }),
        ]);
        clearTimeout(timer);
      })().finally(forgetKey);
      return closing;
    },
  };
  return handle;
}
