import { describe, it, expect, expectTypeOf, vi } from 'vitest';
import { effectScope, type Ref } from 'vue';
import { LiveQuery, type LiveNative } from 'nookdb/schema';
import { useLive } from '../index.js';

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

describe('useLive with a liveCount query', () => {
  it('holds 0 until the first snapshot, then the live count', async () => {
    const n = stub(2);
    const scope = effectScope(true);
    const result = scope.run(() =>
      useLive(() => new LiveQuery<Item, number>(n.native, 'items', {}, undefined, 'count')),
    )!;
    expectTypeOf(result.data).toEqualTypeOf<Readonly<Ref<number>>>();
    expect(result.data.value).toBe(0);
    expect(result.ready.value).toBe(false);
    await vi.waitFor(() => expect(result.data.value).toBe(2));
    expect(result.ready.value).toBe(true);
    n.emit(5);
    expect(result.data.value).toBe(5);
    scope.stop();
  });

  it('types a source that can return no query with the [] no-query value', () => {
    const scope = effectScope(true);
    const result = scope.run(() =>
      useLive((): LiveQuery<Item, Item | null> | null => null),
    )!;
    expectTypeOf(result.data).toEqualTypeOf<Readonly<Ref<Item | null | []>>>();
    expect(result.data.value).toEqual([]);
    scope.stop();
  });
});
