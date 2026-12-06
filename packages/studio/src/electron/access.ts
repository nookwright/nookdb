import type { BridgeOp } from '@nookdb/electron/main';

/**
 * Bridge operations that only read. A read-only Studio window may run
 * these and nothing else: an operation kind added to the bridge later is
 * refused until it is listed here.
 */
const READ_KINDS: ReadonlySet<BridgeOp['kind']> = new Set<BridgeOp['kind']>([
  'find',
  'findOne',
  'count',
  'aggregate',
  'search',
  'subscribe',
  'changes',
  'watchHistory',
  'getAttachment',
]);

/**
 * `true` when a Studio window opened with `write` may run a bridge
 * operation of `kind`: every operation when it may write, reads only
 * otherwise.
 */
export function studioMayRun(kind: string, write: boolean): boolean {
  return write || READ_KINDS.has(kind as BridgeOp['kind']);
}
