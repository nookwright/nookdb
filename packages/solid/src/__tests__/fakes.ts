import { vi } from 'vitest';
import { LiveQuery, NookStorageError, type LiveNative, type NookError } from 'nookdb/schema';

export interface FakeLive {
  lq: LiveQuery<number>;
  /** Delivers a snapshot to the current subscriber (like a committed write). */
  emit: (v: number[]) => void;
  /** Delivers a terminal recompute error to the current subscriber. */
  fail: (e: NookError) => void;
  isSubscribed: () => boolean;
  dispose: ReturnType<typeof vi.fn<[], void>>;
}

/**
 * A LiveQuery-shaped fake with the same behavior-subject contract as the
 * real one. With `initial`, the first snapshot has already arrived, so
 * `subscribe` replays it at once; without, nothing is delivered until the
 * first `emit`.
 */
export function fakeLive(initial?: number[]): FakeLive {
  let value: number[] = initial ?? [];
  let received = initial !== undefined;
  let next: ((v: number[]) => void) | undefined;
  let onError: ((e: NookError) => void) | undefined;
  const dispose = vi.fn<[], void>(() => {
    next = undefined;
    onError = undefined;
  });
  const lq = {
    get value() {
      return value;
    },
    subscribe(n: (v: number[]) => void, err?: (e: NookError) => void) {
      next = n;
      onError = err;
      if (received) n(value);
      return () => {
        next = undefined;
        onError = undefined;
      };
    },
    dispose,
  } as unknown as LiveQuery<number>;
  return {
    lq,
    emit: (v) => {
      value = v;
      received = true;
      next?.(v);
    },
    fail: (e) => {
      onError?.(e);
      dispose();
    },
    isSubscribed: () => next !== undefined,
    dispose,
  };
}

export function storageError(message: string): NookError {
  return new NookStorageError(message);
}

/** A stub native layer that drives a real `LiveQuery`. */
export function stubNative(initial: unknown[]): {
  native: LiveNative;
  liveCancel: ReturnType<typeof vi.fn<[string], void>>;
  emit: (env: unknown) => void;
} {
  let cb: ((env: string) => void) | undefined;
  const liveCancel = vi.fn<[string], void>();
  const native: LiveNative = {
    live: (_c, _f, _o, onEmit) => {
      cb = onEmit;
      return Promise.resolve({
        subscriptionId: 's1',
        initialJson: JSON.stringify({ ok: true, value: initial }),
      });
    },
    liveCancel,
  };
  return { native, liveCancel, emit: (env) => cb?.(JSON.stringify(env)) };
}

export function realLive<T>(native: LiveNative): LiveQuery<T> {
  return new LiveQuery<T>(native, 'items', {});
}
