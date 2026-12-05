import { describe, it, expect, expectTypeOf, vi } from 'vitest';
import { get } from 'svelte/store';
import { LiveQuery, type LiveNative } from 'nookdb/schema';
import { liveStore, type LiveStore } from '../index.js';

interface Item {
  id: string;
}

/** A native that answers with `initialValue` and lets the test emit more. */
function stub(initialValue: unknown): { native: LiveNative; emit: (value: unknown) => void } {
  let onEmit: ((env: string) => void) | undefined;
  return {
    native: {
      live: (_c, _f, _o, cb) => {
        onEmit = cb;
        return Promise.resolve({
          subscriptionId: 's1',
          initialJson: JSON.stringify({ ok: true, value: initialValue }),
        });
      },
      liveCancel: vi.fn(),
    },
    emit: (value) => onEmit?.(JSON.stringify({ ok: true, value })),
  };
}

describe('liveStore with a liveCount query', () => {
  it('holds 0 until the first snapshot, then the live count', async () => {
    const n = stub(3);
    const store = liveStore(
      () => new LiveQuery<Item, number>(n.native, 'items', {}, undefined, 'count'),
    );
    expectTypeOf(store).toEqualTypeOf<LiveStore<Item, number>>();
    const values: number[] = [];
    const off = store.subscribe((v) => values.push(v));
    expect(values).toEqual([0]);
    await vi.waitFor(() => expect(values.at(-1)).toBe(3));
    expect(get(store.ready)).toBe(true);
    n.emit(1);
    expect(values.at(-1)).toBe(1);
    off();
  });

  it('types a factory that can return no query with the [] no-query value', () => {
    const store = liveStore((): LiveQuery<Item, number> | undefined => undefined);
    expectTypeOf(store).toEqualTypeOf<LiveStore<Item, number | []>>();
    expect(get(store)).toEqual([]);
  });
});
