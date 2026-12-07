/**
 * Change log, change stream and undo/redo on a database handle.
 *
 * The members built here (`changes`, `changeLog`, `undo`, `redo`, `canUndo`,
 * `canRedo`, `onUndoChange`, `clearUndo`) sit on top of a small
 * {@link HistoryBackend}: the native binding in the main process, or the
 * Electron bridge in a renderer. The logic (cursor-based streaming, conflict
 * errors, undo state notifications) is shared, so both behave the same.
 *
 * Browser-safe: no Node built-ins, no binding import.
 */

import { mapNativeError, NookConflictError, NookError, NookInvalidArgError } from './errors.js';
import type { SchemaShape } from './database.js';

/** What a change log entry records. */
export type ChangeOp = 'insert' | 'update' | 'delete' | 'reset';

/**
 * One change log entry: the net change one commit made to one document.
 *
 * - `seq` orders entries; it strictly increases and is never reused.
 * - `tx` is the `seq` of the first entry of the same commit: entries sharing
 *   a `tx` were committed together (one write call or one transaction).
 * - `at` is the commit time in milliseconds since the Unix epoch.
 * - `before` / `after` are the document before and after the commit
 *   (`null` when it did not exist).
 * - `op: 'reset'` means every document of `collection` may have changed (a
 *   restore): `id`, `before` and `after` are `null`; resync the collection.
 */
export interface ChangeEntry<TCollection extends string = string, TDoc = unknown> {
  seq: number;
  tx: number;
  at: number;
  collection: TCollection;
  op: ChangeOp;
  id: string | null;
  before: TDoc | null;
  after: TDoc | null;
}

/**
 * A change log entry of a schema: a union over its collections, so checking
 * `entry.collection` narrows `before` / `after` to that collection's
 * document type.
 */
export type SchemaChange<TSchema extends SchemaShape> = {
  [K in keyof TSchema & string]: ChangeEntry<K, TSchema[K]['$type']>;
}[keyof TSchema & string];

/** A page of the change log. */
export interface ChangeLogPage<E = ChangeEntry> {
  /** The entries, in `seq` order. */
  entries: E[];
  /** The `seq` of the newest entry ever written (`0` if none). */
  head: number;
  /** The `seq` of the oldest retained entry (`head + 1` when none is retained). */
  oldest: number;
  /**
   * Where to continue: pass it as `since` to read the next page. Moves past
   * entries filtered out by `collections` too.
   */
  next: number;
}

/** Options of `db.changeLog.read`. */
export interface ChangeLogReadOptions<C extends string = string> {
  /** Return entries with a `seq` above this. Defaults to `0` (from the oldest retained). */
  since?: number;
  /** At most this many entries. Defaults to 100. */
  limit?: number;
  /** Only entries of these collections. */
  collections?: readonly C[];
}

/** Options of `db.changes`. */
export interface ChangesOptions<C extends string = string> {
  /**
   * Start after this `seq` (exclusive): pass the `seq` of the last entry you
   * processed to resume. When the log no longer holds the entries right after
   * it (trimmed by retention), the stream throws
   * {@link NookChangeLogTrimmedError}. Without `since`, the stream starts at
   * the oldest retained entry.
   */
  since?: number;
  /** Only entries of these collections. */
  collections?: readonly C[];
  /** Entries read per round trip. Defaults to 256. */
  pageSize?: number;
}

/**
 * An async iterable of change log entries: every retained entry after
 * `since`, then each new entry as it is committed. Ends when `close()` is
 * called, when a `for await` loop exits, or when the database closes.
 */
export interface ChangeStream<E> extends AsyncIterableIterator<E> {
  /** Stops the stream. A pending `next()` resolves as done. Idempotent. */
  close(): void;
}

/** Whether `undo()` and `redo()` have anything to do. */
export interface UndoState {
  canUndo: boolean;
  canRedo: boolean;
}

/** `db.changeLog`: direct access to the log. */
export interface ChangeLogApi<E, C extends string> {
  /** Reads one page of entries. */
  read(options?: ChangeLogReadOptions<C>): Promise<ChangeLogPage<E>>;
  /** The `seq` of the newest entry (`0` if none). */
  seq(): Promise<number>;
}

/**
 * The undo/redo surface of a handle: what `useUndo` helpers need. Both the
 * main-process handle and the Electron renderer handle satisfy it.
 */
export interface UndoSource {
  undo(): Promise<boolean>;
  redo(): Promise<boolean>;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  onUndoChange(listener: (state: UndoState) => void): () => void;
}

