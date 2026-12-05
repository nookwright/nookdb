import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type DependencyList,
} from 'react';
import {
  livePlaceholder,
  type LiveQuery,
  type NookError,
  type UndoSource,
  type UndoState,
} from 'nookdb/schema';

function sameDeps(a: DependencyList, b: DependencyList): boolean {
  return a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
}

/**
 * Subscribes to a `LiveQuery` for the component's lifetime and returns the
 * latest snapshot: the documents of a `live()` query, the document or
 * `null` of a `liveOne()`, the number of a `liveCount()`. Until the first
 * snapshot arrives it returns the query's placeholder (`[]`, `null` or
 * `0`).
 *
 * The query is created from `factory` once per `deps` change (compared like
 * `useEffect` deps) and disposed on unmount and before it is recreated. A
 * recompute error is rethrown during render so a React error boundary can
 * catch it. The error belongs to the deps it happened under: once the deps
 * change, the hook stops throwing it and follows the new query.
 */
export function useLive<T, V = T[]>(
  factory: () => LiveQuery<T, V>,
  deps: DependencyList = [],
): V {
  // The query itself is created in the effect; the first render only needs
  // its placeholder, which `livePlaceholder` reads without registering.
  const [snapshot, setSnapshot] = useState<V>(() => livePlaceholder(factory));
  const errorRef = useRef<{ error: NookError; deps: DependencyList } | undefined>(undefined);
  const [, forceRender] = useState(0);

  useEffect(() => {
    const lq = factory();
    setSnapshot(lq.value);
    const off = lq.subscribe(
      (v: V) => setSnapshot(() => v),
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

/** What `useUndo` returns. */
export interface UseUndoResult {
  /** Undoes the latest step. Resolves `false` when there was nothing to undo. */
  undo: () => Promise<boolean>;
  /** Redoes the latest undone step. Resolves `false` when there was nothing to redo. */
  redo: () => Promise<boolean>;
  /** `true` when `undo` has something to undo. */
  canUndo: boolean;
  /** `true` when `redo` has something to redo. */
  canRedo: boolean;
}

const noUndoChange = (): (() => void) => () => {};

/**
 * Follows the undo history of a database handle (opened with the `undo`
 * option, or a renderer handle from `connectNook`): re-renders when
 * `canUndo` / `canRedo` change and returns stable `undo` / `redo`
 * functions, for undo buttons and keyboard shortcuts.
 *
 * Pass `null` or `undefined` while the database is not open yet: the flags
 * are `false` and `undo` / `redo` resolve `false`.
 */
export function useUndo(db: UndoSource | null | undefined): UseUndoResult {
  const subscribe = useCallback(
    (onChange: () => void) =>
      db === null || db === undefined
        ? noUndoChange()
        : db.onUndoChange((_state: UndoState) => {
            onChange();
          }),
    [db],
  );
  const canUndo = useSyncExternalStore(subscribe, () => db?.canUndo ?? false);
  const canRedo = useSyncExternalStore(subscribe, () => db?.canRedo ?? false);
  const undo = useCallback(() => (db ? db.undo() : Promise.resolve(false)), [db]);
  const redo = useCallback(() => (db ? db.redo() : Promise.resolve(false)), [db]);
  return { undo, redo, canUndo, canRedo };
}
