import { derived, readable, type Readable } from 'svelte/store';
import type { LiveIdleValue, LiveQuery, NookError, UndoSource, UndoState } from 'nookdb/schema';

/**
 * A readable store of the latest snapshot, with companion stores for the
 * error and readiness of the current query. Until the first snapshot
 * arrives the store holds the query's placeholder (`[]`, `null` or `0`);
 * while the factory returns no query it holds `[]`.
 *
 * @typeParam T - the collection's document type.
 * @typeParam V - the query's value: `T[]` (the default) for `live()`,
 *   `T | null` for `liveOne()`, `number` for `liveCount()`.
 */
export interface LiveStore<T, V = T[]> extends Readable<V> {
  /** The recompute error of the current query, or `null`. */
  readonly error: Readable<NookError | null>;
  /** `true` once the current query has delivered its first snapshot. */
  readonly ready: Readable<boolean>;
}

/**
 * One store or a non-empty array of stores, as accepted by `derived`. The
 * tuple makes TypeScript infer the type of each store in an array literal.
 */
export type DependencyStores =
  // eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents
  Readable<unknown> | [Readable<unknown>, ...Readable<unknown>[]] | readonly Readable<unknown>[];

/** The value(s) of `DependencyStores`, as passed to the factory. */
export type DependencyValues<S> =
  S extends Readable<infer U> ? U : { [K in keyof S]: S[K] extends Readable<infer U> ? U : never };

type QueryOrNone<T, V> = LiveQuery<T, V> | null | undefined;

interface LiveState<V> {
  data: V | [];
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
 *
 * Works with every kind of live query: the store holds the documents of a
 * `live()`, the document or `null` of a `liveOne()`, the number of a
 * `liveCount()`. When the factory can return no query, a `liveOne` or
 * `liveCount` store's type also includes `[]` (the no-query value).
 */
export function liveStore<T, V = T[]>(factory: () => LiveQuery<T, V>): LiveStore<T, V>;
export function liveStore<T, V = T[]>(
  factory: () => QueryOrNone<T, V>,
): LiveStore<T, LiveIdleValue<V>>;
export function liveStore<S extends DependencyStores, T, V = T[]>(
  deps: S,
  factory: (values: DependencyValues<S>) => LiveQuery<T, V>,
): LiveStore<T, V>;
export function liveStore<S extends DependencyStores, T, V = T[]>(
  deps: S,
  factory: (values: DependencyValues<S>) => QueryOrNone<T, V>,
): LiveStore<T, LiveIdleValue<V>>;
export function liveStore<T, V>(
  depsOrFactory: DependencyStores | (() => QueryOrNone<T, V>),
  maybeFactory?: (values: unknown) => QueryOrNone<T, V>,
): LiveStore<T, V | []> {
  const idle: LiveState<V> = { data: [], error: null, ready: false };

  const follow = (
    lq: QueryOrNone<T, V>,
    set: (s: LiveState<V>) => void,
  ): (() => void) | undefined => {
    if (lq === null || lq === undefined) {
      set(idle);
      return undefined;
    }
    let state: LiveState<V> = { data: lq.value, error: null, ready: false };
    set(state);
    const off = lq.subscribe(
      (snapshot: V) => {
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

  let state: Readable<LiveState<V>>;
  if (maybeFactory === undefined) {
    const factory = depsOrFactory as () => QueryOrNone<T, V>;
    state = readable(idle, (set) => follow(factory(), set));
  } else {
    const deps = depsOrFactory as Readable<unknown>;
    // The callback takes `set`, so `derived` hands it the setter and calls
    // the returned cleanup before every rerun and after the last unsubscribe.
    state = derived(
      deps,
      (values: unknown, set: (s: LiveState<V>) => void) => follow(maybeFactory(values), set),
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

/**
 * A readable store of `{ canUndo, canRedo }` for a database handle, with
 * `undo` / `redo` attached. See {@link undoStore}.
 */
export interface UndoStore extends Readable<UndoState> {
  /** Undoes the latest step. Resolves `false` when there was nothing to undo. */
  undo(): Promise<boolean>;
  /** Redoes the latest undone step. Resolves `false` when there was nothing to redo. */
  redo(): Promise<boolean>;
}

/**
 * Wraps the undo history of a database handle (opened with the `undo`
 * option, or a renderer handle from `connectNook`) in a Svelte store of
 * `{ canUndo, canRedo }`. It listens to the handle while it has
 * subscribers.
 */
export function undoStore(db: UndoSource): UndoStore {
  const read = (): UndoState => ({ canUndo: db.canUndo, canRedo: db.canRedo });
  const store = readable<UndoState>(read(), (set) => {
    const off = db.onUndoChange((state) => {
      set({ canUndo: state.canUndo, canRedo: state.canRedo });
    });
    set(read());
    return off;
  });
  return {
    subscribe: store.subscribe,
    undo: () => db.undo(),
    redo: () => db.redo(),
  };
}
