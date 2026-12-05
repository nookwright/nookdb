import { describe, it, expect, vi } from 'vitest';
import { get, writable } from 'svelte/store';
import type { LiveQuery } from 'nookdb/schema';
import { liveStore } from '../index.js';
import { fakeLive, realLive, storageError, stubNative } from './fakes.js';

/** Subscribes and records every value the store delivers. */
function record<V>(store: { subscribe: (run: (v: V) => void) => () => void }): {
  values: V[];
  last: () => V | undefined;
  off: () => void;
} {
  const values: V[] = [];
  const off = store.subscribe((v) => values.push(v));
  return { values, last: () => values[values.length - 1], off };
}

describe('liveStore', () => {
  it('starts nothing until the first subscriber', () => {
    const factory = vi.fn(() => fakeLive([1]).lq);
    liveStore(factory);
    expect(factory).not.toHaveBeenCalled();
  });

  it('starts empty and not ready, then delivers the first snapshot', () => {
    const f = fakeLive();
    const store = liveStore(() => f.lq);
    const data = record(store);
    const ready = record(store.ready);
    expect(data.last()).toEqual([]);
    expect(ready.last()).toBe(false);
    f.emit([1, 2]);
    expect(data.last()).toEqual([1, 2]);
    expect(ready.last()).toBe(true);
  });

  it('follows every update', () => {
    const f = fakeLive([1]);
    const store = liveStore(() => f.lq);
    const data = record(store);
    expect(data.last()).toEqual([1]);
    for (const next of [[1, 2], [], [4, 5, 6]]) {
      f.emit(next);
      expect(data.last()).toEqual(next);
    }
  });

  it('shares one query between subscribers and disposes it on the last unsubscribe', () => {
    const f = fakeLive([1]);
    const factory = vi.fn(() => f.lq);
    const store = liveStore(factory);
    const a = record(store);
    const b = record(store);
    const e = record(store.error);
    expect(factory).toHaveBeenCalledTimes(1);
    a.off();
    b.off();
    expect(f.dispose).not.toHaveBeenCalled();
    e.off();
    expect(f.dispose).toHaveBeenCalledTimes(1);
    expect(f.isSubscribed()).toBe(false);
  });

  it('a new subscriber after a full unsubscribe starts a fresh query', () => {
    const first = fakeLive([1]);
    const second = fakeLive([2, 2]);
    const factory = vi.fn().mockReturnValueOnce(first.lq).mockReturnValueOnce(second.lq);
    const store = liveStore<number>(factory);
    record(store).off();
    expect(first.dispose).toHaveBeenCalledTimes(1);
    expect(get(store)).toEqual([2, 2]);
    expect(second.dispose).toHaveBeenCalledTimes(1); // get() unsubscribes at once
  });

  it('with dependency stores: a change disposes the old query and follows the new one', () => {
    const a = fakeLive([1]);
    const b = fakeLive([1, 2, 3]);
    const key = writable('a');
    const factory = vi.fn((k: string) => (k === 'a' ? a.lq : b.lq));
    const store = liveStore(key, factory);
    const data = record(store);
    expect(data.last()).toEqual([1]);

    key.set('b');
    expect(a.dispose).toHaveBeenCalledTimes(1);
    expect(b.dispose).not.toHaveBeenCalled();
    expect(factory).toHaveBeenLastCalledWith('b');
    expect(data.last()).toEqual([1, 2, 3]);

    a.emit([7, 7, 7, 7]); // the old query no longer reaches the store
    expect(data.last()).toEqual([1, 2, 3]);
    b.emit([5]);
    expect(data.last()).toEqual([5]);
    data.off();
    expect(b.dispose).toHaveBeenCalledTimes(1);
  });

  it('accepts an array of dependency stores', () => {
    const f = fakeLive([1]);
    const role = writable('admin');
    const limit = writable(10);
    const factory = vi.fn((_role: string, _limit: number) => f.lq);
    const store = liveStore([role, limit], ([r, l]) => factory(r, l));
    const data = record(store);
    expect(factory).toHaveBeenLastCalledWith('admin', 10);
    limit.set(20);
    expect(factory).toHaveBeenLastCalledWith('admin', 20);
    data.off();
  });

  it('surfaces a recompute error in the error store and keeps the last data', () => {
    const f = fakeLive([1]);
    const store = liveStore(() => f.lq);
    const data = record(store);
    const error = record(store.error);
    expect(error.last()).toBeNull();
    const err = storageError('disk gone');
    f.fail(err);
    expect(error.last()).toBe(err);
    expect(data.last()).toEqual([1]);
  });

  it('clears the error once a dependency change creates a new query', () => {
    const a = fakeLive([1]);
    const b = fakeLive([1, 2]);
    const key = writable('a');
    const store = liveStore(key, (k) => (k === 'a' ? a.lq : b.lq));
    const data = record(store);
    const error = record(store.error);
    a.fail(storageError('boom'));
    expect(error.last()).not.toBeNull();
    key.set('b');
    expect(error.last()).toBeNull();
    expect(data.last()).toEqual([1, 2]);
  });

  it('a factory that returns null runs no query', () => {
    const f = fakeLive([4]);
    const enabled = writable(false);
    const store = liveStore(enabled, (on) => (on ? f.lq : null));
    const data = record(store);
    const ready = record(store.ready);
    expect(data.last()).toEqual([]);
    enabled.set(true);
    expect(data.last()).toEqual([4]);
    expect(ready.last()).toBe(true);
    enabled.set(false);
    expect(f.dispose).toHaveBeenCalledTimes(1);
    expect(data.last()).toEqual([]);
    expect(ready.last()).toBe(false);
  });

  it('works with a real LiveQuery: initial snapshot, updates, cancel on last unsubscribe', async () => {
    const { native, liveCancel, emit } = stubNative([{ id: 'a' }]);
    let lq: LiveQuery<{ id: string }> | undefined;
    const store = liveStore(() => (lq = realLive<{ id: string }>(native)));
    const data = record(store);
    expect(data.last()).toEqual([]);
    await lq!.ready();
    expect(data.last()).toEqual([{ id: 'a' }]);
    emit({ ok: true, value: [{ id: 'a' }, { id: 'b' }] });
    expect(data.last()).toEqual([{ id: 'a' }, { id: 'b' }]);
    expect(liveCancel).not.toHaveBeenCalled();
    data.off();
    expect(liveCancel).toHaveBeenCalledWith('s1');
  });

  it('surfaces the typed error of a real LiveQuery', async () => {
    const { native, emit } = stubNative([]);
    let lq: LiveQuery<unknown> | undefined;
    const store = liveStore(() => (lq = realLive<unknown>(native)));
    const error = record(store.error);
    await lq!.ready();
    emit({ ok: false, error: '[storage] disk gone' });
    expect(error.last()?.name).toBe('NookStorageError');
    error.off();
  });
});
