import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { open as openFile, realpath, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { basename, extname, join, normalize, resolve, sep } from 'node:path';
import {
  NookInvalidArgError,
  NookStorageError,
  open,
  watchCommits,
  type EncryptionOptions,
  type SchemaDatabase,
  type SchemaShape,
} from 'nookdb';
import { distAsset } from '../assets.js';
import { createStudioSource } from '../source/create-source.js';
import { StudioReadOnlyError, toWireError } from '../source/errors.js';
import { dispatchRpc, WRITE_METHODS } from '../source/rpc.js';
import type { StudioSource } from '../source/types.js';

/** The only address the Studio server listens on. */
export const LOOPBACK = '127.0.0.1';

/** Largest JSON API request body, in bytes. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

/** Seconds between SSE keep-alive comments. */
const HEARTBEAT_MS = 25_000;

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
    "font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  // The session token is part of every URL: never send it anywhere.
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};

/** The built UI shipped in the package (`dist/ui`). */
export function defaultUiDir(): string {
  return distAsset('ui/');
}

/** Options of {@link serveStudio}. */
export interface ServeStudioOptions {
  /** Port on 127.0.0.1. Default `0`: a free port picked by the system. */
  port?: number;
  /**
   * Called with a function to run after every commit; returns a function
   * that stops it. Tells open pages to refresh. Without it pages refresh
   * after their own writes only.
   */
  watchCommits?: (onCommit: () => void) => () => void;
  /** Directory of the built UI. Defaults to the one in the package. */
  uiDir?: string;
  /** Runs once when the server closes (after it stops listening). */
  onClose?: () => void | Promise<void>;
}

/** A running Studio server. */
export interface StudioServer {
  /** The address to open: `http://127.0.0.1:<port>/<token>/`. */
  readonly url: string;
  readonly port: number;
  /** The per-session token every request must carry as its first path segment. */
  readonly token: string;
  /** Whether edits are allowed. */
  readonly writable: boolean;
  /** Stops the server, ends open event streams and releases the source. Safe to call twice. */
  close(): Promise<void>;
}

function digest(s: string): Buffer {
  return createHash('sha256').update(s).digest();
}

/** Constant-time comparison of two strings of any length. */
function sameSecret(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

function send(
  res: ServerResponse,
  status: number,
  body: string | Buffer,
  type = 'text/plain; charset=utf-8',
): void {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type });
  res.end(body);
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  send(res, status, JSON.stringify(value), 'application/json; charset=utf-8');
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.from(chunk as Buffer);
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new NookInvalidArgError('request body too large');
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Serves the Studio UI and a JSON API over `source` on 127.0.0.1 only.
 *
 * Every request must start with the per-session token as its first path
 * segment (`/<token>/...`, compared in constant time); anything else gets a
 * bare 404. The `Host` header must name the loopback address and the port
 * (no DNS rebinding), API calls must be `POST` with a JSON body and, when
 * the browser sends an `Origin`, come from the server's own origin. Writes
 * are refused with 403 unless the source was created with `write: true`.
 */
