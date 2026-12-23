import { describe, it, expect, vi } from 'vitest';
import { LiveQuery, type LiveNative } from '../live.js';
import { NookError } from '../errors.js';

/**
 * Stub: capture the emit callback so the test can drive emissions.
 *
 * `live` is written as a non-`async` function returning an
 * already-resolved promise (rather than an `async` arrow) purely to
 * satisfy `@typescript-eslint/require-await` — behaviourally identical:
 * `onEmit` is still captured synchronously and the returned promise is
 * already resolved, so the sync-return / async-populate timing the test
 * exercises is unchanged. `liveCancel` is captured into its own const
 * so assertions reference the bound mock (avoids
 * `@typescript-eslint/unbound-method` on a method read off `native`).
 */
function stubNative(initial: unknown[]) {
  let cb: ((env: string) => void) | undefined;
  const liveCancel = vi.fn<(a: string) => void>();
  const native: LiveNative = {
    live: vi.fn((_c: string, _f: string, _o: string | undefined, onEmit: (env: string) => void) => {
      cb = onEmit;
      return Promise.resolve({
        subscriptionId: 's1',
        initialJson: JSON.stringify({ ok: true, value: initial }),
      });
    }),
    liveCancel,
  };
  return { native, liveCancel, emit: (env: unknown) => cb?.(JSON.stringify(env)) };
}

describe('LiveQuery', () => {
  it('subscribe gets the initial snapshot then each emission; .value tracks latest', async () => {
    const { native, emit } = stubNative([{ id: '1' }]);
    const lq = new LiveQuery<{ id: string }>(native, 'u', {});
    const seen: { id: string }[][] = [];
    lq.subscribe((v) => seen.push(v));
    await vi.waitFor(() => expect(seen.length).toBe(1));
    expect(seen[0]).toEqual([{ id: '1' }]);
    emit({ ok: true, value: [{ id: '1' }, { id: '2' }] });
    await vi.waitFor(() => expect(seen.length).toBe(2));
    expect(lq.value).toEqual([{ id: '1' }, { id: '2' }]);
  });

  it('async iterator yields snapshots and break disposes', async () => {
    const { native, liveCancel, emit } = stubNative([]);
    const lq = new LiveQuery<{ id: string }>(native, 'u', {});
    const out: number[] = [];
    const loop = (async () => {
      for await (const snap of lq) {
        out.push(snap.length);
        if (out.length === 2) break;
      }
    })();
    await vi.waitFor(() => expect(out.length).toBe(1)); // initial []
    emit({ ok: true, value: [{ id: 'a' }] });
    await loop;
    expect(out).toEqual([0, 1]);
    expect(liveCancel).toHaveBeenCalledWith('s1');
  });

  it('an error envelope invokes onError and makes for-await throw; query is terminal', async () => {
    const { native, liveCancel, emit } = stubNative([]);
    const lq = new LiveQuery<unknown>(native, 'u', {});
    const onError = vi.fn<(a: NookError) => void>();
    lq.subscribe(() => {}, onError);
    emit({ ok: false, error: '[storage] disk gone' });
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    expect(liveCancel).toHaveBeenCalledExactlyOnceWith('s1');
  });

  it('dispose is idempotent and stops delivery', async () => {
    const { native, emit } = stubNative([{ id: '1' }]);
    const lq = new LiveQuery<{ id: string }>(native, 'u', {});
    const seen: unknown[] = [];
    lq.subscribe((v) => seen.push(v));
    await vi.waitFor(() => expect(seen.length).toBe(1));
    lq.dispose();
    lq.dispose(); // no throw
    emit({ ok: true, value: [{ id: '9' }] });
    await new Promise((r) => setTimeout(r, 20));
    expect(seen.length).toBe(1);
  });

  it('a terminal error rejects a parked for-await loop (does not deadlock); query is terminal', async () => {
    const { native, liveCancel, emit } = stubNative([]);
    const lq = new LiveQuery<{ id: string }>(native, 'u', {});
    const out: number[] = [];
    let caught: unknown;
    let settled = false;
    // No `break`: after the initial [] snapshot the loop re-enters
    // `next()` and parks awaiting the next emission. A terminal error
    // must reject that parked promise (pre-fix: silently abandoned → the
    // `for await` hangs forever).
    const loopPromise = (async () => {
      try {
        for await (const snap of lq) {
          out.push(snap.length);
        }
      } catch (e) {
        caught = e;
      } finally {
        settled = true;
      }
    })();
    // Wait until the loop has consumed the initial snapshot and is parked
    // on the next `next()`.
    await vi.waitFor(() => expect(out).toEqual([0]));
    emit({ ok: false, error: '[storage] gone' });
    // Real timeout discipline: if the loop deadlocks this race resolves
    // to the timeout sentinel and the assertions below fail (test fails,
    // does not hang the suite).
    const timeout = new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 500));
    const result = await Promise.race([loopPromise.then(() => 'settled' as const), timeout]);
    expect(result).toBe('settled');
    expect(settled).toBe(true);
    expect(caught).toBeInstanceOf(Error);
    // Terminal => the core subscription is cancelled.
    await vi.waitFor(() => expect(liveCancel).toHaveBeenCalled());
  });

  it('slow consumer: snapshots emitted faster than consumed are buffered in order', async () => {
    const { native, emit } = stubNative([]);
    const lq = new LiveQuery<{ n: number }>(native, 'u', {});
    const seen: number[][] = [];
    const loop = (async () => {
      for await (const snap of lq) {
        seen.push(snap.map((r) => r.n));
        if (seen.length === 4) break; // initial [] + 3 emissions
        // Yield slowly so the queue must buffer ahead of consumption.
        await new Promise((r) => setTimeout(r, 15));
      }
    })();
    // Drain the initial [] snapshot first so the loop is parked, then
    // burst three emissions with no awaits between them — faster than the
    // 15ms-per-iteration consumer, forcing queue growth.
    await vi.waitFor(() => expect(seen).toEqual([[]]));
    emit({ ok: true, value: [{ n: 1 }] });
    emit({ ok: true, value: [{ n: 2 }] });
    emit({ ok: true, value: [{ n: 3 }] });
    await vi.waitFor(() => expect(seen.length).toBe(4));
    await loop;
    expect(seen).toEqual([[], [1], [2], [3]]);
  });

  it('forwards optionsJson to native.live', async () => {
    const live = vi.fn(() =>
      Promise.resolve({ subscriptionId: 's1', initialJson: '{"ok":true,"value":[]}' }),
    );
    const liveCancel = vi.fn();
    const native = { live, liveCancel } as unknown as LiveNative;
    const optionsJson = JSON.stringify({ sort: [['n', 'asc']], limit: 3 });
    new LiveQuery(native, 'u', { role: 'user' }, optionsJson);
    await new Promise((r) => setTimeout(r, 0));
    expect(live).toHaveBeenCalledWith(
      'u',
      JSON.stringify({ role: 'user' }),
      optionsJson,
      expect.any(Function),
    );
  });
});

