import { getCurrentScope, onScopeDispose, shallowRef, watch, type Ref } from 'vue';
import type { LiveIdleValue, LiveQuery, NookError } from 'nookdb/schema';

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
