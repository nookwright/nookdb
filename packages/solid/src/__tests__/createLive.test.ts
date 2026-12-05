import { describe, it, expect, vi } from 'vitest';
import { createEffect, createRoot, createSignal } from 'solid-js';
import type { LiveQuery } from 'nookdb/schema';
import { createLive, type LiveResult } from '../index.js';
import { fakeLive, realLive, storageError, stubNative } from './fakes.js';

/** Runs `createLive` under a fresh reactive root, like a component body. */
function inRoot<T>(fn: () => LiveResult<T>): { result: LiveResult<T>; dispose: () => void } {
  return createRoot((dispose) => ({ result: fn(), dispose }));
}

describe('createLive', () => {
  it('starts empty and not ready, then holds the first snapshot', () => {
    const f = fakeLive();
    const { result } = inRoot(() => createLive(() => f.lq));
    const [data, { error, ready }] = result;
    expect(data()).toEqual([]);
    expect(ready()).toBe(false);
    expect(error()).toBeNull();
    f.emit([1, 2]);
    expect(data()).toEqual([1, 2]);
    expect(ready()).toBe(true);
  });

  it('picks up a snapshot that already arrived, then follows every update', () => {
    const f = fakeLive([1]);
    const { result } = inRoot(() => createLive(() => f.lq));
    const [data, { ready }] = result;
    expect(data()).toEqual([1]);
    expect(ready()).toBe(true);
    for (const next of [[1, 2], [], [4, 5, 6]]) {
      f.emit(next);
      expect(data()).toEqual(next);
    }
  });

  it('notifies dependent computations on every snapshot', () => {
    const f = fakeLive([1]);
    const seen: number[] = [];
    const { dispose } = createRoot((d) => {
      const [data] = createLive(() => f.lq);
      createEffect(() => seen.push(data().length));
      return { dispose: d };
    });
    f.emit([1, 2]);
    f.emit([1, 2, 3]);
    expect(seen).toEqual([1, 2, 3]);
    dispose();
  });

  it('unsubscribes and disposes the query when the owner is cleaned up', () => {
    const f = fakeLive([1]);
    const { result, dispose } = inRoot(() => createLive(() => f.lq));
    expect(f.isSubscribed()).toBe(true);
    dispose();
    expect(f.dispose).toHaveBeenCalledTimes(1);
    expect(f.isSubscribed()).toBe(false);
    f.emit([9, 9]);
    expect(result[0]()).toEqual([1]);
  });

  it('a signal read in the factory: a change disposes the old query and follows the new one', () => {
    const a = fakeLive([1]);
    const b = fakeLive([1, 2, 3]);
    const [key, setKey] = createSignal('a');
    const make = vi.fn((k: string) => (k === 'a' ? a.lq : b.lq));
    const { result, dispose } = inRoot(() => createLive(() => make(key())));
    const [data] = result;
    expect(data()).toEqual([1]);

    setKey('b');
    expect(a.dispose).toHaveBeenCalledTimes(1);
    expect(b.dispose).not.toHaveBeenCalled();
    expect(make).toHaveBeenCalledTimes(2);
    expect(data()).toEqual([1, 2, 3]);

    a.emit([7, 7, 7, 7]); // the old query no longer reaches the signal
    expect(data()).toEqual([1, 2, 3]);
    b.emit([5]);
    expect(data()).toEqual([5]);
    dispose();
    expect(b.dispose).toHaveBeenCalledTimes(1);
  });

  it('signals read while subscribing are not tracked', () => {
    const [other, setOther] = createSignal(0);
    const f = fakeLive([1]);
    // A query whose `value` and `subscribe` read a signal: only what the
    // factory itself reads may make the query depend on it.
    const reading = {
      get value() {
        other();
        return f.lq.value;
      },
      subscribe: (...args: Parameters<LiveQuery<number>['subscribe']>) => {
        other();
        return f.lq.subscribe(...args);
      },
      dispose: () => f.lq.dispose(),
    } as unknown as LiveQuery<number>;
    const factory = vi.fn(() => reading);
    const { dispose } = inRoot(() => createLive(factory));
    setOther(1);
    expect(factory).toHaveBeenCalledTimes(1);
    dispose();
  });

  it('surfaces a recompute error and keeps the last data', () => {
    const f = fakeLive([1]);
    const { result } = inRoot(() => createLive(() => f.lq));
    const [data, { error }] = result;
    const err = storageError('disk gone');
    f.fail(err);
    expect(error()).toBe(err);
    expect(data()).toEqual([1]);
  });

  it('clears the error once a dependency change creates a new query', () => {
    const a = fakeLive([1]);
    const b = fakeLive([1, 2]);
    const [key, setKey] = createSignal('a');
    const { result } = inRoot(() => createLive(() => (key() === 'a' ? a.lq : b.lq)));
    const [data, { error }] = result;
    a.fail(storageError('boom'));
    expect(error()).not.toBeNull();
    setKey('b');
    expect(error()).toBeNull();
    expect(data()).toEqual([1, 2]);
  });

  it('a factory that returns null runs no query until it returns one', () => {
    const f = fakeLive([4]);
    const [enabled, setEnabled] = createSignal(false);
    const { result } = inRoot(() => createLive(() => (enabled() ? f.lq : null)));
    const [data, { ready }] = result;
    expect(data()).toEqual([]);
    setEnabled(true);
    expect(data()).toEqual([4]);
    expect(ready()).toBe(true);
    setEnabled(false);
    expect(f.dispose).toHaveBeenCalledTimes(1);
    expect(data()).toEqual([]);
    expect(ready()).toBe(false);
  });

  it('works with a real LiveQuery: initial snapshot, updates, cancel on cleanup', async () => {
    const { native, liveCancel, emit } = stubNative([{ id: 'a' }]);
    let lq: LiveQuery<{ id: string }> | undefined;
    const { result, dispose } = inRoot(() =>
      createLive(() => (lq = realLive<{ id: string }>(native))),
    );
    const [data, { ready }] = result;
    expect(data()).toEqual([]);
    await lq!.ready();
    expect(ready()).toBe(true);
    expect(data()).toEqual([{ id: 'a' }]);
    emit({ ok: true, value: [{ id: 'a' }, { id: 'b' }] });
    expect(data()).toEqual([{ id: 'a' }, { id: 'b' }]);
    expect(liveCancel).not.toHaveBeenCalled();
    dispose();
    expect(liveCancel).toHaveBeenCalledWith('s1');
  });

  it('surfaces the typed error of a real LiveQuery', async () => {
    const { native, emit } = stubNative([]);
    let lq: LiveQuery<unknown> | undefined;
    const { result, dispose } = inRoot(() => createLive(() => (lq = realLive<unknown>(native))));
    await lq!.ready();
    emit({ ok: false, error: '[storage] disk gone' });
    expect(result[1].error()?.name).toBe('NookStorageError');
    dispose();
  });
});
