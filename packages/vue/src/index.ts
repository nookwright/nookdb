import {
  getCurrentScope,
  onScopeDispose,
  shallowRef,
  toValue,
  watch,
  type MaybeRefOrGetter,
  type Ref,
} from 'vue';
import type { LiveIdleValue, LiveQuery, NookError, UndoSource } from 'nookdb/schema';

/**
 * What `useLive` returns. All three refs are read-only.
 *
 * @typeParam T - the collection's document type.
 * @typeParam V - the query's value: `T[]` (the default) for `live()`,
 *   `T | null` for `liveOne()`, `number` for `liveCount()`.
 */
export interface UseLiveResult<T, V = T[]> {
  /**
   * Latest snapshot. Until the first one arrives it is the query's
   * placeholder (`[]`, `null` or `0`); while the source returns no query it
   * is `[]`.
   */
  data: Readonly<Ref<V>>;
  /** The recompute error of the current query, or `null`. */
  error: Readonly<Ref<NookError | null>>;
  /** `true` once the current query has delivered its first snapshot. */
  ready: Readonly<Ref<boolean>>;
  /** Disposes the query and stops watching `source`. Called automatically when the owning scope is disposed. */
  stop: () => void;
}

/**
 * Follows a `LiveQuery` from a component's `setup` (or any effect scope)
 * and exposes its snapshots as refs.
 *
 * `source` is called reactively: any ref or reactive property it reads is
 * tracked, and when one changes the old query is disposed and `source` runs
 * again. Return `null` or `undefined` to run no query for now (for example
 * while the database is still connecting). The query is disposed when the
 * component unmounts or the scope is disposed.
 *
 * A recompute error ends a query: it lands in `error` while `data` keeps the
 * last snapshot. The error belongs to that query, so it is cleared as soon as
 * a dependency change creates a new one.
 *
 * Works with every kind of live query: `data` holds the documents of a
 * `live()`, the document or `null` of a `liveOne()`, the number of a
 * `liveCount()`. When `source` can return no query, a `liveOne` or
 * `liveCount` result type also includes `[]` (the no-query value).
 */
export function useLive<T, V = T[]>(source: () => LiveQuery<T, V>): UseLiveResult<T, V>;
export function useLive<T, V = T[]>(
  source: () => LiveQuery<T, V> | null | undefined,
): UseLiveResult<T, LiveIdleValue<V>>;
export function useLive<T, V>(
  source: () => LiveQuery<T, V> | null | undefined,
): UseLiveResult<T, V | []> {
  const data = shallowRef<V | []>([]);
  const error = shallowRef<NookError | null>(null);
  const ready = shallowRef(false);

  const stop = watch(
    source,
    (lq, _previous, onCleanup) => {
      error.value = null;
      ready.value = false;
      if (lq === null || lq === undefined) {
        data.value = [];
        return;
      }
      data.value = lq.value;
      const off = lq.subscribe(
        (snapshot: V) => {
          data.value = snapshot;
          ready.value = true;
        },
        (e: NookError) => {
          error.value = e;
        },
      );
      onCleanup(() => {
        off();
        lq.dispose();
      });
    },
    { immediate: true },
  );

  if (getCurrentScope() !== undefined) onScopeDispose(stop);

  return { data, error, ready, stop };
}

/** What `useUndo` returns. The refs are read-only. */
export interface UseUndoResult {
  /** Undoes the latest step. Resolves `false` when there was nothing to undo. */
  undo: () => Promise<boolean>;
  /** Redoes the latest undone step. Resolves `false` when there was nothing to redo. */
  redo: () => Promise<boolean>;
  /** `true` when `undo` has something to undo. */
  canUndo: Readonly<Ref<boolean>>;
  /** `true` when `redo` has something to redo. */
  canRedo: Readonly<Ref<boolean>>;
  /** Stops following the history. Called automatically when the owning scope is disposed. */
  stop: () => void;
}

/**
 * Follows the undo history of a database handle (opened with the `undo`
 * option, or a renderer handle from `connectNook`) from a component's
 * `setup` (or any effect scope): `canUndo` / `canRedo` are refs, `undo` /
 * `redo` call the handle.
 *
 * `db` may be a handle, a ref or a getter; while it is `null` or
 * `undefined` the flags are `false` and `undo` / `redo` resolve `false`.
 */
export function useUndo(db: MaybeRefOrGetter<UndoSource | null | undefined>): UseUndoResult {
  const canUndo = shallowRef(false);
  const canRedo = shallowRef(false);

  const stop = watch(
    () => toValue(db),
    (source, _previous, onCleanup) => {
      canUndo.value = source?.canUndo ?? false;
      canRedo.value = source?.canRedo ?? false;
      if (source === null || source === undefined) return;
      const off = source.onUndoChange((state) => {
        canUndo.value = state.canUndo;
        canRedo.value = state.canRedo;
      });
      // The flags may have moved while the listener was being registered.
      canUndo.value = source.canUndo;
      canRedo.value = source.canRedo;
      onCleanup(off);
    },
    { immediate: true },
  );

  if (getCurrentScope() !== undefined) onScopeDispose(stop);

  const current = (): UndoSource | null | undefined => toValue(db);
  return {
    undo: () => current()?.undo() ?? Promise.resolve(false),
    redo: () => current()?.redo() ?? Promise.resolve(false),
    canUndo,
    canRedo,
    stop,
  };
}
