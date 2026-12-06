import { afterEach, describe, it, expect, vi } from 'vitest';
import { cleanup, render, screen, act } from '@testing-library/react';
import { Component, StrictMode, type ReactNode } from 'react';
import { useLive } from '../index.js';
import type { LiveQuery, NookError } from 'nookdb/schema';

/** Minimal LiveQuery-shaped fake (only what useLive consumes). */
function fakeLive(initial: number[]): {
  lq: LiveQuery<number>;
  emit: (v: number[]) => void;
} {
  let next: ((v: number[]) => void) | undefined;
  const lq = {
    value: initial,
    subscribe(n: (v: number[]) => void) {
      next = n;
      n(initial);
      return () => {
        next = undefined;
      };
    },
    dispose: vi.fn<[], void>(),
    [Symbol.asyncIterator]() {
      return {
        next: (): Promise<IteratorResult<number[]>> =>
          Promise.resolve({ value: [], done: true as const }),
      };
    },
  } as unknown as LiveQuery<number>;
  return { lq, emit: (v: number[]) => next?.(v) };
}

/** Extended fake that also captures the onError callback. */
function fakeLiveWithError(initial: number[]): {
  lq: LiveQuery<number>;
  triggerError: (e: NookError) => void;
} {
  let onErrorCb: ((e: NookError) => void) | undefined;
  const lq = {
    value: initial,
    subscribe(_n: (v: number[]) => void, err: (e: NookError) => void) {
      onErrorCb = err;
      return () => {
        onErrorCb = undefined;
      };
    },
    dispose: vi.fn<[], void>(),
    [Symbol.asyncIterator]() {
      return {
        next: (): Promise<IteratorResult<number[]>> =>
          Promise.resolve({ value: [], done: true as const }),
      };
    },
  } as unknown as LiveQuery<number>;
  return {
    lq,
    triggerError: (e: NookError) => {
      onErrorCb?.(e);
    },
  };
}

/** Minimal class error boundary. */
class Boundary extends Component<{ children: ReactNode }, { caught: boolean }> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { caught: false };
  }
  static getDerivedStateFromError(): { caught: boolean } {
    return { caught: true };
  }
  override componentDidCatch(): void {
    // required for React 18 concurrent mode to commit the fallback
  }
  override render(): ReactNode {
    if (this.state.caught) return <div data-testid="err">caught</div>;
    return this.props.children;
  }
}

function List({ make }: { make: () => LiveQuery<number> }): React.ReactElement {
  const data = useLive<number>(make);
  return <div data-testid="n">{data.length}</div>;
}

// Without vitest globals, testing-library does not unmount between tests.
afterEach(cleanup);