/** The change log and undo members of a database handle. */
export interface HistoryMembers<TSchema extends SchemaShape> extends UndoSource {
  /**
   * Streams change log entries: the retained entries after `since`, then
   * new ones as they are committed, with no gap and no duplicate between
   * the two (entries are read by `seq` from the persistent log). Requires
   * the database to be opened with `changeLog`.
   */
  changes(options?: ChangesOptions<keyof TSchema & string>): ChangeStream<SchemaChange<TSchema>>;
  /** Direct, paged access to the change log. Requires `changeLog`. */
  readonly changeLog: ChangeLogApi<SchemaChange<TSchema>, keyof TSchema & string>;
  /**
   * Undoes the latest undoable write (one write call or one transaction)
   * not undone yet, as a new write. Resolves `true` if a step was undone,
   * `false` if there was nothing to undo. Rejects with
   * {@link NookUndoConflictError} (and changes nothing) when a document of
   * the step was changed since by a write outside the undo history, or
   * restoring it would break a unique index. Requires the `undo` option.
   */
  undo(): Promise<boolean>;
  /** Redoes the latest undone step. Same rules as {@link undo}. */
  redo(): Promise<boolean>;
  /** `true` when {@link undo} has something to undo. */
  readonly canUndo: boolean;
  /** `true` when {@link redo} has something to redo. */
  readonly canRedo: boolean;
  /**
   * Calls `listener` whenever `canUndo` or `canRedo` changes. Returns a
   * function that removes it.
   */
  onUndoChange(listener: (state: UndoState) => void): () => void;
  /** Discards every undo and redo step. */
  clearUndo(): Promise<void>;
}

/** The handle member names {@link HistoryMembers} adds. */
export const HISTORY_MEMBER_NAMES = [
  'changes',
  'changeLog',
  'undo',
  'redo',
  'canUndo',
  'canRedo',
  'onUndoChange',
  'clearUndo',
] as const;

/**
 * Thrown by `undo()` / `redo()` when the step cannot be applied without
 * overwriting a later change. Nothing was written and the undo history is
 * unchanged; `clearUndo()` discards it.
 */
export class NookUndoConflictError extends NookConflictError {
  /** Collection of the document that blocked the step (when known). */
  readonly collection: string | undefined;
  /** Id of the document that blocked the step (when known). */
  readonly id: string | undefined;
  /** Why the step was refused (when known), without the document prefix. */
  readonly reason: string | undefined;

  constructor(message: string, collection?: string, id?: string, reason?: string) {
    super(message);
    // `name` is typed by the base class as 'NookConflictError'; the
    // instance still reports its own class name.
    Object.defineProperty(this, 'name', {
      value: 'NookUndoConflictError',
      enumerable: false,
      configurable: true,
      writable: false,
    });
    this.collection = collection;
    this.id = id;
    this.reason = reason;
  }
}

/**
 * Thrown by a change stream resumed from a `since` the log no longer holds
 * the entries after (they were trimmed by retention, or written while the
 * log was off). Resync from the data itself, then resume from `head`.
 */
export class NookChangeLogTrimmedError extends NookError {
  override readonly name = 'NookChangeLogTrimmedError';
  /** The cursor the stream was at. */
  readonly since: number;
  /** The oldest entry the log still holds. */
  readonly oldest: number;

  constructor(since: number, oldest: number) {
    super(
      `the change log no longer holds the entries after seq ${String(since)} (oldest retained: ${String(oldest)}); resync and resume from the current head`,
    );
    this.since = since;
    this.oldest = oldest;
  }
}

/** The outcome of an undo or redo, as the backends report it. */
export type UndoOutcomeWire =
  | { status: 'applied'; collections: string[] }
  | { status: 'empty' }
  | { status: 'conflict'; collection: string; id: string; reason: string };

/**
 * What {@link makeHistoryMembers} runs on: the native binding, or a bridge
 * to it. Errors may be raw native errors; they are mapped.
 */
export interface HistoryBackend {
  read(
    since: number,
    limit: number,
    collections: readonly string[] | undefined,
  ): Promise<ChangeLogPage>;
  undo(): Promise<UndoOutcomeWire>;
  redo(): Promise<UndoOutcomeWire>;
  clearUndo(): Promise<void>;
  /** The latest undo state the backend knows. */
  undoState(): UndoState;
  /**
   * Calls `onCommit` after every commit (and once the backend's undo state
   * may have changed). Returns a function that stops it. A backend may share
   * one underlying watch between callers. `onError` is called if the watch
   * cannot be set up or is lost (for example the bridge closed).
   */
  watch(onCommit: () => void, onError?: (err: unknown) => void): () => void;
}

/** The internal side of the members: what the handle needs to shut down. */
export interface HistoryControl {
  /** Ends every open change stream and stops watching. */
  dispose(): void;
}