export async function serveStudio(
  source: StudioSource,
  options: ServeStudioOptions = {},
): Promise<StudioServer> {
  const port = options.port ?? 0;
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new NookInvalidArgError(`port must be an integer from 0 to 65535, got ${String(port)}`);
  }
  const uiDir = resolve(options.uiDir ?? defaultUiDir());
  if (!existsSync(join(uiDir, 'index.html'))) {
    throw new NookInvalidArgError(
      `the Studio UI is not built (no index.html in ${uiDir}); run the package build first`,
    );
  }
  const assetRoot = await realpath(uiDir);
  const info = await source.info();
  const token = randomBytes(32).toString('base64url');
  const events = new Set<ServerResponse>();
  let actualPort = 0;

  const allowedHosts = (): Set<string> =>
    new Set([`${LOOPBACK}:${String(actualPort)}`, `localhost:${String(actualPort)}`]);
  const allowedOrigins = (): Set<string> => new Set([...allowedHosts()].map((h) => `http://${h}`));

  const broadcast = (event: string, data: unknown): void => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of events) res.write(frame);
  };

  const handleApi = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'POST') {
      send(res, 405, 'Method not allowed');
      return;
    }
    const type = req.headers['content-type'] ?? '';
    if (!/^application\/json\b/i.test(type)) {
      send(res, 415, 'Expected application/json');
      return;
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedOrigins().has(origin)) {
      send(res, 403, 'Forbidden origin');
      return;
    }
    let method: unknown;
    let params: unknown;
    try {
      const body = JSON.parse(await readBody(req)) as { method?: unknown; params?: unknown };
      method = body.method;
      params = body.params ?? [];
    } catch (err) {
      const message =
        err instanceof NookInvalidArgError ? 'request body too large' : 'request body is not JSON';
      sendJson(res, 400, { ok: false, error: { kind: 'invalid_arg', message } });
      return;
    }
    if (typeof method === 'string' && WRITE_METHODS.has(method) && !info.write) {
      sendJson(res, 403, { ok: false, error: toWireError(new StudioReadOnlyError()) });
      return;
    }
    try {
      const value = await dispatchRpc(source, method, params);
      sendJson(res, 200, { ok: true, value: value ?? null });
    } catch (err) {
      const error = toWireError(err);
      sendJson(res, error.kind === 'internal' ? 500 : 400, { ok: false, error });
    }
  };

  const handleEvents = (req: IncomingMessage, res: ServerResponse): void => {
    if (req.method !== 'GET') {
      send(res, 405, 'Method not allowed');
      return;
    }
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': 'text/event-stream; charset=utf-8',
      Connection: 'keep-alive',
    });
    res.write(': nookdb studio\n\n');
    events.add(res);
    const stopChanges = source.changes(
      (change) => res.write(`event: change\ndata: ${JSON.stringify(change)}\n\n`),
      (err) => res.write(`event: changes-error\ndata: ${JSON.stringify(toWireError(err))}\n\n`),
    );
    const heartbeat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);
    heartbeat.unref();
    const cleanup = (): void => {
      clearInterval(heartbeat);
      stopChanges();
      events.delete(res);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
  };

  const handleStatic = async (
    req: IncomingMessage,
    res: ServerResponse,
    rest: string,
  ): Promise<void> => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      send(res, 405, 'Method not allowed');
      return;
    }
    let rel: string;
    try {
      rel = decodeURIComponent(rest === '' ? 'index.html' : rest);
    } catch {
      send(res, 400, 'Bad path');
      return;
    }
    const file = normalize(join(uiDir, rel));
    if (!file.startsWith(uiDir + sep) || rel.includes('\0')) {
      send(res, 404, 'Not found');
      return;
    }
    try {
      const target = await realpath(file);
      if (!target.startsWith(assetRoot + sep)) {
        send(res, 404, 'Not found');
        return;
      }
      // Inspect and read the same open file, even if its path is replaced.
      const asset = await openFile(target, 'r');
      let body: Buffer | undefined;
      try {
        if (!(await asset.stat()).isFile()) {
          send(res, 404, 'Not found');
          return;
        }
        if (req.method !== 'HEAD') body = await asset.readFile();
      } finally {
        await asset.close();
      }
      const type = CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': type });
      res.end(body);
    } catch {
      send(res, 404, 'Not found');
    }
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // DNS rebinding: a page on another name resolving to 127.0.0.1 is refused.
    if (!allowedHosts().has(req.headers.host ?? '')) {
      send(res, 421, 'Misdirected request');
      return;
    }
    const path = (req.url ?? '/').split('?')[0]!;
    const segments = path.split('/');
    const given = segments[1] ?? '';
    if (given === '' || !sameSecret(given, token)) {
      send(res, 404, 'Not found');
      return;
    }
    if (segments.length === 2) {
      res.writeHead(308, { ...SECURITY_HEADERS, Location: `/${token}/` });
      res.end();
      return;
    }
    const rest = segments.slice(2).join('/');
    if (rest === 'api') return handleApi(req, res);
    if (rest === 'events') {
      handleEvents(req, res);
      return;
    }
    return handleStatic(req, res, rest);
  };

  const server: Server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, 'Internal error');
      else res.end();
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen({ host: LOOPBACK, port }, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  actualPort = (server.address() as AddressInfo).port;

  const stopCommits = options.watchCommits?.(() => broadcast('commit', {}));

  let closing: Promise<void> | undefined;
  return {
    url: `http://${LOOPBACK}:${String(actualPort)}/${token}/`,
    port: actualPort,
    token,
    writable: info.write,
    close(): Promise<void> {
      closing ??= (async () => {
        stopCommits?.();
        for (const res of events) res.end();
        events.clear();
        await new Promise<void>((r) => {
          server.close(() => r());
          server.closeAllConnections();
        });
        source.close();
        await options.onClose?.();
      })();
      return closing;
    },
  };
}

