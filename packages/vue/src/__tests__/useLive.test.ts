import { describe, it, expect, vi } from 'vitest';
import { createApp, defineComponent, effectScope, h, nextTick, ref } from 'vue';
import type { LiveQuery } from 'nookdb/schema';
import { useLive, type UseLiveResult } from '../index.js';
import { fakeLive, realLive, storageError, stubNative } from './fakes.js';

/** Runs `useLive` inside a detached effect scope, like a component's setup. */
function inScope<T>(fn: () => UseLiveResult<T>): { result: UseLiveResult<T>; stop: () => void } {
  const scope = effectScope(true);
  const result = scope.run(fn)!;
  return { result, stop: () => scope.stop() };
}

describe('useLive', () => {
  it('starts empty and not ready, then holds the first snapshot', () => {
    const f = fakeLive();
    const { result } = inScope(() => useLive(() => f.lq));
    expect(result.data.value).toEqual([]);
    expect(result.ready.value).toBe(false);
    expect(result.error.value).toBeNull();
    f.emit([1, 2]);
    expect(result.data.value).toEqual([1, 2]);
    expect(result.ready.value).toBe(true);
  });

  it('picks up a snapshot that already arrived, then follows every update', () => {
    const f = fakeLive([1]);
    const { result } = inScope(() => useLive(() => f.lq));
    expect(result.data.value).toEqual([1]);
    expect(result.ready.value).toBe(true);
    for (const next of [[1, 2], [], [4, 5, 6]]) {
      f.emit(next);
      expect(result.data.value).toEqual(next);
    }
  });

  it('unsubscribes and disposes the query when the scope is disposed', () => {
    const f = fakeLive([1]);
    const { result, stop } = inScope(() => useLive(() => f.lq));
    expect(f.isSubscribed()).toBe(true);
    stop();
    expect(f.dispose).toHaveBeenCalledTimes(1);
    expect(f.isSubscribed()).toBe(false);
    f.emit([9, 9]);
    expect(result.data.value).toEqual([1]);
  });

  it('a reactive dependency change disposes the old query and follows the new one', async () => {
    const a = fakeLive([1]);
    const b = fakeLive([1, 2, 3]);
    const key = ref('a');
    const make = vi.fn((k: string) => (k === 'a' ? a.lq : b.lq));
    const { result } = inScope(() => useLive(() => make(key.value)));
    expect(result.data.value).toEqual([1]);

    key.value = 'b';
    await nextTick();
    expect(a.dispose).toHaveBeenCalledTimes(1);
    expect(b.dispose).not.toHaveBeenCalled();
    expect(make).toHaveBeenCalledTimes(2);
    expect(result.data.value).toEqual([1, 2, 3]);

    a.emit([7, 7, 7, 7]); // the old query no longer reaches the ref
    expect(result.data.value).toEqual([1, 2, 3]);
    b.emit([5]);
    expect(result.data.value).toEqual([5]);
  });

  it('a new query that has no snapshot yet resets data and ready', async () => {
    const a = fakeLive([1, 2]);
    const b = fakeLive();
    const key = ref('a');
    const { result } = inScope(() => useLive(() => (key.value === 'a' ? a.lq : b.lq)));
    expect(result.ready.value).toBe(true);
    key.value = 'b';
    await nextTick();
    expect(result.data.value).toEqual([]);
    expect(result.ready.value).toBe(false);
    b.emit([3]);
    expect(result.ready.value).toBe(true);
  });

  it('surfaces a recompute error and keeps the last data', () => {
    const f = fakeLive([1]);
    const { result } = inScope(() => useLive(() => f.lq));
    const err = storageError('disk gone');
    f.fail(err);
    expect(result.error.value).toBe(err);
    expect(result.data.value).toEqual([1]);
  });

  it('clears the error once a dependency change creates a new query', async () => {
    const a = fakeLive([1]);
    const b = fakeLive([1, 2]);
    const key = ref('a');
    const { result } = inScope(() => useLive(() => (key.value === 'a' ? a.lq : b.lq)));
    a.fail(storageError('boom'));
    expect(result.error.value).not.toBeNull();
    key.value = 'b';
    await nextTick();
    expect(result.error.value).toBeNull();
    expect(result.data.value).toEqual([1, 2]);
  });

  it('a source that returns null runs no query until it returns one', async () => {
    const f = fakeLive([4]);
    const enabled = ref(false);
    const { result } = inScope(() => useLive(() => (enabled.value ? f.lq : null)));
    expect(result.data.value).toEqual([]);
    expect(result.ready.value).toBe(false);
    enabled.value = true;
    await nextTick();
    expect(result.data.value).toEqual([4]);
    enabled.value = false;
    await nextTick();
    expect(f.dispose).toHaveBeenCalledTimes(1);
    expect(result.data.value).toEqual([]);
    expect(result.ready.value).toBe(false);
  });

  it('stop() disposes early, also outside any scope', () => {
    const f = fakeLive([1]);
    const result = useLive(() => f.lq);
    result.stop();
    expect(f.dispose).toHaveBeenCalledTimes(1);
    expect(f.isSubscribed()).toBe(false);
  });

  it('in a component: renders the snapshot, re-renders on change, disposes on unmount', async () => {
    const f = fakeLive([1, 2]);
    const List = defineComponent({
      setup() {
        const { data } = useLive<number>(() => f.lq);
        return () => h('span', String(data.value.length));
      },
    });
    const el = document.createElement('div');
    const app = createApp(List);
    app.mount(el);
    expect(el.textContent).toBe('2');
    f.emit([1, 2, 3]);
    await nextTick();
    expect(el.textContent).toBe('3');
    app.unmount();
    expect(f.dispose).toHaveBeenCalledTimes(1);
  });

  it('works with a real LiveQuery: initial snapshot, updates, cancel on dispose', async () => {
    const { native, liveCancel, emit } = stubNative([{ id: 'a' }]);
    let lq: LiveQuery<{ id: string }> | undefined;
    const { result, stop } = inScope(() => useLive(() => (lq = realLive<{ id: string }>(native))));
    expect(result.data.value).toEqual([]);
    await lq!.ready();
    expect(result.ready.value).toBe(true);
    expect(result.data.value).toEqual([{ id: 'a' }]);
    emit({ ok: true, value: [{ id: 'a' }, { id: 'b' }] });
    expect(result.data.value).toEqual([{ id: 'a' }, { id: 'b' }]);
    expect(liveCancel).not.toHaveBeenCalled();
    stop();
    expect(liveCancel).toHaveBeenCalledWith('s1');
  });

  it('surfaces the typed error of a real LiveQuery', async () => {
    const { native, emit } = stubNative([]);
    let lq: LiveQuery<unknown> | undefined;
    const { result } = inScope(() => useLive(() => (lq = realLive<unknown>(native))));
    await lq!.ready();
    emit({ ok: false, error: '[storage] disk gone' });
    expect(result.error.value?.name).toBe('NookStorageError');
    expect(result.error.value?.message).toContain('disk gone');
  });
});
