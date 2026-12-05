import { useEffect, useRef, useState, type DependencyList } from 'react';
import type { LiveQuery, NookError } from 'nookdb/schema';

function sameDeps(a: DependencyList, b: DependencyList): boolean {
  return a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
}

/**
 * Subscribes to a `LiveQuery` for the component's lifetime and returns the
 * latest snapshot (`[]` until the first one arrives).
 *
 * The query is created from `factory` once per `deps` change (compared like
 * `useEffect` deps) and disposed on unmount and before it is recreated. A
 * recompute error is rethrown during render so a React error boundary can
 * catch it. The error belongs to the deps it happened under: once the deps
 * change, the hook stops throwing it and follows the new query.
 */
export function useLive<T>(factory: () => LiveQuery<T>, deps: DependencyList = []): T[] {
  const [snapshot, setSnapshot] = useState<T[]>(() => []);
  const errorRef = useRef<{ error: NookError; deps: DependencyList } | undefined>(undefined);
  const [, forceRender] = useState(0);

  useEffect(() => {
    const lq = factory();
    setSnapshot(lq.value);
    const off = lq.subscribe(
      (v: T[]) => setSnapshot(v),
      (e: NookError) => {
        errorRef.current = { error: e, deps };
        forceRender((n) => n + 1);
      },
    );
    return () => {
      off();
      lq.dispose();
    };
    // The caller owns `deps`, as with useMemo/useEffect; `factory` is
    // expected to change on every render and is deliberately not a dep.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  const failure = errorRef.current;
  if (failure !== undefined) {
    if (sameDeps(failure.deps, deps)) throw failure.error;
    errorRef.current = undefined;
  }
  return snapshot;
}
