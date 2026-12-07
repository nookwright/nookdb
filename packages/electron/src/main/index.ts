/**
 * @nookdb/electron — main-process entry point.
 *
 * `openHost` opens the underlying nookdb database and returns a `HostHandle`
 * that accepts Electron `MessagePortMain` connections from renderer processes.
 *
 * No static import of `electron` here — `ElectronMessagePortMain` is a
 * structural interface so that the package remains loadable without Electron
 * present (tests, vitest, etc.). Electron is a peer dependency only;
 * `attach` loads it on first use.
 */

import { createRequire } from 'node:module';
import {
  NookInvalidArgError,
  open,
  type ChangeLogOptions,
  type EncryptionOptions,
  type Migration,
  type SchemaShape,
  type UndoOptions,
} from 'nookdb';
import { Host, type ServerTransport } from './host.js';
import {
  allowCollections,
  type Authorizer,
  DenyAllAuthorizer,
  PermissiveAuthorizer,
  type BridgeOp,
  type BridgeOpKind,
  type SenderInfo,
} from '../shared/authorizer.js';
import type { Envelope } from '../shared/wire.js';
import { inElectron } from '../shared/runtime.js';
import { attachWindow, type AttachableWindow, type AttachableWebContents } from './attach.js';
import {
  DEFAULT_MAX_OPEN_TRANSACTIONS,
  DEFAULT_TRANSACTION_TIMEOUT_MS,
  resolveTransactionOptions,
  type HostTransactionOptions,
} from './transactions.js';

export interface OpenHostOptions<TSchema extends SchemaShape> {
  schema: TSchema;
  /**
   * Decides which renderer operations run. Without one, every renderer
   * operation is refused (`NookForbiddenError` in the renderer) and a
   * warning is logged at open. Pass `allowCollections([...])`, your own
   * `Authorizer`, or `new PermissiveAuthorizer()` to allow everything.
   */
  authorizer?: Authorizer;
  /**
   * Migrations to run when the database opens, as for `open(path,
   * { schema, migrations })`. If one fails, `openHost` rejects with
   * `NookMigrationError`.
   */
  migrations?: readonly Migration<TSchema>[];
  /**
   * Records a change log, as for `open(path, { schema, changeLog })`.
   * Renderers read and stream it with `db.changeLog` / `db.changes()`.
   */
  changeLog?: boolean | ChangeLogOptions;
  /**
   * Enables undo/redo, as for `open(path, { schema, undo })`. The history
   * belongs to the main-process database and is shared by every renderer.
   */
  undo?: boolean | UndoOptions<keyof TSchema & string>;
  /**
   * Limits on renderer transactions (`db.transaction(cb)` in a renderer):
   * how long one may stay open (`timeoutMs`, 30 s by default) and how many
   * one window may have open at once (`maxOpen`, 16 by default).
   */
  transactions?: HostTransactionOptions;
  /**
   * The largest attachment, in bytes, as for `open(path, { schema,
   * maxAttachmentSize })` (default 64 MiB). A renderer upload declaring
   * more is refused before any content is sent.
   */
  maxAttachmentSize?: number;
  /**
   * Live subscriptions one window's connection may hold at once (1024 by
   * default). One more is refused with `NookInvalidArgError` in the renderer.
   */
  maxSubscriptions?: number;
  /**
   * Encrypts the database at rest, as for `open(path, { schema,
   * encryption })`. Keep the key outside the database, for example sealed
   * with Electron's `safeStorage`. Renderers never see the key; a wrong or
   * missing key makes `openHost` reject with `NookEncryptionError`.
   */
  encryption?: EncryptionOptions;
}

