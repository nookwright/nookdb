/**
 * `db.transaction(cb, options)` in a renderer.
 *
 * The callback runs here, in the renderer; the transaction itself lives on
 * the host. `begin` asks the host for a transaction id, every
 * `tx.<collection>` call carries that id (so it reads the transaction's
 * own writes and the authorizer sees each call), and the transaction ends
 * with one `commit` when the callback resolves or one `rollback` when it
 * throws. The host also rolls it back on its own when it outlives the
 * host's transaction timeout or the window goes away.
 */

import { NookTransactionError } from 'nookdb/schema';
import type {
  RelationsOf,
  SchemaShape,
  TransactionOptions,
  TxCollection,
} from 'nookdb/schema';
import type { RpcDispatcher } from '../shared/rpc.js';
import type { RemoteAttachmentMethods } from './proxy.js';
import { mapBridgeError } from '../shared/errors.js';
import type { TxAction } from '../shared/wire.js';

/** The one-request methods of `collName`, bound to transaction `txId`. */
export type TxQueriesFor = (
  collName: string,
  txId: string,
) => Record<string, (...args: never[]) => Promise<unknown>>;

/**
 * `tx.<collection>` in a renderer transaction: the main-process
 * {@link TxCollection}, with the renderer's attachment methods (bytes or a
 * `Blob` in, a `Uint8Array` out), which run inside the transaction.
 */
export type RemoteTxCollection<TDoc, TRel = Record<never, never>> = Omit<
  TxCollection<TDoc, TRel>,
  'putAttachment' | 'getAttachment' | 'removeAttachment'
> &
  RemoteAttachmentMethods<TDoc>;

/** The `tx` a renderer's `db.transaction(cb)` passes to its callback. */
export type RemoteTxProxy<TSchema extends SchemaShape> = {
  readonly [K in keyof TSchema]: RemoteTxCollection<TSchema[K]['$type'], RelationsOf<TSchema, K>>;
};

/** The `transaction` member of a renderer handle. */
export type RemoteTransaction<TSchema extends SchemaShape> = <T>(
  cb: (tx: RemoteTxProxy<TSchema>) => Promise<T>,
  options?: TransactionOptions,
) => Promise<T>;

async function step(
  dispatcher: RpcDispatcher,
  action: TxAction,
  fields: { txId?: string; undoable?: boolean },
): Promise<unknown> {
  const r = await dispatcher.send({ type: 'tx', id: '', action, ...fields });
  if (!r.ok) throw mapBridgeError(r.error);
  return r.value;
}

/** The `tx` proxy of transaction `txId`. Its calls reject once `ended()` is true. */
function makeRemoteTxProxy<TSchema extends SchemaShape>(
  queriesFor: TxQueriesFor,
  schema: TSchema,
  txId: string,
  ended: () => boolean,
): RemoteTxProxy<TSchema> {
  const proxy: Record<string, unknown> = {};
  for (const collName of Object.keys(schema)) {
    const queries = queriesFor(collName, txId) as Record<
      string,
      (...args: unknown[]) => Promise<unknown>
    >;
    const guarded: Record<string, unknown> = {};
    for (const [name, fn] of Object.entries(queries)) {
      guarded[name] = (...args: unknown[]): Promise<unknown> =>
        ended()
          ? Promise.reject(
              new NookTransactionError(
                `the transaction has already ended: tx.${collName}.${name}() was called after it`,
              ),
            )
          : fn(...args);
    }
    proxy[collName] = guarded;
  }
  return proxy as RemoteTxProxy<TSchema>;
}

/** Builds the renderer's `db.transaction`. */
export function makeRemoteTransaction<TSchema extends SchemaShape>(
  dispatcher: RpcDispatcher,
  schema: TSchema,
  queriesFor: TxQueriesFor,
): RemoteTransaction<TSchema> {
  return async <T>(
    cb: (tx: RemoteTxProxy<TSchema>) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T> => {
    const begun = (await step(dispatcher, 'begin', {
      undoable: options?.undoable !== false,
    })) as { txId: string };
    const { txId } = begun;
    let ended = false;
    const tx = makeRemoteTxProxy(queriesFor, schema, txId, () => ended);
    let result: T;
    try {
      result = await cb(tx);
    } catch (err) {
      ended = true;
      try {
        await step(dispatcher, 'rollback', { txId });
      } catch {
        // The host rolls back on its own when the connection is gone or
        // the transaction timed out; the callback's error is what matters.
      }
      throw err;
    }
    ended = true;
    await step(dispatcher, 'commit', { txId });
    return result;
  };
}