describe('useLive', () => {
  it('renders the initial snapshot then re-renders on emit, disposes on unmount', () => {
    const { lq, emit } = fakeLive([1, 2]);
    const { unmount } = render(<List make={() => lq} />);
    expect(screen.getByTestId('n').textContent).toBe('2');
    act(() => emit([1, 2, 3]));
    expect(screen.getByTestId('n').textContent).toBe('3');
    unmount();
    expect(lq.dispose).toHaveBeenCalled();
  });

  it('StrictMode double-mount is safe (dispose idempotent, no leak)', () => {
    const { lq } = fakeLive([]);
    const { unmount } = render(
      <StrictMode>
        <List make={() => lq} />
      </StrictMode>,
    );
    unmount();
    expect(lq.dispose).toHaveBeenCalled();
  });

  it('recompute error rethrows during render so an error boundary catches it', () => {
    // Uses @testing-library/react render (React 18 createRoot — the real production
    // path). With errorRef.current left set (not cleared before throw), React 18's
    // concurrent synchronous error-recovery re-render re-reads the still-set ref,
    // throws again, and commits the nearest error boundary's fallback. If errorRef
    // were cleared by the throwing render the recovery re-render would NOT throw and
    // the boundary would never catch the error.
    const { lq, triggerError } = fakeLiveWithError([1, 2]);
    render(
      <Boundary>
        <List make={() => lq} />
      </Boundary>,
    );
    // Initial render: boundary not triggered, snapshot visible
    expect(screen.getByTestId('n').textContent).toBe('2');
    // Trigger a recompute error from the live query; wrapped in act so React
    // flushes the forceRender state update and the re-render that throws.
    act(() => {
      triggerError(new Error('boom') as unknown as NookError);
    });
    // useLive rethrew; React 18 concurrent recovery re-threw (ref still set);
    // the boundary caught it and shows its fallback.
    expect(screen.getByTestId('err')).toBeDefined();
  });

  it('starts empty and shows data once the first snapshot arrives', () => {
    const { lq, emit } = lazyLive();
    render(<List make={() => lq} />);
    expect(screen.getByTestId('n').textContent).toBe('0');
    act(() => emit([1, 2]));
    expect(screen.getByTestId('n').textContent).toBe('2');
  });

  it('follows every update', () => {
    const { lq, emit } = lazyLive();
    render(<List make={() => lq} />);
    for (const next of [[1], [1, 2], [], [4, 5, 6, 7]]) {
      act(() => emit(next));
      expect(screen.getByTestId('n').textContent).toBe(String(next.length));
    }
  });

  it('a deps change disposes the old query and subscribes to the new one', () => {
    const a = fakeLive([1]);
    const b = fakeLive([1, 2, 3]);
    const make = vi.fn((k: string) => (k === 'a' ? a.lq : b.lq));
    const { rerender } = render(<Keyed k="a" make={make} />);
    expect(screen.getByTestId('n').textContent).toBe('1');
    rerender(<Keyed k="b" make={make} />);
    expect(a.lq.dispose).toHaveBeenCalledTimes(1);
    expect(b.lq.dispose).not.toHaveBeenCalled();
    expect(screen.getByTestId('n').textContent).toBe('3');
    // Updates from the old query no longer reach the component.
    act(() => a.emit([9, 9, 9, 9, 9]));
    expect(screen.getByTestId('n').textContent).toBe('3');
    act(() => b.emit([1]));
    expect(screen.getByTestId('n').textContent).toBe('1');
  });

  it('a rerender with the same deps keeps the same query', () => {
    const a = fakeLive([1]);
    const make = vi.fn(() => a.lq);
    const { rerender } = render(<Keyed k="a" make={make} />);
    // The first render may also call the factory to read the placeholder.
    const calls = make.mock.calls.length;
    rerender(<Keyed k="a" make={make} />);
    expect(make).toHaveBeenCalledTimes(calls);
    expect(a.lq.dispose).not.toHaveBeenCalled();
  });

  it('an error from a query whose deps already changed is not thrown', () => {
    const a = fakeLiveWithError([1]);
    const b = fakeLive([1, 2, 3]);
    const make = (k: string): LiveQuery<number> => (k === 'a' ? a.lq : b.lq);
    const { rerender } = render(
      <Boundary>
        <Keyed k="a" make={make} />
      </Boundary>,
    );
    act(() => {
      a.triggerError(new Error('stale') as unknown as NookError);
      rerender(
        <Boundary>
          <Keyed k="b" make={make} />
        </Boundary>,
      );
    });
    expect(screen.queryByTestId('err')).toBeNull();
    expect(screen.getByTestId('n').textContent).toBe('3');
  });

  it('recovers after an error once the deps change', () => {
    const a = fakeLiveWithError([1]);
    const b = fakeLive([1, 2]);
    const make = (k: string): LiveQuery<number> => (k === 'a' ? a.lq : b.lq);
    const { rerender } = render(<SelfCatching k="a" make={make} />);
    act(() => a.triggerError(new Error('boom') as unknown as NookError));
    expect(screen.getByTestId('err').textContent).toBe('boom');
    rerender(<SelfCatching k="b" make={make} />);
    expect(screen.getByTestId('n').textContent).toBe('2');
  });

  it('unmount unsubscribes as well as disposing', () => {
    const { lq, emit, isSubscribed } = lazyLive();
    const { unmount } = render(<List make={() => lq} />);
    expect(isSubscribed()).toBe(true);
    unmount();
    expect(isSubscribed()).toBe(false);
    expect(lq.dispose).toHaveBeenCalledTimes(1);
    emit([1]); // no state update on an unmounted component
  });
});

/** A fake whose subscribe() does not fire until the first emit (no snapshot yet). */
function lazyLive(): {
  lq: LiveQuery<number>;
  emit: (v: number[]) => void;
  isSubscribed: () => boolean;
} {
  let next: ((v: number[]) => void) | undefined;
  const lq = {
    value: [] as number[],
    subscribe(n: (v: number[]) => void) {
      next = n;
      return () => {
        next = undefined;
      };
    },
    dispose: vi.fn<[], void>(),
  } as unknown as LiveQuery<number>;
  return { lq, emit: (v) => next?.(v), isSubscribed: () => next !== undefined };
}

function Keyed({
  k,
  make,
}: {
  k: string;
  make: (k: string) => LiveQuery<number>;
}): React.ReactElement {
  const data = useLive<number>(() => make(k), [k]);
  return <div data-testid="n">{data.length}</div>;
}

/**
 * Catches the hook's error itself (a boundary would unmount the child) so
 * the same component instance can show the error and then recover when its
 * deps change.
 */
function SelfCatching({
  k,
  make,
}: {
  k: string;
  make: (k: string) => LiveQuery<number>;
}): React.ReactElement {
  let data: number[];
  try {
    // Called on every render; the try only catches what the hook throws.
    // eslint-disable-next-line react-hooks/rules-of-hooks
    data = useLive<number>(() => make(k), [k]);
  } catch (e) {
    return <div data-testid="err">{(e as Error).message}</div>;
  }
  return <div data-testid="n">{data.length}</div>;
}
