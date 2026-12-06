import { NookInvalidArgError } from 'nookdb/schema';
import type { StudioSource } from './types.js';

/** The source methods callable over the Studio server's JSON API. */
export const RPC_METHODS = [
  'info',
  'counts',
  'find',
  'get',
  'explain',
  'aggregate',
  'insert',
  'update',
  'remove',
] as const;

/** A method of {@link RPC_METHODS}. */
export type RpcMethod = (typeof RPC_METHODS)[number];

/** The methods that change the database. */
export const WRITE_METHODS: ReadonlySet<string> = new Set<RpcMethod>([
  'insert',
  'update',
  'remove',
]);

const METHODS: ReadonlySet<string> = new Set(RPC_METHODS);

/** `true` when `name` is a method of the JSON API. */
export function isRpcMethod(name: unknown): name is RpcMethod {
  return typeof name === 'string' && METHODS.has(name);
}

/**
 * Calls `method` on `source` with positional `params`, as the server does
 * for a JSON API request.
 *
 * @throws {NookInvalidArgError} for an unknown method or non-array params.
 */
export async function dispatchRpc(
  source: StudioSource,
  method: unknown,
  params: unknown,
): Promise<unknown> {
  if (!isRpcMethod(method)) {
    throw new NookInvalidArgError(`unknown method ${JSON.stringify(method)}`);
  }
  if (!Array.isArray(params)) throw new NookInvalidArgError('params must be an array');
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called with apply(source, ...) below
  const fn = source[method] as (...args: unknown[]) => Promise<unknown>;
  return fn.apply(source, params);
}
