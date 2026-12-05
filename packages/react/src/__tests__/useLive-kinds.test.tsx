import { afterEach, describe, it, expect, expectTypeOf, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { LiveQuery, type Collection, type LiveNative, type SearchHit } from 'nookdb/schema';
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
  it('returns typed search hits: [] before the first snapshot, then the results', async () => {
    const n = controlledNative([{ doc: { id: 'a' }, score: 1.5 }]);
    function Results(): React.ReactElement {
      const hits = useLive(
        () =>
          new LiveQuery<Item, SearchHit<Item>[]>(
            n.native,
            'items',
            {},
            JSON.stringify({ query: 'nook*' }),
            'search',
          ),
      );
      expectTypeOf(hits).toEqualTypeOf<SearchHit<Item>[]>();
      return <div data-testid="hits">{hits.map((h) => h.doc.id).join(',')}</div>;
    }
    render(<Results />);
    expect(screen.getByTestId('hits').textContent).toBe('');
    expect(n.live.mock.calls[0]?.[2]).toBe('{"query":"nook*"}');
    await act(async () => {
      n.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('hits').textContent).toBe('a');
    act(() =>
      n.emit([
        { doc: { id: 'b' }, score: 2 },
        { doc: { id: 'a' }, score: 1 },
      ]),
    );
    expect(screen.getByTestId('hits').textContent).toBe('b,a');
  });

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

  it('returns the typed rows of a live aggregate', async () => {
    interface Order {
      id: string;
      status: 'paid' | 'open';
      total: number;
    }
    const n = controlledNative([{ status: 'paid', count: 2, sum: { total: 9 } }]);
    // The shape `db.orders` has; only `liveAggregate` is exercised.
    const orders = {
      liveAggregate: (spec: object) =>
        new LiveQuery(n.native, 'orders', {}, JSON.stringify(spec), 'aggregate'),
    } as unknown as Pick<Collection<Order>, 'liveAggregate'>;
    function Totals(): React.ReactElement {
      const rows = useLive(() =>
        orders.liveAggregate({ groupBy: 'status', count: true, sum: 'total' }),
      );
      expectTypeOf(rows).toEqualTypeOf<
        { status: 'paid' | 'open'; count: number; sum: { total: number } }[]
      >();
      return (
        <div data-testid="rows">
          {rows.map((r) => `${r.status}:${String(r.count)}:${String(r.sum.total)}`).join(',')}
        </div>
      );
    }
    render(<Totals />);
    expect(screen.getByTestId('rows').textContent).toBe('');
    expect((n.live.mock.calls[0] as unknown[] | undefined)?.[4]).toBe('aggregate');
    await act(async () => {
      n.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('rows').textContent).toBe('paid:2:9');
    act(() => n.emit([{ status: 'paid', count: 3, sum: { total: 12 } }]));
    expect(screen.getByTestId('rows').textContent).toBe('paid:3:12');
  });
});
