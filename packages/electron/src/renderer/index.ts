import { NookError, toDescriptor, type SchemaShape } from 'nookdb/schema';
import { canonicalize } from '../shared/canonical.js';
import {
  assertRemoteCollectionNamesAllowed,
  makeRemoteDatabase,
  type RemoteDatabase,
} from './proxy.js';
import { DEFAULT_RPC_TIMEOUT_MS, RpcDispatcher } from '../shared/rpc.js';
import { mapBridgeError } from '../shared/errors.js';
import { DEFAULT_PORT_TIMEOUT_MS, electronPortTransport } from './port.js';
import type { Envelope, Transport } from '../shared/wire.js';

export { NookForbiddenError, NookTimeoutError } from '../shared/errors.js';
export { NookChangeLogTrimmedError, NookClosedError, NookUndoConflictError } from 'nookdb/schema';
export type { Transport } from '../shared/wire.js';
export type {
  RemoteAttachmentData,
  RemoteAttachmentMethods,
  RemoteCollection,
  RemoteDatabase,
  RemoteStoredAttachment,
} from './proxy.js';
export type { AttachmentMeta } from 'nookdb/schema';
export type { RemoteTransaction, RemoteTxCollection, RemoteTxProxy } from './transaction.js';
export { DEFAULT_PORT_TIMEOUT_MS, DEFAULT_RPC_TIMEOUT_MS };

export interface ConnectNookOptions<TSchema extends SchemaShape> {
  schema: TSchema;
  /** Defaults to the Electron `MessagePort` handed over by `exposeNookBridge`. */
  transport?: Transport;
  /**
   * Milliseconds each call (including the handshake) waits for the main
   * process before rejecting with `NookTimeoutError`. `0` waits forever.
   * Defaults to 30 000.
   */
  timeoutMs?: number;
  /**
   * Milliseconds to wait for the bridge port from the preload (default
   * transport only) before rejecting with `NookTimeoutError`. A port that
   * never arrives means the preload does not call `exposeNookBridge()` or
   * no host attached the window. `0` waits forever. Defaults to 10 000.
   */
  portTimeoutMs?: number;
}

let nextClientId = 1;

/**
 * Renderer-side entry point. Picks up the bridge port (default: the
 * Electron `MessagePort` relayed by the preload's `exposeNookBridge`) or
 * accepts an injected `Transport`, runs the handshake, and returns a typed
 * {@link RemoteDatabase} handle: the schema's collections, the change log
 * and undo members, `transaction(cb, options)`, plus `close()` /
 * `disconnect()`, which close the transport. Other database-level
 * operations (`backup`, `restore`, migrations) are main-process only.
 *
 * A collection named like a handle member (`close`, `disconnect`, or any
 * main-process database method) is rejected with `NookSchemaError` before
 * the transport is touched.
 *
 * Errors: a schema-descriptor mismatch rejects with `NookSchemaError`; a
 * call the host does not answer within `timeoutMs`, or no bridge port
 * arriving within `portTimeoutMs`, rejects with `NookTimeoutError`; when the host closes (or the window is detached),
 * pending calls reject with `NookClosedError` and open live queries get
 * `onError` with it.
 */
export async function connectNook<TSchema extends SchemaShape>(
  options: ConnectNookOptions<TSchema>,
): Promise<RemoteDatabase<TSchema>> {
  assertRemoteCollectionNamesAllowed(options.schema);
  const transport =
    options.transport ??
    (await electronPortTransport(window, options.portTimeoutMs ?? DEFAULT_PORT_TIMEOUT_MS));
  const dispatcher = new RpcDispatcher(
    transport,
    options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs },
  );
  const descriptor = canonicalize(JSON.parse(toDescriptor(options.schema as never)));
  const clientId = `c${nextClientId++}`;

  const helloEnv: Envelope = { type: 'hello', clientId, descriptor };

  try {
    await dispatcher.expect(helloEnv, 'hello-ack');
  } catch (err) {
    transport.close();
    // Host answers are mapped by their explicit `kind`; closes and timeouts
    // are typed too. Anything else is a protocol fault: report it as schema.
    if (err instanceof NookError) throw err;
    throw mapBridgeError({
      kind: 'schema',
      message: err instanceof Error ? err.message : String(err),
    });
  }

  return makeRemoteDatabase(transport, dispatcher, options.schema);
}