const DEFAULT_READ_LIMIT = 100;
const DEFAULT_PAGE_SIZE = 256;

function mapped(err: unknown): unknown {
  return err instanceof NookError || !(err instanceof Error) ? err : mapNativeError(err);
}

function checkCursor(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new NookInvalidArgError(`${what} must be a non-negative integer, got ${String(value)}`);
  }
  return value;
}

function checkLimit(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new NookInvalidArgError(`${what} must be a positive integer, got ${String(value)}`);
  }
  return value;
}

function sameState(a: UndoState, b: UndoState): boolean {
  return a.canUndo === b.canUndo && a.canRedo === b.canRedo;
}

/**
 * Builds the history members over `backend`. Returns the members (to put on
 * a handle with their getters intact, see {@link defineHistoryMembers}) and
 * the control the handle uses on close.
 */
export function makeHistoryMembers<TSchema extends SchemaShape>(
  backend: HistoryBackend,
): { members: HistoryMembers<TSchema>; control: HistoryControl } {
  type E = SchemaChange<TSchema>;
  const streams = new Set<() => void>();
  const undoListeners = new Set<(state: UndoState) => void>();
  let lastState: UndoState = backend.undoState();
  let stopUndoWatch: (() => void) | undefined;
  let disposed = false;

  const emitUndoState = (): void => {
    const state = backend.undoState();
    if (sameState(state, lastState)) return;
    lastState = state;
    for (const l of [...undoListeners]) l({ ...state });
  };

  const read = async (
    since: number,
    limit: number,
    collections: readonly string[] | undefined,
  ): Promise<ChangeLogPage<E>> => {
    try {
      return await backend.read(since, limit, collections);
    } catch (err) {
      throw mapped(err);
    }
  };

  const step = async (redo: boolean): Promise<boolean> => {
    let outcome: UndoOutcomeWire;
    try {
      outcome = redo ? await backend.redo() : await backend.undo();
    } catch (err) {
      throw mapped(err);
    }
    emitUndoState();
    switch (outcome.status) {
      case 'applied':
        return true;
      case 'empty':
        return false;
      case 'conflict':
        throw new NookUndoConflictError(
          `cannot ${redo ? 'redo' : 'undo'}: ${outcome.collection}/${outcome.id}: ${outcome.reason}`,
          outcome.collection,
          outcome.id,
          outcome.reason,
        );
    }
  };

  function changes(options: ChangesOptions = {}): ChangeStream<E> {
    const strict = options.since !== undefined;
    let cursor = strict ? checkCursor(options.since, 'since') : 0;
    const pageSize =
      options.pageSize === undefined ? DEFAULT_PAGE_SIZE : checkLimit(options.pageSize, 'pageSize');
    const collections = options.collections === undefined ? undefined : [...options.collections];
    const queue: E[] = [];
    let closed = disposed;
    let failure: unknown;
    let commits = 0;
    let wake: (() => void) | undefined;
    let unwatch: (() => void) | undefined;
    // `next()` calls run one after another, in call order.
    let chain: Promise<unknown> = Promise.resolve();

    const close = (): void => {
      if (closed) return;
      closed = true;
      streams.delete(close);
      unwatch?.();
      unwatch = undefined;
      wake?.();
    };
    if (!closed) streams.add(close);

    const pull = async (): Promise<IteratorResult<E>> => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- rethrows the stored failure as it was raised
      if (failure !== undefined) throw failure;
      for (;;) {
        const queued = queue.shift();
        if (queued !== undefined) return { value: queued, done: false };
        if (closed) return { value: undefined, done: true };
        // Watch BEFORE reading: a commit landing during the read then
        // counts, and the loop reads again instead of waiting for nothing.
        unwatch ??= backend.watch(
          () => {
            commits += 1;
            wake?.();
          },
          (err: unknown) => {
            failure ??= mapped(err);
            wake?.();
          },
        );
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- rethrows the stored failure as it was raised
        if (failure !== undefined) throw failure;
        const seen = commits;
        let page: Awaited<ReturnType<typeof read>>;
        try {
          page = await read(cursor, pageSize, collections);
        } catch (err) {
          // The database closed while this read was in flight: end the
          // stream as if it had been idle, instead of surfacing the close.
          if (closed) return { value: undefined, done: true };
          throw err;
        }
        if (closed) return { value: undefined, done: true };
        if (cursor < page.oldest - 1) {
          if (strict) throw new NookChangeLogTrimmedError(cursor, page.oldest);
          cursor = page.oldest - 1;
          continue;
        }
        cursor = Math.max(cursor, page.next);
        if (page.entries.length > 0) {
          queue.push(...page.entries);
          continue;
        }
        if (commits !== seen) continue;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- rethrows the stored failure as it was raised
        if (failure !== undefined) throw failure;
      }
    };

    const stream: ChangeStream<E> = {
      next(): Promise<IteratorResult<E>> {
        const result = chain.then(pull).catch((err: unknown) => {
          failure ??= err;
          close();
          throw err;
        });
        chain = result.catch(() => undefined);
        return result;
      },
      return(): Promise<IteratorResult<E>> {
        close();
        return Promise.resolve({ value: undefined, done: true });
      },
      close,
      [Symbol.asyncIterator]() {
        return stream;
      },
    };
    return stream;
  }

  const members: HistoryMembers<TSchema> = {
    changes: changes,
    changeLog: {
      async read(options: ChangeLogReadOptions = {}): Promise<ChangeLogPage<E>> {
        const since = options.since === undefined ? 0 : checkCursor(options.since, 'since');
        const limit =
          options.limit === undefined ? DEFAULT_READ_LIMIT : checkLimit(options.limit, 'limit');
        return read(since, limit, options.collections);
      },
      async seq(): Promise<number> {
        return (await read(Number.MAX_SAFE_INTEGER, 1, undefined)).head;
      },
    },
    undo: () => step(false),
    redo: () => step(true),
    get canUndo(): boolean {
      return backend.undoState().canUndo;
    },
    get canRedo(): boolean {
      return backend.undoState().canRedo;
    },
    onUndoChange(listener: (state: UndoState) => void): () => void {
      if (disposed) return () => {};
      if (undoListeners.size === 0) {
        lastState = backend.undoState();
        stopUndoWatch = backend.watch(emitUndoState);
      }
      undoListeners.add(listener);
      return () => {
        if (!undoListeners.delete(listener)) return;
        if (undoListeners.size === 0) {
          stopUndoWatch?.();
          stopUndoWatch = undefined;
        }
      };
    },
    async clearUndo(): Promise<void> {
      try {
        await backend.clearUndo();
      } catch (err) {
        throw mapped(err);
      }
      emitUndoState();
    },
  };

  const control: HistoryControl = {
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const close of [...streams]) close();
      undoListeners.clear();
      stopUndoWatch?.();
      stopUndoWatch = undefined;
    },
  };

  return { members, control };
}