export interface HostHandle {
  /**
   * Accepts one Electron `MessagePortMain`. Wraps it as a `ServerTransport`
   * and registers with the Host. The renderer can then handshake on this
   * port via `connectNook`.
   */
  connectPort(port: ElectronMessagePortMain, sender: SenderInfo): void;
  /**
   * Gives a `BrowserWindow` its line to the database, in one call. Use it
   * instead of creating a `MessageChannelMain` and calling `connectPort`
   * yourself. Call it once per window, before or after `loadFile`/`loadURL`.
   *
   * The window is connected each time its page finishes loading, so a reload
   * or navigation gets a fresh port and the old page's subscriptions are
   * released. When the window is destroyed it is disconnected on its own.
   *
   * Returns a function that disconnects the window early. Must be called in
   * the Electron main process, and the window's preload must call
   * `exposeNookBridge()`.
   */
  attach(win: AttachableWindow): () => void;
  /**
   * Detaches every attached window, says `bye` to every connected renderer
   * (its pending calls reject with `NookClosedError`), drains all ports and
   * closes the database.
   */
  close(): Promise<void>;
}

/**
 * Minimal structural type for the Electron `MessagePortMain` used by
 * `connectPort`. Avoids a hard runtime dep on `electron` (peer dep only)
 * while keeping the types tight.
 */
export interface ElectronMessagePortMain {
  on(event: 'message', listener: (e: { data: unknown }) => void): this;
  on(event: 'close', listener: () => void): this;
  postMessage(value: unknown): void;
  start(): void;
  close(): void;
}

/**
 * Wraps `port` as a `ServerTransport`. `drop` says `bye` to the renderer,
 * closes the port from this side and runs the close handler, so the Host
 * releases the port's state even when Electron does not report a close for
 * a locally closed port.
 */
function wrapPort(port: ElectronMessagePortMain): { transport: ServerTransport; drop: () => void } {
  let onMessageHandler: ((env: Envelope) => void) | null = null;
  let onCloseHandler: (() => void) | null = null;
  // `e.data` is whatever the renderer posted; the Host validates it.
  port.on('message', (e) => {
    onMessageHandler?.(e.data as Envelope);
  });
  port.on('close', () => {
    onCloseHandler?.();
  });
  port.start();
  const transport: ServerTransport = {
    postMessage: (env) => {
      port.postMessage(env);
    },
    onmessage: (h) => {
      onMessageHandler = h;
    },
    onclose: (h) => {
      onCloseHandler = h;
    },
    close: () => {
      port.close();
    },
  };
  let dropped = false;
  const drop = (): void => {
    if (dropped) return;
    dropped = true;
    try {
      port.postMessage({ type: 'bye', reason: 'window detached' } satisfies Envelope);
    } catch {
      // Already closed on the other side.
    }
    port.close();
    onCloseHandler?.();
  };
  return { transport, drop };
}

interface ElectronChannel {
  port1: ElectronMessagePortMain;
  port2: ElectronMessagePortMain;
}
let newElectronChannel: (() => ElectronChannel) | undefined;

/**
 * Returns a factory for Electron's `MessageChannelMain`, loading Electron the
 * first time `attach` runs. Throws outside the Electron main process.
 */
function electronChannelFactory(): () => ElectronChannel {
  if (newElectronChannel === undefined) {
    let mod: unknown;
    try {
      mod = inElectron() ? createRequire(import.meta.url)('electron') : undefined;
    } catch {
      mod = undefined;
    }
    const Ctor = (mod as { MessageChannelMain?: new () => ElectronChannel } | undefined)
      ?.MessageChannelMain;
    if (typeof Ctor !== 'function') {
      throw new Error(
        '[invalid_arg] attach: MessageChannelMain is not available — call attach() from the Electron main process',
      );
    }
    newElectronChannel = () => new Ctor();
  }
  return newElectronChannel;
}

/**
 * Checks the `maxSubscriptions` option.
 *
 * @throws {NookInvalidArgError} when it is not a positive integer.
 */
export function checkMaxSubscriptions(value: unknown): void {
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new NookInvalidArgError(
      // eslint-disable-next-line @typescript-eslint/no-base-to-string -- any value, shown as given
      `maxSubscriptions must be a positive integer, got ${String(value)}`,
    );
  }
}