describe('LiveQuery.ready()', () => {
  /** A native whose registration resolves only after `delayMs`. */
  function slowNative(initial: unknown[], delayMs: number): LiveNative {
    return {
      live: () =>
        new Promise((resolve) => {
          setTimeout(
            () =>
              resolve({
                subscriptionId: 's1',
                initialJson: JSON.stringify({ ok: true, value: initial }),
              }),
            delayMs,
          );
        }),
      liveCancel: vi.fn<(a: string) => void>(),
    };
  }

  it('resolves only once the initial snapshot has arrived, however slow the registration', async () => {
    const lq = new LiveQuery<{ id: string }>(slowNative([{ id: '1' }], 30), 'u', {});
    await new Promise((r) => setTimeout(r, 0));
    expect(lq.value).toEqual([]); // not there yet: a fixed delay loses this race
    await lq.ready();
    expect(lq.value).toEqual([{ id: '1' }]);
  });

  it('resolves immediately when the snapshot is already in', async () => {
    const { native } = stubNative([{ id: '1' }]);
    const lq = new LiveQuery<{ id: string }>(native, 'u', {});
    await lq.ready();
    await expect(lq.ready()).resolves.toBeUndefined();
  });

  it('rejects with the typed error when registration fails', async () => {
    const native: LiveNative = {
      live: () => Promise.reject(new Error('[schema] unknown collection u')),
      liveCancel: vi.fn<(a: string) => void>(),
    };
    const lq = new LiveQuery(native, 'u', {});
    await expect(lq.ready()).rejects.toMatchObject({ name: 'NookSchemaError' });
  });

  it('resolves when disposed before the snapshot arrives, so nothing waits forever', async () => {
    const lq = new LiveQuery(slowNative([], 30), 'u', {});
    const waiting = lq.ready();
    lq.dispose();
    await expect(waiting).resolves.toBeUndefined();
  });
});

