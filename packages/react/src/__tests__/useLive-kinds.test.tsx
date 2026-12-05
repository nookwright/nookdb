import { afterEach, describe, it, expect, expectTypeOf, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { LiveQuery, type LiveNative } from 'nookdb/schema';
import { useLive } from '../index.js';

afterEach(cleanup);

interface Item {
  id: string;
}

/** A native whose emissions the test drives; registration resolves when asked. */
function controlledNative(initialValue: unknown) {
  let onEmit: ((env: string) => void) | undefined;
  let resolve: (() => void) | undefined;
  const live = vi.fn(
    (_c: string, _f: string, _o: string | undefined, cb: (env: string) => void) => {
      onEmit = cb;
      return new Promise<{ subscriptionId: string; initialJson: string }>((r) => {
        resolve = () =>
          r({
            subscriptionId: 's1',
            initialJson: JSON.stringify({ ok: true, value: initialValue }),
          });
      });
    },
  );
  const native: LiveNative = { live, liveCancel: vi.fn() };
  return {
    native,
    live,
    resolve: () => resolve?.(),
    emit: (value: unknown) => onEmit?.(JSON.stringify({ ok: true, value })),
  };
}

describe('useLive with non-list queries', () => {
  it('returns a count: 0 before the first snapshot, then the live number', async () => {
    const n = controlledNative(3);
    function Count(): React.ReactElement {
      const count = useLive(
        () => new LiveQuery<Item, number>(n.native, 'items', {}, undefined, 'count'),
      );
      expectTypeOf(count).toEqualTypeOf<number>();
      return <div data-testid="n">{count.toFixed(0)}</div>;
    }
    render(<Count />);
    expect(screen.getByTestId('n').textContent).toBe('0');
    // Reading the placeholder for the first render registered nothing.
    expect(n.live).toHaveBeenCalledTimes(1);
    await act(async () => {
      n.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('n').textContent).toBe('3');
    act(() => n.emit(4));
    expect(screen.getByTestId('n').textContent).toBe('4');
  });

  it('returns a document or null for liveOne', async () => {
    const n = controlledNative({ id: 'a' });
    function One(): React.ReactElement {
      const item = useLive(
        () => new LiveQuery<Item, Item | null>(n.native, 'items', {}, undefined, 'one'),
      );
      expectTypeOf(item).toEqualTypeOf<Item | null>();
      return <div data-testid="one">{item === null ? 'none' : item.id}</div>;
    }
    render(<One />);
    expect(screen.getByTestId('one').textContent).toBe('none');
    await act(async () => {
      n.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('one').textContent).toBe('a');
    act(() => n.emit(null));
    expect(screen.getByTestId('one').textContent).toBe('none');
  });
});
