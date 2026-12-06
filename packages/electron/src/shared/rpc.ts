import { NookClosedError } from 'nookdb/schema';
import type { Envelope, QueryOp, SerializedError, Transport } from './wire.js';
import { mapBridgeError, NookTimeoutError } from './errors.js';

let nextId = 1;
function freshId(): string {
  // Prefix avoids collision with handshake's literal 'hello' correlation id.
  return `r${nextId++}`;
}

type SendResult = { ok: true; value: unknown } | { ok: false; error: SerializedError };

interface PendingSlot {
  resolve: (r: SendResult) => void;
  reject: (e: unknown) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

interface ExpectSlot {
  type: Envelope['type'];
  resolve: (env: Envelope) => void;
  reject: (e: unknown) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/** Default time a call waits for the host before rejecting with `NookTimeoutError`. */
export const DEFAULT_RPC_TIMEOUT_MS = 30_000;

export interface RpcDispatcherOptions {
  /**
   * Milliseconds a call waits for the host's answer. `0` or `Infinity`
   * waits forever. Defaults to {@link DEFAULT_RPC_TIMEOUT_MS}.
   */
  timeoutMs?: number;
}

function closedError(reason?: string): NookClosedError {
  return new NookClosedError(
    reason === undefined
      ? 'the connection to the database host is closed'
      : `the connection to the database host is closed: ${reason}`,
  );
}

/**
 * Owns the per-transport response routing. One `RpcDispatcher` per
 * connection. `send` posts a query/subscribe envelope (replacing its
 * `id` with a fresh unique id) and returns a promise that resolves
 * when the matching `response` arrives, or rejects with
 * `NookTimeoutError` when none arrives in time. When the transport closes
 * or the host says `bye`, every in-flight call rejects with
 * `NookClosedError` and the `onClose` handlers run. `onUnhandled` lets
 * other modules (e.g. `remoteLiveNative`) consume envelopes the
 * dispatcher does not (e.g. `subscribe-emit`).
 */
export class RpcDispatcher {
  readonly #transport: Transport;
  readonly #timeoutMs: number;
  readonly #pending = new Map<string, PendingSlot>();
  // Indexed by the originating envelope's `type` so `hello` is keyed as 'hello'.
  readonly #expecting = new Map<string, ExpectSlot>();
  readonly #unhandled: ((env: Envelope) => void)[] = [];
  readonly #closeHandlers: ((err: NookClosedError) => void)[] = [];
  #closed = false;

  constructor(transport: Transport, options: RpcDispatcherOptions = {}) {
    this.#transport = transport;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    transport.onmessage((env) => this.#dispatch(env));
    transport.onclose(() => this.#onClose());
  }

  /** True once the transport closed or the host said `bye`. */
  get closed(): boolean {
    return this.#closed;
  }

  send(env: Envelope): Promise<SendResult> {
    if (this.#closed) {
      return Promise.reject(closedError());
    }
    if (
      env.type !== 'query' &&
      env.type !== 'subscribe' &&
      env.type !== 'history' &&
      env.type !== 'history-watch' &&
      env.type !== 'tx'
    ) {
      return Promise.reject(new Error(`rpc.send unsupported envelope type: ${env.type}`));
    }
    const what =
      env.type === 'history'
        ? `history ${env.action}`
        : env.type === 'history-watch'
          ? 'history watch'
          : env.type === 'tx'
            ? `transaction ${env.action}`
            : `${env.type} on ${env.collection}`;
    const id = freshId();
    const stamped: Envelope = { ...env, id };
    return new Promise<SendResult>((resolve, reject) => {
      const slot: PendingSlot = { resolve, reject, timer: undefined };
      slot.timer = this.#startTimer(() => {
        if (this.#pending.delete(id)) {
          reject(
            new NookTimeoutError(
              `no answer from the main process within ${String(this.#timeoutMs)} ms (${what})`,
            ),
          );
        }
      });
      this.#pending.set(id, slot);
      this.#transport.postMessage(stamped);
    });
  }