describe('LiveQuery ordering and late subscribers', () => {
  /** A native whose registration resolves only when `resolveInitial` is called. */
  function manualNative(): {
    native: LiveNative;
    emit: (env: unknown) => void;
    resolveInitial: (value: unknown[]) => void;
  } {
    let cb: ((env: string) => void) | undefined;
    let resolve: ((r: { subscriptionId: string; initialJson: string }) => void) | undefined;
    const native: LiveNative = {
      live: (_c, _f, _o, onEmit) => {
        cb = onEmit;
        return new Promise((r) => {
          resolve = r;
        });
      },
      liveCancel: vi.fn<(a: string) => void>(),
    };
    return {
      native,
      emit: (env) => cb?.(JSON.stringify(env)),
      resolveInitial: (value) =>
        resolve?.({ subscriptionId: 's1', initialJson: JSON.stringify({ ok: true, value }) }),
    };
  }

  it('an update that arrives before the initial snapshot is not overwritten by it', async () => {
    const { native, emit, resolveInitial } = manualNative();
    const lq = new LiveQuery<{ id: string }>(native, 'u', {});
    const seen: string[][] = [];
    lq.subscribe((v) => seen.push(v.map((d) => d.id)));
    emit({ ok: true, value: [{ id: '1' }, { id: '2' }] }); // newer
    resolveInitial([{ id: '1' }]); // older
    await lq.ready();
    await vi.waitFor(() => expect(lq.value).toEqual([{ id: '1' }, { id: '2' }]));
    expect(seen).toEqual([['1'], ['1', '2']]);
  });

  it('queued updates are applied in arrival order after the initial snapshot', async () => {
    const { native, emit, resolveInitial } = manualNative();
    const lq = new LiveQuery<{ n: number }>(native, 'u', {});
    const seen: number[] = [];
    lq.subscribe((v) => seen.push(v.length));
    emit({ ok: true, value: [{ n: 1 }] });
    emit({ ok: true, value: [{ n: 1 }, { n: 2 }] });
    resolveInitial([]);
    await vi.waitFor(() => expect(seen).toEqual([0, 1, 2]));
    expect(lq.value).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it('subscribe() on a failed query reports the error immediately', async () => {
    const native: LiveNative = {
      live: () => Promise.reject(new Error('[schema] unknown collection u')),
      liveCancel: vi.fn<(a: string) => void>(),
    };
    const lq = new LiveQuery(native, 'u', {});
    await expect(lq.ready()).rejects.toBeDefined();
    const onError = vi.fn<(a: NookError) => void>();
    const next = vi.fn();
    const off = lq.subscribe(next, onError);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toMatchObject({ name: 'NookSchemaError' });
    expect(next).not.toHaveBeenCalled();
    expect(typeof off).toBe('function');
  });
});

describe('LiveQuery iteration after failure', () => {
  it('for-await on a failed query rejects instead of hanging', async () => {
    const native: LiveNative = {
      live: () => Promise.reject(new Error('[storage] gone')),
      liveCancel: vi.fn<(a: string) => void>(),
    };
    const lq = new LiveQuery(native, 'u', {});
    await expect(lq.ready()).rejects.toBeDefined();
    await expect(lq[Symbol.asyncIterator]().next()).rejects.toMatchObject({
      name: 'NookStorageError',
    });
  });
});

describe('LiveQuery registration errors', () => {
  it('keeps an already-typed NookError (any subclass) as is', async () => {
    class CustomNookError extends NookError {
      override readonly name = 'CustomNookError';
    }
    const thrown = new CustomNookError('nope');
    const native: LiveNative = {
      live: () => Promise.reject(thrown),
      liveCancel: vi.fn<(a: string) => void>(),
    };
    const lq = new LiveQuery(native, 'u', {});
    await expect(lq.ready()).rejects.toBe(thrown);
  });
});

describe('LiveQuery cleanup', () => {
  it('serves concurrent reads in order and ends every pending read on return', async () => {
    const { native, emit, liveCancel } = stubNative([1]);
    const lq = new LiveQuery<number>(native, 'u', {});
    const iter = lq[Symbol.asyncIterator]();
    const other = lq[Symbol.asyncIterator]();
    const reads = [iter.next(), iter.next(), iter.next(), iter.next()];
    emit({ ok: true, value: [2] });
    await lq.ready();
    const done = { done: true, value: undefined };
    await expect(iter.return?.()).resolves.toEqual(done);
    await iter.return?.();
    await expect(Promise.all(reads)).resolves.toEqual([
      { done: false, value: [1] },
      { done: false, value: [2] },
      done,
      done,
    ]);
    await expect(other.next()).resolves.toEqual(done);
    expect(liveCancel).toHaveBeenCalledTimes(1);
  });

  it('discards buffered snapshots on dispose and never replays them to late iterators', async () => {
    const { native } = stubNative([1]);
    const lq = new LiveQuery<number>(native, 'u', {});
    await lq.ready();
    const iter = lq[Symbol.asyncIterator]();
    lq.dispose();
    await expect(iter.next()).resolves.toEqual({ done: true, value: undefined });
    await expect(lq[Symbol.asyncIterator]().next()).resolves.toEqual({
      done: true,
      value: undefined,
    });
    expect(lq.value).toEqual([1]);
  });

  it('ignores a late registration failure after an early return', async () => {
    const lq = new LiveQuery<number>(
      {
        live: () => Promise.reject(new Error('[storage] gone')),
        liveCancel: vi.fn(),
      },
      'u',
      {},
    );
    const ready = lq.ready();
    await lq[Symbol.asyncIterator]().return?.();
    await ready;
    await expect(lq.ready()).resolves.toBeUndefined();
    await expect(lq[Symbol.asyncIterator]().next()).resolves.toMatchObject({ done: true });
  });

  it('cancels exactly once when registration succeeds after return', async () => {
    const { native, emit, liveCancel } = stubNative([1]);
    const lq = new LiveQuery<number>(native, 'u', {});
    const seen = vi.fn();
    lq.subscribe(seen);
    const iter = lq[Symbol.asyncIterator]();
    const pending = iter.next();
    emit({ ok: true, value: [2] });
    await iter.return?.();
    lq.dispose();
    await expect(pending).resolves.toMatchObject({ done: true });
    expect(liveCancel).toHaveBeenCalledExactlyOnceWith('s1');
    expect(seen).not.toHaveBeenCalled();
  });

  it('replays once to listeners and iterators created during delivery', async () => {
    const { native, emit } = stubNative([1]);
    const lq = new LiveQuery<number>(native, 'u', {});
    const seen = vi.fn();
    let iter: AsyncIterator<number[]>;
    const off = lq.subscribe(() => {
      off();
      lq.subscribe(seen);
      iter = lq[Symbol.asyncIterator]();
    });
    await lq.ready();
    emit({ ok: true, value: [2] });
    expect(seen.mock.calls).toEqual([[[1]], [[2]]]);
    await expect(iter!.next()).resolves.toEqual({ done: false, value: [1] });
    await expect(iter!.next()).resolves.toEqual({ done: false, value: [2] });
    lq.dispose();
  });

  it('removes a subscriber if synchronous replay throws before returning an unsubscribe', async () => {
    const { native, emit } = stubNative([]);
    const lq = new LiveQuery<number>(native, 'u', {});
    await lq.ready();
    const next = vi.fn(() => {
      throw new Error('render');
    });
    expect(() => lq.subscribe(next)).toThrow('render');
    emit({ ok: true, value: [1] });
    expect(next).toHaveBeenCalledTimes(1);
    lq.dispose();
  });

  it('keeps delivering snapshots when a subscriber throws during registration or updates', async () => {
    using report = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { native, emit } = stubNative([]);
    const lq = new LiveQuery<number>(native, 'u', {});
    const seen = vi.fn();
    const off = lq.subscribe(() => {
      throw new Error('render');
    });
    lq.subscribe(seen);
    await lq.ready();
    emit({ ok: true, value: [1] });
    off();
    off();
    emit({ ok: true, value: [2] });
    expect(seen.mock.calls).toEqual([[[]], [[1]], [[2]]]);
    expect(report).toHaveBeenCalledTimes(2);
    lq.dispose();
  });

  it('rejects every pending read and cancels once even if error handlers throw or dispose', async () => {
    using report = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { native, emit, liveCancel } = stubNative([]);
    const lq = new LiveQuery<number>(native, 'u', {});
    lq.subscribe(
      () => {},
      () => {
        throw new Error('handler');
      },
    );
    lq.subscribe(
      () => {},
      () => lq.dispose(),
    );
    const onError = vi.fn();
    lq.subscribe(() => {}, onError);
    const iter = lq[Symbol.asyncIterator]();
    await iter.next();
    const reads = Promise.allSettled([iter.next(), iter.next()]);
    emit({ ok: false, error: '[storage] disk gone' });
    expect(liveCancel).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledOnce();
    const error = onError.mock.calls[0]?.[0];
    expect(error).toMatchObject({ name: 'NookStorageError' });
    for (const read of await reads) {
      expect(read).toEqual({ status: 'rejected', reason: error });
    }
    await expect(iter.next()).rejects.toBe(error);
    await expect(lq.ready()).rejects.toBe(error);
  });
});
