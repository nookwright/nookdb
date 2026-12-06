/**
 * `@nookdb/studio/electron`: nookdb Studio next to a running Electron app.
 *
 * `openStudio(host)` opens Studio in its own window, connected to the
 * app's `openHost` handle through `host.attach(win)` like any other window.
 * The database file stays locked by the app; Studio reads it through the
 * host. It is a development tool: guard it with `!app.isPackaged`.
 *
 * Electron is loaded on first use, so this module can be imported (and
 * type-checked) outside Electron.
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type * as ElectronApi from 'electron';
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from 'electron';
import type { Authorizer, BridgeOp, HostHandle, SenderInfo } from '@nookdb/electron/main';
import { toDescriptor, type SchemaShape } from 'nookdb/schema';
import { toWireError, type WireError } from '../source/errors.js';
import { studioMayRun } from './access.js';

/** The IPC channel the Studio window talks to the main process on. */
export const STUDIO_CHANNEL = 'nookdb-studio';

/** What the Studio window learns from the main process when it starts. */
export interface StudioWindowInfo {
  descriptor: string;
  title: string;
  write: boolean;
  explain: boolean;
}

/** Options of {@link openStudio}. */
export interface OpenStudioOptions {
  /**
   * The schema the host was opened with. Read from the host when it comes
   * from `openHost`; required otherwise.
   */
  schema?: SchemaShape;
  /** Allow edits from Studio. Default `false` (read-only). */
  write?: boolean;
  /** Window title suffix. Default `app.getName()`. */
  title?: string;
  /** Window size. Default 1280 × 800. */
  width?: number;
  height?: number;
  /**
   * Open even in a packaged app. Default `false`: `openStudio` throws when
   * `app.isPackaged` is true, so a forgotten call cannot ship Studio to
   * users.
   */
  allowPackaged?: boolean;
}

/** An open Studio window. */
export interface StudioWindow {
  /** The Electron `BrowserWindow`. */
  readonly window: BrowserWindow;
  /** Its `webContents.id`, as the host's authorizer sees it in `sender.webContentsId`. */
  readonly webContentsId: number;
  /** Closes the window (and disconnects it from the host). */
  close(): void;
}

interface HostInternals {
  db?: Record<string, ExplainableCollection>;
  schema?: SchemaShape;
}

interface ExplainableCollection {
  explain(filter: unknown, options?: unknown): Promise<unknown>;
  explainSearch(query: string, options?: unknown): Promise<unknown>;
  explainAggregate(spec: unknown): Promise<unknown>;
}

interface Session {
  write: boolean;
  handle(msg: unknown): Promise<unknown>;
}

type ElectronModule = typeof ElectronApi;

/** Studio windows by `webContents.id`. */
const sessions = new Map<number, Session>();
let ipcRegistered = false;

function loadElectron(): ElectronModule {
  let mod: unknown;
  try {
    mod = createRequire(import.meta.url)('electron');
  } catch {
    mod = undefined;
  }
  const e = mod as Partial<ElectronModule> | undefined;
  if (e?.BrowserWindow === undefined || e.ipcMain === undefined || e.app === undefined) {
    throw new Error('[invalid_arg] openStudio: call it from the Electron main process');
  }
  return e as ElectronModule;
}

