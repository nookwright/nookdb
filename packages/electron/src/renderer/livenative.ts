import type { LiveNative } from 'nookdb/schema';
import type { RpcDispatcher } from '../shared/rpc.js';
import { mapBridgeError } from '../shared/errors.js';
import type { Envelope, Transport } from '../shared/wire.js';

/**
 * Implements `LiveNative` over the bridge wire so `LiveQuery<T>` works
 * unchanged across processes.
 *
 * - `live(coll, filterJson, optionsJson, onEmit, kind?)` sends a
 *   `subscribe` envelope (carrying `liveKind` for a `'one'` or `'count'`
 *   query) and resolves with the renderer-chosen `subscriptionId` + the
 *   host's initial snapshot envelope (the live-query emit-envelope string).
 * - `subscribe-emit` envelopes route here via `RpcDispatcher.onUnhandled`,
 *   matched by `subscriptionId` to the right `onEmit`.
 * - `liveCancel(subscriptionId)` posts a one-way `subscribe-cancel` and
 *   removes the local sink entry.
 * - When the connection closes, every open subscription receives a
 *   `[closed]` error envelope, so its `LiveQuery` calls `onError` with
 *   `NookClosedError`.
 *
 * `_transport` is accepted but not directly subscribed to — routing goes
 * through the dispatcher (the single `transport.onmessage` handler is
 * reserved for the dispatcher itself).
 */
export function remoteLiveNative(_transport: Transport, dispatcher: RpcDispatcher): LiveNative {
  const sinks = new Map<string, (envelopeJson: string) => void>();

  dispatcher.onUnhandled((env: Envelope) => {
    if (env.type === 'subscribe-emit') {
      sinks.get(env.subscriptionId)?.(env.envelope);
    }
  });

  dispatcher.onClose((err) => {
    const envelope = JSON.stringify({ ok: false, error: `[closed] ${err.message}` });
    const open = [...sinks.values()];
    sinks.clear();
    for (const sink of open) sink(envelope);
  });

  let nextSubId = 1;

  return {
    // `optionsJson` (sort/limit/offset) is forwarded verbatim in the
    // `subscribe` envelope; `undefined` when the caller passed no options.
    async live(collection, filterJson, optionsJson, onEmit, kind) {
      const subscriptionId = `sub-${nextSubId++}`;
      sinks.set(subscriptionId, onEmit);
      let reply: Awaited<ReturnType<RpcDispatcher['send']>>;
      try {
        reply = await dispatcher.send({
          type: 'subscribe',
          id: '', // dispatcher replaces
          subscriptionId,
          collection,
          filterJson,
          optionsJson,
          ...(kind !== undefined && kind !== 'list' ? { liveKind: kind } : {}),
        });
      } catch (err) {
        // Timed out or closed: drop the sink and tell the host, in case the
        // registration still completes there.
        sinks.delete(subscriptionId);
        dispatcher.postCancel({ type: 'subscribe-cancel', subscriptionId });
        throw err;
      }
      if (!reply.ok) {
        sinks.delete(subscriptionId);
        throw mapBridgeError(reply.error);
      }
      const v = reply.value as { subscriptionId: string; initialJson: string };
      return { subscriptionId: v.subscriptionId, initialJson: v.initialJson };
    },
    liveCancel(subscriptionId) {
      sinks.delete(subscriptionId);
      dispatcher.postCancel({ type: 'subscribe-cancel', subscriptionId });
    },
  };
}
