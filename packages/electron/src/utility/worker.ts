/**
 * The database host as it runs inside the utility process.
 *
 * It opens the database with the regular `openHost`, so renderers get
 * exactly the same host as in the main process. The main process sends it
 * one control message per step (see `protocol.ts`): `nook:init` once, then
 * a `nook:connect` with each renderer's port, and `nook:close` at the end.
 */

import { NookInvalidArgError, type Migration, type SchemaShape } from 'nookdb';
import { openHost, type ElectronMessagePortMain, type HostHandle } from '../main/index.js';
import { serializeError } from '../main/host.js';
import {
  DenyAllAuthorizer,
  type Authorizer,
  type BridgeOp,
  type SenderInfo,
} from '../shared/authorizer.js';
import { mapBridgeError } from '../shared/errors.js';
import type { Envelope } from '../shared/wire.js';
import type { FromUtility, ParentPortLike, PortMainLike, ToUtility } from './protocol.js';

/** What a host module exports, by name or on its default export. */
export interface HostModule {
  schema: SchemaShape;
  authorizer?: Authorizer;
  migrations?: readonly Migration<SchemaShape>[];
}

/** Reads the exports of a host module, named or on `default`. */
export function readHostModule(mod: unknown, where: string): HostModule {
  const named = (mod ?? {}) as Record<string, unknown>;
  const fallback = (named.default ?? {}) as Record<string, unknown>;
  const pick = (key: string): unknown => named[key] ?? fallback[key];
  const schema = pick('schema');
  if (typeof schema !== 'object' || schema === null) {
    throw new NookInvalidArgError(`the host module ${where} does not export a schema`);
  }
  const authorizer = pick('authorizer');
  if (
    authorizer !== undefined &&
    typeof (authorizer as { authorize?: unknown }).authorize !== 'function'
  ) {
    throw new NookInvalidArgError(
      `the host module ${where} exports an authorizer without an authorize() method`,
    );
  }
  const migrations = pick('migrations');
  return {
    schema: schema as SchemaShape,
    ...(authorizer === undefined ? {} : { authorizer: authorizer as Authorizer }),
    ...(migrations === undefined
      ? {}
      : { migrations: migrations as readonly Migration<SchemaShape>[] }),
  };
}

/**
 * Hands `port` to the host through an adapter whose `drop()` says `bye`,
 * closes the port and tells the host it closed, which releases the
 * connection's subscriptions and transactions.
 */
function adoptPort(port: PortMainLike): { port: ElectronMessagePortMain; drop: () => void } {
  const closeListeners: (() => void)[] = [];
  let closed = false;
  const fireClose = (): void => {
    if (closed) return;
    closed = true;
    for (const l of closeListeners.splice(0)) l();
  };
  port.on('close', fireClose);
  const adapter = {
    on(event: 'message' | 'close', listener: ((e: { data: unknown }) => void) | (() => void)) {
      if (event === 'close') closeListeners.push(listener as () => void);
      else port.on('message', listener as (e: { data: unknown }) => void);
      return adapter;
    },
    postMessage: (value: unknown) => {
      port.postMessage(value);
    },
    start: () => {
      port.start();
    },
    close: () => {
      port.close();
    },
  } as ElectronMessagePortMain;
  const drop = (): void => {
    if (closed) return;
    try {
      port.postMessage({ type: 'bye', reason: 'window detached' } satisfies Envelope);
    } catch {
      // Already gone on the other side.
    }
    port.close();
    fireClose();
  };
  return { port: adapter, drop };
}

/** Process hooks the worker needs; injected so it can run in tests. */
export interface WorkerHooks {
  /** Loads the host module. Defaults to a dynamic `import()`. */
  importModule?: (url: string) => Promise<unknown>;
  /** Ends the process once the host has closed. */
  exit: (code: number) => void;
}

/** Serves the database host on `parentPort` until `nook:close`. */
export function runUtilityWorker(parentPort: ParentPortLike, hooks: WorkerHooks): void {
  const importModule = hooks.importModule ?? ((url: string) => import(url));
  const send = (msg: FromUtility): void => {
    parentPort.postMessage(msg);
  };
  let host: HostHandle | undefined;
  let closing = false;
  const connections = new Map<number, () => void>();
  const asked = new Map<number, { resolve: (ok: boolean) => void; reject: (e: unknown) => void }>();
  let nextAsk = 1;

  /** An authorizer that asks the main process, one round trip per operation. */
  const mainAuthorizer: Authorizer = {
    authorize(sender: SenderInfo, op: BridgeOp): Promise<boolean> {
      const id = nextAsk++;
      return new Promise<boolean>((resolve, reject) => {
        asked.set(id, { resolve, reject });
        send({ type: 'nook:authorize', id, sender, op });
      });
    },
  };

  const init = async (msg: Extract<ToUtility, { type: 'nook:init' }>): Promise<void> => {
    try {
      const mod = readHostModule(await importModule(msg.moduleUrl), msg.moduleUrl);
      if (msg.authorizeInMain && mod.authorizer !== undefined) {
        throw new NookInvalidArgError(
          'pass the authorizer either to openUtilityHost or from the host module, not both',
        );
      }
      const authorizer = msg.authorizeInMain
        ? mainAuthorizer
        : (mod.authorizer ?? new DenyAllAuthorizer());
      try {
        host = await openHost(msg.path, {
          schema: mod.schema,
          authorizer,
          ...(mod.migrations === undefined ? {} : { migrations: mod.migrations }),
          ...msg.options,
        });
      } finally {
        // `open` made its own copy for the native call; drop this one.
        msg.options.encryption?.key.fill(0);
      }
      send({
        type: 'nook:ready',
        hasAuthorizer: msg.authorizeInMain || mod.authorizer !== undefined,
      });
    } catch (err) {
      send({ type: 'nook:init-error', error: serializeError(err) });
    }
  };

  const close = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    connections.clear();
    for (const [, slot] of asked) slot.resolve(false);
    asked.clear();
    try {
      await host?.close();
    } finally {
      send({ type: 'nook:closed' });
      hooks.exit(0);
    }
  };

  parentPort.on('message', (e) => {
    const msg = e.data as ToUtility;
    switch (msg.type) {
      case 'nook:init':
        void init(msg);
        return;
      case 'nook:connect': {
        const port = e.ports[0];
        if (port === undefined) return;
        if (host === undefined || closing) {
          port.close();
          return;
        }
        const { port: adapted, drop } = adoptPort(port);
        connections.set(msg.connectionId, drop);
        adapted.on('close', () => connections.delete(msg.connectionId));
        host.connectPort(adapted, msg.sender);
        return;
      }
      case 'nook:disconnect':
        connections.get(msg.connectionId)?.();
        connections.delete(msg.connectionId);
        return;
      case 'nook:authorized': {
        const slot = asked.get(msg.id);
        if (slot === undefined) return;
        asked.delete(msg.id);
        if (msg.error !== undefined) slot.reject(mapBridgeError(msg.error));
        else slot.resolve(msg.allowed);
        return;
      }
      case 'nook:close':
        void close();
        return;
    }
  });
}