/**
 * Copies the history members onto `handle`, keeping `canUndo` / `canRedo`
 * as live getters.
 */
export function defineHistoryMembers(handle: object, members: object): void {
  Object.defineProperties(handle, Object.getOwnPropertyDescriptors(members));
}

/**
 * Wraps a single watch so that any number of callers share one underlying
 * registration, made for the first caller and released after the last one
 * stops. `start` gets a function to call after each commit and one to call
 * when the watch fails (every current caller's `onError` runs, and the
 * callers are dropped).
 */
export function sharedWatch(
  start: (onCommit: () => void, onError: (err: unknown) => void) => void,
  stop: () => void,
): (onCommit: () => void, onError?: (err: unknown) => void) => () => void {
  const callers = new Map<symbol, { onCommit: () => void; onError?: (err: unknown) => void }>();
  return (onCommit, onError) => {
    const key = Symbol('watcher');
    const first = callers.size === 0;
    callers.set(key, onError === undefined ? { onCommit } : { onCommit, onError });
    if (first) {
      try {
        start(
          () => {
            for (const c of [...callers.values()]) c.onCommit();
          },
          (err: unknown) => {
            const failed = [...callers.values()];
            callers.clear();
            for (const c of failed) c.onError?.(err);
          },
        );
      } catch (err) {
        callers.delete(key);
        throw err;
      }
    }
    return () => {
      if (!callers.delete(key)) return;
      if (callers.size === 0) stop();
    };
  };
}

const commitWatches = new WeakMap<object, (onCommit: () => void) => () => void>();

/**
 * Registers how `handle` is watched for commits (see {@link watchCommits}).
 *
 * @internal Used by the database handles.
 */
export function registerCommitWatch(
  handle: object,
  watch: (onCommit: () => void) => () => void,
): void {
  commitWatches.set(handle, watch);
}

/**
 * Calls `onCommit` after every commit that changes something in the
 * database behind `db` (a handle returned by `open(path, { schema })`).
 * Returns a function that stops it. Meant for integrations such as process
 * bridges; application code normally uses live queries, `db.changes()` or
 * `db.onUndoChange()`.
 */
export function watchCommits(db: object, onCommit: () => void): () => void {
  const watch = commitWatches.get(db);
  if (watch === undefined) {
    throw new NookInvalidArgError('watchCommits: not a database handle');
  }
  return watch(onCommit);
}