/**
 * Key of the non-enumerable `{ db, schema, changeLog }` record on a handle
 * returned by {@link openHost}, for development tools in the main process
 * (registered with `Symbol.for`, so they need no import).
 *
 * @internal
 */
const HOST_INTERNALS: unique symbol = Symbol.for('nookdb.host.internals');

/**
 * Opens the database at `path` in the main process and returns the handle
 * renderers connect to. `':memory:'` opens a new in-memory database instead
 * of a file, which is handy for tests and demos: its data is gone once the
 * host closes.
 */
export async function openHost<TSchema extends SchemaShape>(
  path: string,
  options: OpenHostOptions<TSchema>,
): Promise<HostHandle> {
  // Checked before the file is opened, so a bad option leaves nothing open.
  resolveTransactionOptions(options.transactions);
  checkMaxSubscriptions(options.maxSubscriptions);
  const db = await open(path, {
    schema: options.schema,
    ...(options.migrations === undefined ? {} : { migrations: options.migrations }),
    ...(options.changeLog === undefined ? {} : { changeLog: options.changeLog }),
    ...(options.undo === undefined ? {} : { undo: options.undo }),
    ...(options.maxAttachmentSize === undefined
      ? {}
      : { maxAttachmentSize: options.maxAttachmentSize }),
    ...(options.encryption === undefined ? {} : { encryption: options.encryption }),
  });
  let authorizer = options.authorizer;
  if (authorizer === undefined) {
    console.warn(
      '[nookdb] openHost: no authorizer given, so every renderer operation is refused. ' +
        "Pass one to openHost, e.g. { authorizer: allowCollections(['todos']) }, " +
        'or { authorizer: new PermissiveAuthorizer() } to allow everything.',
    );
    authorizer = new DenyAllAuthorizer();
  }
  const undoCollections =
    typeof options.undo === 'object' && options.undo.collections !== undefined
      ? [...options.undo.collections]
      : Object.keys(options.schema);
  const host = new Host<TSchema>(
    db,
    options.schema,
    authorizer,
    { undoCollections },
    {
      ...(options.transactions === undefined ? {} : { transactions: options.transactions }),
      ...(options.maxAttachmentSize === undefined
        ? {}
        : { maxAttachmentSize: options.maxAttachmentSize }),
      ...(options.maxSubscriptions === undefined
        ? {}
        : { maxSubscriptions: options.maxSubscriptions }),
    },
  );
  const attached = new Set<() => void>();
  const connect = (port: ElectronMessagePortMain, sender: SenderInfo): (() => void) => {
    const { transport, drop } = wrapPort(port);
    host.acceptClient(transport, sender);
    return drop;
  };

  const handle: HostHandle = {
    connectPort(port: ElectronMessagePortMain, sender: SenderInfo): void {
      connect(port, sender);
    },
    attach(win: AttachableWindow): () => void {
      const detach = attachWindow(win, {
        newChannel: electronChannelFactory(),
        connect,
        onDetach: () => attached.delete(detach),
      });
      attached.add(detach);
      return detach;
    },
    async close(): Promise<void> {
      for (const detach of [...attached]) detach();
      await host.close();
      (db as unknown as { close(): void }).close();
    },
  };
  // For development tools running in the same process (nookdb Studio uses it
  // to run explain and to learn the schema). Not part of the public API.
  Object.defineProperty(handle, HOST_INTERNALS, {
    value: {
      db,
      schema: options.schema,
      changeLog: options.changeLog !== undefined && options.changeLog !== false,
    },
  });
  return handle;
}

// Re-exports for @nookdb/electron/main consumers.
export { Host };
export type { ServerTransport };
export type { HostHistoryOptions, HostOptions } from './host.js';
export type { HostTransactionOptions };
export { DEFAULT_MAX_OPEN_TRANSACTIONS, DEFAULT_TRANSACTION_TIMEOUT_MS };
export type { SenderInfo, Authorizer, BridgeOp, BridgeOpKind };
export type { AttachableWindow, AttachableWebContents };
export { allowCollections, DenyAllAuthorizer, PermissiveAuthorizer };