/** Options of {@link startStudioServer}. */
export interface StudioServerOptions {
  /** Path of an existing database file. It is never created. */
  path: string;
  /** The app's schema (the object passed to `open(path, { schema })`). */
  schema: SchemaShape;
  /** Allow edits. Default `false` (read-only). */
  write?: boolean;
  /**
   * Open the database with its change log on, as the app does with
   * `open(path, { schema, changeLog: true })`: Studio then shows the logged
   * history, and its own edits are logged. Default `false`: the log is not
   * touched.
   */
  changeLog?: boolean;
  /**
   * The key of an encrypted database, as for `open(path, { schema,
   * encryption })`. Without it an encrypted file is refused with
   * `NookEncryptionError`.
   */
  encryption?: EncryptionOptions;
  /** Port on 127.0.0.1. Default `0` (a free port). */
  port?: number;
  /** Directory of the built UI (defaults to the one in the package). */
  uiDir?: string;
}

function isLockedError(err: unknown): boolean {
  return err instanceof Error && /already open|cannot acquire lock/i.test(err.message);
}

/**
 * Opens the database file at `options.path` (it must exist and not be open
 * in another process) and serves nookdb Studio for it on 127.0.0.1, with a
 * per-session token in the URL. Read-only unless `options.write`.
 *
 * @throws {NookInvalidArgError} when the file does not exist, is `:memory:`
 *   or the port is invalid.
 * @throws {NookStorageError} when another process has the file open.
 */
export async function startStudioServer(options: StudioServerOptions): Promise<StudioServer> {
  const { path } = options;
  if (path === ':memory:') {
    throw new NookInvalidArgError(
      ':memory: would be a new, empty database; pass the path of a database file',
    );
  }
  try {
    const st = await stat(path);
    if (!st.isFile()) throw new NookInvalidArgError(`not a database file: ${path}`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new NookInvalidArgError(`database file not found: ${path}`);
    }
    throw err;
  }
  let db: SchemaDatabase<SchemaShape>;
  try {
    db = await open(path, {
      schema: options.schema,
      ...(options.changeLog === true ? { changeLog: true } : {}),
      ...(options.encryption === undefined ? {} : { encryption: options.encryption }),
    });
  } catch (err) {
    if (isLockedError(err)) {
      throw new NookStorageError(
        `the database file ${path} is in use by another process (an app probably has it open). ` +
          'A nookdb file can be open in one process at a time: close the app, or use openStudio(host) ' +
          'from @nookdb/studio/electron inside it.',
      );
    }
    throw err;
  }
  try {
    const source = await createStudioSource(db, {
      schema: options.schema,
      mode: 'offline',
      title: basename(path),
      write: options.write === true,
    });
    return await serveStudio(source, {
      ...(options.port === undefined ? {} : { port: options.port }),
      ...(options.uiDir === undefined ? {} : { uiDir: options.uiDir }),
      watchCommits: (onCommit) => watchCommits(db, onCommit),
      onClose: () => db.close(),
    });
  } catch (err) {
    db.close();
    throw err;
  }
}
