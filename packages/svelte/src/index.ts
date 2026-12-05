import { derived, readable, type Readable } from 'svelte/store';
import type { LiveQuery, NookError } from 'nookdb/schema';

/**
 * A readable store of the latest snapshot (`[]` until the first one
 * arrives), with companion stores for the error and readiness of the
 * current query.
 */
export interface LiveStore<T> extends Readable<T[]> {
  /** The recompute error of the current query, or `null`. */
  readonly error: Readable<NookError | null>;
  /** `true` once the current query has delivered its first snapshot. */
  readonly ready: Readable<boolean>;
}

/** One store or a non-empty array of stores, as accepted by `derived`. */
export type DependencyStores =
  | Readable<unknown>
  | [Readable<unknown>, ...Readable<unknown>[]]
  | readonly Readable<unknown>[];

/** The value(s) of `DependencyStores`, as passed to the factory. */
export type DependencyValues<S> =
  S extends Readable<infer U> ? U : { [K in keyof S]: S[K] extends Readable<infer U> ? U : never };

type QueryOrNone<T> = LiveQuery<T> | null | undefined;

interface LiveState<T> {
  data: T[];
  error: NookError | null;
  ready: boolean;
}

/**
 * Wraps a `LiveQuery` in a Svelte store.
 *
 * The query is created by `factory` when the store (or its `error` / `ready`
 * companion) gets its first subscriber, shared by every subscriber, and
 * disposed when the last one unsubscribes.
 *
 * Pass dependency stores first to rebuild the query from their values: when
 * one changes, the old query is disposed and `factory` runs again with the
 * new values. The factory may return `null` or `undefined` to run no query
 * for now.
 *
 * A recompute error ends a query: it lands in `error` while the store keeps
 * the last snapshot. The error belongs to that query, so it is cleared as
 * soon as a dependency change creates a new one.
 */
export function liveStore<T>(factory: () => QueryOrNone<T>): LiveStore<T>;
export function liveStore<S extends DependencyStores, T>(
  deps: S,
  factory: (values: DependencyValues<S>) => QueryOrNone<T>,
): LiveStore<T>;
export function liveStore<T>(
  depsOrFactory: DependencyStores | (() => QueryOrNone<T>),
  maybeFactory?: (values: unknown) => QueryOrNone<T>,
): LiveStore<T> {
  const idle: LiveState<T> = { data: [], error: null, ready: false };

  const follow = (lq: QueryOrNone<T>, set: (s: LiveState<T>) => void): (() => void) | undefined => {
    if (lq === null || lq === undefined) {
      set(idle);
      return undefined;
    }
    let state: LiveState<T> = { data: lq.value, error: null, ready: false };
    set(state);
    const off = lq.subscribe(
      (snapshot: T[]) => {
        state = { ...state, data: snapshot, ready: true };
        set(state);
      },
      (e: NookError) => {
        state = { ...state, error: e };
        set(state);
      },
    );
    return () => {
      off();
      lq.dispose();
    };
  };

  let state: Readable<LiveState<T>>;
  if (maybeFactory === undefined) {
    const factory = depsOrFactory as () => QueryOrNone<T>;
    state = readable(idle, (set) => follow(factory(), set));
  } else {
    const deps = depsOrFactory as Readable<unknown>;
    // The callback takes `set`, so `derived` hands it the setter and calls
    // the returned cleanup before every rerun and after the last unsubscribe.
    state = derived(
      deps,
      (values: unknown, set: (s: LiveState<T>) => void) => follow(maybeFactory(values), set),
      idle,
    );
  }

  const data = derived(state, (s) => s.data);
  return {
    subscribe: data.subscribe,
    error: derived(state, (s) => s.error),
    ready: derived(state, (s) => s.ready),
  };
}