  /**
   * Posts an envelope expecting a specific reply `type`. Correlation id
   * is the originating envelope's `type` (so `hello` is keyed as the
   * literal string 'hello'). If a `response` with `ok:false` arrives
   * with `id` matching that correlation key, it is routed to this slot
   * (the host's handshake-mismatch path uses `id:'hello'`).
   */
  expect(env: Envelope, expectedType: Envelope['type']): Promise<Envelope> {
    if (this.#closed) {
      return Promise.reject(closedError());
    }
    const correlationKey = env.type;
    return new Promise<Envelope>((resolve, reject) => {
      const slot: ExpectSlot = { type: expectedType, resolve, reject, timer: undefined };
      slot.timer = this.#startTimer(() => {
        if (this.#expecting.get(correlationKey) === slot) {
          this.#expecting.delete(correlationKey);
          reject(
            new NookTimeoutError(
              `no answer from the main process within ${String(this.#timeoutMs)} ms (${env.type})`,
            ),
          );
        }
      });
      this.#expecting.set(correlationKey, slot);
      this.#transport.postMessage(env);
    });
  }

  postCancel(env: Envelope): void {
    if (this.#closed) return;
    this.#transport.postMessage(env);
  }

  onUnhandled(handler: (env: Envelope) => void): void {
    this.#unhandled.push(handler);
  }

  /** Runs once when the connection closes, from either side. */
  onClose(handler: (err: NookClosedError) => void): void {
    this.#closeHandlers.push(handler);
  }

  #startTimer(fire: () => void): ReturnType<typeof setTimeout> | undefined {
    if (this.#timeoutMs <= 0 || !Number.isFinite(this.#timeoutMs)) return undefined;
    return setTimeout(fire, this.#timeoutMs);
  }

  #dispatch(env: Envelope): void {
    if (this.#closed) return;
    if (env.type === 'bye') {
      this.#onClose(env.reason);
      // Release the port on this side too; `#onClose` already ran, so the
      // transport's close callback is a no-op.
      this.#transport.close();
      return;
    }
    if (env.type === 'response') {
      // Try matching a pending RPC by id.
      const pending = this.#pending.get(env.id);
      if (pending !== undefined) {
        this.#pending.delete(env.id);
        clearTimeout(pending.timer);
        pending.resolve(env.ok ? { ok: true, value: env.value } : { ok: false, error: env.error });
        return;
      }
      // Try matching a pending expect() — handshake mismatch path uses id:'hello'.
      const exp = this.#expecting.get(env.id);
      if (exp !== undefined) {
        this.#expecting.delete(env.id);
        clearTimeout(exp.timer);
        if (env.ok) {
          exp.reject(new Error(`[protocol] unexpected ok response during ${env.id} expectation`));
        } else {
          exp.reject(mapBridgeError(env.error));
        }
        return;
      }
      // Orphan response — fall through to onUnhandled.
    } else if (env.type === 'hello-ack') {
      const exp = this.#expecting.get('hello');
      if (exp !== undefined && exp.type === 'hello-ack') {
        this.#expecting.delete('hello');
        clearTimeout(exp.timer);
        exp.resolve(env);
        return;
      }
    }
    // Anything we didn't consume goes to onUnhandled (subscribe-emit,
    // orphan messages, etc.).
    for (const h of this.#unhandled) h(env);
  }

  #onClose(reason?: string): void {
    if (this.#closed) return;
    this.#closed = true;
    const err = closedError(reason);
    for (const [, slot] of this.#pending) {
      clearTimeout(slot.timer);
      slot.reject(err);
    }
    this.#pending.clear();
    for (const [, exp] of this.#expecting) {
      clearTimeout(exp.timer);
      exp.reject(err);
    }
    this.#expecting.clear();
    for (const h of this.#closeHandlers.splice(0)) h(err);
  }
}

/**
 * Convenience: send a typed query envelope and unwrap the response.
 * Throws a typed `NookError` on `ok:false`.
 */
export async function rpc<T>(
  d: RpcDispatcher,
  op: QueryOp,
  collection: string,
  argsJson: string,
  optionsJson?: string,
  txId?: string,
): Promise<T> {
  const r = await d.send({
    type: 'query',
    id: '', // replaced by dispatcher
    collection,
    op,
    argsJson,
    optionsJson,
    ...(txId === undefined ? {} : { txId }),
  });
  if (r.ok) return r.value as T;
  throw mapBridgeError(r.error);
}

/** Convenience for the handshake. */
export async function rpcExpect(
  d: RpcDispatcher,
  env: Envelope,
  expectedType: Envelope['type'],
): Promise<Envelope> {
  return d.expect(env, expectedType);
}