function registerIpc(ipcMain: IpcMain): void {
  if (ipcRegistered) return;
  ipcRegistered = true;
  ipcMain.handle(
    STUDIO_CHANNEL,
    async (
      event: IpcMainInvokeEvent,
      msg: unknown,
    ): Promise<{ ok: true; value: unknown } | { ok: false; error: WireError }> => {
      // Only Studio windows may call; any other page gets nothing.
      const session = sessions.get(event.sender.id);
      if (session === undefined) {
        return { ok: false, error: { kind: 'forbidden', message: 'not a Studio window' } };
      }
      try {
        return { ok: true, value: (await session.handle(msg)) ?? null };
      } catch (err) {
        return { ok: false, error: toWireError(err) };
      }
    },
  );
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function makeSession(
  schema: SchemaShape,
  internals: HostInternals | undefined,
  write: boolean,
  title: string,
): Session {
  const descriptor = toDescriptor(schema as never);
  const db = internals?.db;
  const coll = (name: unknown): ExplainableCollection => {
    if (db === undefined) throw new Error('[invalid_arg] explain is not available for this host');
    if (typeof name !== 'string' || !Object.hasOwn(schema, name)) {
      throw new Error(`[invalid_arg] unknown collection ${JSON.stringify(name)}`);
    }
    return db[name]!;
  };
  return {
    write,
    handle(msg: unknown): Promise<unknown> {
      if (!isRecord(msg)) throw new Error('[invalid_arg] bad request');
      switch (msg.op) {
        case 'info': {
          const info: StudioWindowInfo = { descriptor, title, write, explain: db !== undefined };
          return Promise.resolve(info);
        }
        case 'explain':
          return coll(msg.collection).explain(msg.filter ?? {}, msg.options);
        case 'explainSearch':
          return coll(msg.collection).explainSearch(String(msg.query), msg.options);
        case 'explainAggregate':
          return coll(msg.collection).explainAggregate(msg.spec);
        default:
          throw new Error(`[invalid_arg] unknown request ${JSON.stringify(msg.op)}`);
      }
    },
  };
}

/** The built Studio UI and window preload, shipped in the package. */
function assetPath(rel: string): string {
  return fileURLToPath(new URL(rel, import.meta.url));
}

/**
 * Opens nookdb Studio in a new window, connected to `host` (the handle of
 * `openHost`) with `host.attach(win)`. The window loads the Studio UI from
 * the package; its requests reach the database through the host like any
 * other window's, so they pass the host's authorizer: wrap it with
 * {@link withStudio} to let Studio in.
 *
 * Read-only unless `options.write`. Throws in a packaged app unless
 * `options.allowPackaged`: open it in development only,
 * `if (!app.isPackaged) openStudio(host)`.
 *
 * @throws {Error} outside the Electron main process, in a packaged app, or
 *   when the host carries no schema and `options.schema` is not given.
 */
export function openStudio(host: HostHandle, options: OpenStudioOptions = {}): StudioWindow {
  const { app, BrowserWindow, ipcMain } = loadElectron();
  if (app.isPackaged && options.allowPackaged !== true) {
    throw new Error(
      '[invalid_arg] openStudio: refusing to open nookdb Studio in a packaged app. ' +
        'It is a development tool: call it only when !app.isPackaged (or pass allowPackaged: true)',
    );
  }
  const internals = (host as unknown as Record<symbol, HostInternals | undefined>)[
    Symbol.for('nookdb.host.internals')
  ];
  const schema = options.schema ?? internals?.schema;
  if (schema === undefined) {
    throw new Error(
      '[invalid_arg] openStudio: pass the schema the host was opened with ({ schema })',
    );
  }
  registerIpc(ipcMain);

  const title = options.title ?? app.getName();
  const write = options.write === true;
  const win = new BrowserWindow({
    width: options.width ?? 1280,
    height: options.height ?? 800,
    minWidth: 900,
    minHeight: 560,
    title: `nookdb studio — ${title}`,
    backgroundColor: '#f3efe3',
    autoHideMenuBar: true,
    webPreferences: {
      preload: assetPath('./preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  const webContentsId = win.webContents.id;
  sessions.set(webContentsId, makeSession(schema, internals, write, title));

  // Studio never leaves its page and never opens other windows.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());

  const detach = host.attach(win);
  win.on('closed', () => {
    sessions.delete(webContentsId);
    detach();
  });
  void win.loadFile(assetPath('../ui/index.html'));

  return {
    window: win,
    webContentsId,
    close(): void {
      if (!win.isDestroyed()) win.close();
    },
  };
}

/**
 * Wraps the app's authorizer so Studio windows get in: their reads are
 * allowed, their writes (attachment puts and removes, undo and redo
 * included) only when the window was opened with `write: true`. Every
 * other window is decided by `base`, unchanged.
 *
 * A Studio window is recognized by the `webContents.id` of a window
 * `openStudio` created, which a page cannot choose. It is still a door
 * past your authorizer: use `withStudio` in development builds only.
 *
 * ```ts
 * const authorizer = allowCollections(['todos']);
 * const host = await openHost(path, {
 *   schema,
 *   authorizer: app.isPackaged ? authorizer : withStudio(authorizer),
 * });
 * ```
 */
export function withStudio(base: Authorizer): Authorizer {
  return {
    authorize(sender: SenderInfo, op: BridgeOp): boolean | Promise<boolean> {
      const session = sessions.get(sender.webContentsId);
      if (session !== undefined) return studioMayRun(op.kind, session.write);
      return base.authorize(sender, op);
    },
  };
}

/** `true` when `webContentsId` belongs to an open Studio window. */
export function isStudioWindow(webContentsId: number): boolean {
  return sessions.has(webContentsId);
}
