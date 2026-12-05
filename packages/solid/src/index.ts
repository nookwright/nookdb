import { createComputed, createSignal, onCleanup, untrack, type Accessor } from 'solid-js';
import type { LiveIdleValue, LiveQuery, NookError, UndoSource } from 'nookdb/schema';

/** The error and readiness of the current query. */
export interface LiveStatus {
  /** The recompute error of the current query, or `null`. */
  error: Accessor<NookError | null>;
  /** `true` once the current query has delivered its first snapshot. */
  ready: Accessor<boolean>;
}

/**
 * What `createLive` returns: the snapshot accessor and the query's status.
 *
 * @typeParam T - the collection's document type.
 * @typeParam V - the query's value: `T[]` (the default) for `live()`,
 *   `T | null` for `liveOne()`, `number` for `liveCount()`.
 */
export type LiveResult<T, V = T[]> = [data: Accessor<V>, status: LiveStatus];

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
 * Until the first snapshot arrives `data()` is the query's placeholder
 * (`[]`, `null` or `0`); while the factory returns no query it is `[]`. A
 * recompute error ends a query: it lands in `error()` while `data()` keeps
 * the last snapshot. The error belongs to that query, so it is cleared as
 * soon as a dependency change creates a new one.
 *
 * Works with every kind of live query: `data()` is the documents of a
 * `live()`, the document or `null` of a `liveOne()`, the number of a
 * `liveCount()`. When the factory can return no query, a `liveOne` or
 * `liveCount` result type also includes `[]` (the no-query value).
 */
export function createLive<T, V = T[]>(factory: () => LiveQuery<T, V>): LiveResult<T, V>;
export function createLive<T, V = T[]>(
  factory: () => LiveQuery<T, V> | null | undefined,
): LiveResult<T, LiveIdleValue<V>>;
export function createLive<T, V>(
  factory: () => LiveQuery<T, V> | null | undefined,
): LiveResult<T, V | []> {
  const [data, setData] = createSignal<V | []>([]);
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
      setData(() => lq.value);
      const off = lq.subscribe(
        (snapshot: V) => {
          setData(() => snapshot);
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

/** What `createUndo` returns. */
export interface UndoResult {
  /** Undoes the latest step. Resolves `false` when there was nothing to undo. */
  undo: () => Promise<boolean>;
  /** Redoes the latest undone step. Resolves `false` when there was nothing to redo. */
  redo: () => Promise<boolean>;
  /** `true` when `undo` has something to undo. */
  canUndo: Accessor<boolean>;
  /** `true` when `redo` has something to redo. */
  canRedo: Accessor<boolean>;
}

/**
 * Follows the undo history of a database handle (opened with the `undo`
 * option, or a renderer handle from `connectNook`) for the lifetime of the
 * current owner, exposing `canUndo` / `canRedo` as signals.
 */
export function createUndo(db: UndoSource): UndoResult {
  const [canUndo, setCanUndo] = createSignal(db.canUndo);
  const [canRedo, setCanRedo] = createSignal(db.canRedo);
  const off = db.onUndoChange((state) => {
    setCanUndo(state.canUndo);
    setCanRedo(state.canRedo);
  });
  setCanUndo(db.canUndo);
  setCanRedo(db.canRedo);
  onCleanup(off);
  return {
    undo: () => db.undo(),
    redo: () => db.redo(),
    canUndo,
    canRedo,
  };
}
