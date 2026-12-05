import { createComputed, createSignal, onCleanup, untrack, type Accessor } from 'solid-js';
import type { LiveQuery, NookError } from 'nookdb/schema';

/** The error and readiness of the current query. */
export interface LiveStatus {
  /** The recompute error of the current query, or `null`. */
  error: Accessor<NookError | null>;
  /** `true` once the current query has delivered its first snapshot. */
  ready: Accessor<boolean>;
}

/** What `createLive` returns: the snapshot accessor and the query's status. */
export type LiveResult<T> = [data: Accessor<T[]>, status: LiveStatus];

/**
 * Follows a `LiveQuery` for the lifetime of the current owner (a component
 * or `createRoot`) and exposes its snapshots as a signal.
 *
 * `factory` runs in a tracking scope: when a signal it reads changes, the
 * old query is disposed and `factory` runs again. Only the factory is
 * tracked; reading the query and subscribing to it are not. Return `null`
 * or `undefined` to run no query for now (for example while the database is
 * still connecting). The query is disposed when the owner is cleaned up.
 *
 * `data()` is `[]` until the first snapshot arrives. A recompute error ends
 * a query: it lands in `error()` while `data()` keeps the last snapshot. The
 * error belongs to that query, so it is cleared as soon as a dependency
 * change creates a new one.
 */
export function createLive<T>(factory: () => LiveQuery<T> | null | undefined): LiveResult<T> {
  const [data, setData] = createSignal<T[]>([]);
  const [error, setError] = createSignal<NookError | null>(null);
  const [ready, setReady] = createSignal(false);

  createComputed(() => {
    const lq = factory();
    const stop = untrack(() => {
      setError(null);
      setReady(false);
      if (lq === null || lq === undefined) {
        setData([]);
        return undefined;
      }
      setData(lq.value);
      const off = lq.subscribe(
        (snapshot: T[]) => {
          setData(snapshot);
          setReady(true);
        },
        (e: NookError) => {
          setError(e);
        },
      );
      return () => {
        off();
        lq.dispose();
      };
    });
    if (stop !== undefined) onCleanup(stop);
  });

  return [data, { error, ready }];
}
