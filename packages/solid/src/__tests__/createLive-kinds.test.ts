import { describe, it, expect, expectTypeOf, vi } from 'vitest';
import { createRoot, type Accessor } from 'solid-js';
import { LiveQuery, type LiveNative } from 'nookdb/schema';
import { createLive } from '../index.js';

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

describe('createLive with a liveOne query', () => {
  it('holds null until the first snapshot, then the document, then null again', async () => {
    const n = stub({ id: 'a' });
    const { result, dispose } = createRoot((d) => ({
      result: createLive(
        () => new LiveQuery<Item, Item | null>(n.native, 'items', {}, undefined, 'one'),
      ),
      dispose: d,
    }));
    const [data, { ready }] = result;
    expectTypeOf(data).toEqualTypeOf<Accessor<Item | null>>();
    expect(data()).toBeNull();
    expect(ready()).toBe(false);
    await vi.waitFor(() => expect(data()).toEqual({ id: 'a' }));
    expect(ready()).toBe(true);
    n.emit(null);
    expect(data()).toBeNull();
    dispose();
  });

  it('types a factory that can return no query with the [] no-query value', () => {
    const { result, dispose } = createRoot((d) => ({
      result: createLive((): LiveQuery<Item, Item | null> | null => null),
      dispose: d,
    }));
    expectTypeOf(result[0]).toEqualTypeOf<Accessor<Item | null | []>>();
    expect(result[0]()).toEqual([]);
    dispose();
  });
});
