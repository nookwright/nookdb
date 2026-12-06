// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { LiveQuery, NookClosedError } from 'nookdb';
import { remoteLiveNative } from '../renderer/livenative.js';
import { RpcDispatcher } from '../shared/rpc.js';
import type { Envelope, Transport } from '../shared/wire.js';
import { eventually, waitForEnvelope } from './helpers/wait.js';

type SubscribeEnvelope = Extract<Envelope, { type: 'subscribe' }>;
const isSubscribe = (e: Envelope): e is SubscribeEnvelope => e.type === 'subscribe';

interface MemoryTransport extends Transport {
  sent: Envelope[];
  inject(env: Envelope): void;
  triggerClose(): void;
}

function makeMemoryTransport(): MemoryTransport {
  const sent: Envelope[] = [];
  let handler: ((env: Envelope) => void) | null = null;
  let closeHandler: (() => void) | null = null;
  return {
    sent,
    postMessage: (env) => sent.push(env),
    onmessage: (h) => {
      handler = h;
    },
    onclose: (h) => {
      closeHandler = h;
    },
    close: () => {
      closeHandler?.();
    },
    inject: (env) => handler?.(env),
    triggerClose: () => closeHandler?.(),
  };
}

describe('remoteLiveNative drives the real LiveQuery', () => {
  it('subscribe → initial → emit → dispose → cancel — end-to-end', async () => {
    const t = makeMemoryTransport();
    const d = new RpcDispatcher(t);
    const live = remoteLiveNative(t, d);

    const lq = new LiveQuery<{ id: string; role: string }>(live, 'users', { role: 'admin' });

    // LiveQuery sends a `subscribe` envelope through the bridge.
    await waitForEnvelope(t, isSubscribe);
    const sub = t.sent.find(
      (e): e is Extract<Envelope, { type: 'subscribe' }> => e.type === 'subscribe',
    );
    expect(sub).toBeDefined();

    // Host replies with subscribe-ok + initial snapshot.
    t.inject({
      type: 'response',
      id: (t.sent.find((e) => e.type === 'subscribe') as { id: string }).id,
      ok: true,
      value: {
        subscriptionId: sub!.subscriptionId,
        initialJson: JSON.stringify({ ok: true, value: [{ id: '1', role: 'admin' }] }),
      },
    });

    await eventually(() => {
      expect(lq.value).toEqual([{ id: '1', role: 'admin' }]);
    });

    // Host pushes a subsequent emission.
    t.inject({
      type: 'subscribe-emit',
      subscriptionId: sub!.subscriptionId,
      envelope: JSON.stringify({
        ok: true,
        value: [
          { id: '1', role: 'admin' },
          { id: '2', role: 'admin' },
        ],
      }),
    });
    await eventually(() => {
      expect(lq.value.length).toBe(2);
    });

    // dispose() → bridge sends subscribe-cancel.
    lq.dispose();
    await waitForEnvelope(t, (e) => e.type === 'subscribe-cancel');
    const cancel = t.sent.find((e) => e.type === 'subscribe-cancel');
    expect(cancel).toBeDefined();
  });

  it('forwards optionsJson in the subscribe envelope', async () => {
    const t = makeMemoryTransport();
    const d = new RpcDispatcher(t);
    const live = remoteLiveNative(t, d);
    new LiveQuery<{ id: string }>(
      live,
      'users',
      {},
      JSON.stringify({ sort: { n: 'asc' }, limit: 2 }),
    );
    await waitForEnvelope(t, isSubscribe);
    const sub = t.sent.find(
      (e): e is Extract<Envelope, { type: 'subscribe' }> => e.type === 'subscribe',
    );
    expect(sub?.optionsJson).toBe(JSON.stringify({ sort: { n: 'asc' }, limit: 2 }));
  });

  it('terminal error envelope fails the LiveQuery', async () => {
    const t = makeMemoryTransport();
    const d = new RpcDispatcher(t);
    const live = remoteLiveNative(t, d);
    const lq = new LiveQuery<{ id: string }>(live, 'users', {});

    let received: unknown;
    lq.subscribe(
      () => {},
      (err) => {
        received = err;
      },
    );

    await waitForEnvelope(t, isSubscribe);
    const sub = t.sent.find(
      (e): e is Extract<Envelope, { type: 'subscribe' }> => e.type === 'subscribe',
    )!;
    t.inject({
      type: 'response',
      id: (t.sent.find((e) => e.type === 'subscribe') as { id: string }).id,
      ok: true,
      value: {
        subscriptionId: sub.subscriptionId,
        initialJson: JSON.stringify({ ok: true, value: [] }),
      },
    });
    await lq.ready();

    // Host pushes an error envelope (terminal-error contract).
    t.inject({
      type: 'subscribe-emit',
      subscriptionId: sub.subscriptionId,
      envelope: JSON.stringify({ ok: false, error: '[storage] recompute failed' }),
    });
    await eventually(() => {
      expect(received).toBeDefined();
    });
  });
});

describe('remoteLiveNative when the connection closes', () => {
  it('an open live query gets onError with NookClosedError', async () => {
    const t = makeMemoryTransport();
    const d = new RpcDispatcher(t);
    const live = remoteLiveNative(t, d);
    const lq = new LiveQuery<{ id: string }>(live, 'users', {});
    await waitForEnvelope(t, isSubscribe);
    const sub = t.sent.find(
      (e): e is Extract<Envelope, { type: 'subscribe' }> => e.type === 'subscribe',
    )!;
    t.inject({
      type: 'response',
      id: sub.id,
      ok: true,
      value: { subscriptionId: sub.subscriptionId, initialJson: '{"ok":true,"value":[]}' },
    });
    await lq.ready();
    const errors: unknown[] = [];
    lq.subscribe(
      () => {},
      (e) => errors.push(e),
    );
    t.inject({ type: 'bye', reason: 'host closed' });
    await eventually(() => {
      expect(errors).toHaveLength(1);
    });
    expect(errors[0]).toBeInstanceOf(NookClosedError);
  });

  it('a live query still registering fails with NookClosedError', async () => {
    const t = makeMemoryTransport();
    const d = new RpcDispatcher(t);
    const live = remoteLiveNative(t, d);
    const lq = new LiveQuery<{ id: string }>(live, 'users', {});
    await waitForEnvelope(t, isSubscribe);
    t.triggerClose();
    await expect(lq.ready()).rejects.toBeInstanceOf(NookClosedError);
  });

  it('a registration that times out cancels the subscription on the host', async () => {
    const t = makeMemoryTransport();
    const d = new RpcDispatcher(t, { timeoutMs: 20 });
    const live = remoteLiveNative(t, d);
    const lq = new LiveQuery<{ id: string }>(live, 'users', {});
    await expect(lq.ready()).rejects.toMatchObject({ name: 'NookTimeoutError' });
    const sub = t.sent.find(
      (e): e is Extract<Envelope, { type: 'subscribe' }> => e.type === 'subscribe',
    )!;
    expect(t.sent).toContainEqual({ type: 'subscribe-cancel', subscriptionId: sub.subscriptionId });
  });
});
