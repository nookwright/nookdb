/**
 * Reactive query handle (`LiveQuery<T, V>`).
 *
 * `collection.live(...)`, `liveOne(...)` and `liveCount(...)` return this
 * **synchronously** while the underlying native registration
 * (`LiveNative.live`) runs asynchronously. Declared in this module (with
 * its own `LiveNative` surface) so the proxy is unit-testable against a
 * stub — it needs no real binding.
 *
 * Semantics:
 * - `T` is the collection's document type and `V` the value the query
 *   produces: `T[]` for `live()` (the default), `T | null` for
 *   `liveOne()`, `number` for `liveCount()`.
 * - `.value` is a placeholder until the first snapshot resolves (`[]`,
 *   `null` or `0` by kind), then holds the latest snapshot. `ready()`
 *   tells the two apart.
 * - `subscribe(next, onError?)` is behavior-subject: if a snapshot has
 *   already arrived it fires `next` immediately, otherwise on the first
 *   one, then on every subsequent emission. Returns an unsubscribe fn.
 * - `for await … of lq` yields snapshots; `break` (→ iterator
 *   `return()`) disposes.
 * - A recompute error envelope (`{ ok:false }`) is **terminal**:
 *   `onError` fires, `for await` rejects, the core subscription is
 *   cancelled, and any further envelopes are ignored.
 * - `dispose()` is idempotent.
 * - If `dispose()` is called *before* the async native registration
 *   resolves, the constructor's `.then` handler cancels the core
 *   subscription so it cannot leak.
 * - Updates that arrive before the initial snapshot are held back and
 *   applied, in arrival order, right after it, so the older initial
 *   snapshot never overwrites a newer update.
 * - `subscribe()` on a query that already failed calls `onError` at once.
 */

import { mapNativeError, NookError } from './errors.js';

/**
 * What a live query computes:
 * - `'list'`: every matching document (`collection.live()`).
 * - `'one'`: the first match, or `null` (`collection.liveOne()`).
 * - `'count'`: the number of matches (`collection.liveCount()`); computed
 *   in the core, so no document crosses into JavaScript.
 * - `'aggregate'`: the rows of an aggregation
 *   (`collection.liveAggregate()`); its `optionsJson` carries the
 *   aggregation (`{ groupBy, count, sum, … }`) instead of query options.
 * - `'search'`: full-text search results, best first
 *   (`collection.liveSearch()`). Emits when the matching documents or their
 *   order change, not when only the scores move.
 */
export type LiveKind = 'list' | 'one' | 'count' | 'aggregate' | 'search';

/** Native subscription surface (declared here so the proxy is unit-testable with a stub). */
export interface LiveNative {
  /**
   * Registers a live query. `kind` is omitted for a `'list'` query, so an
   * implementation that predates the other kinds keeps working for lists.
   */
  live(
    collection: string,
    filterJson: string,
    optionsJson: string | undefined,
    onEmit: (envelopeJson: string) => void,
    kind?: LiveKind,
  ): Promise<{ subscriptionId: string; initialJson: string }>;
  liveCancel(subscriptionId: string): void;
}

// Native close cancels the entire connection without sending a final
// envelope. Finish the JS readers without calling a closed adapter.
interface LiveConnection {
  queries: Set<{ dispose(): void }>;
  closed: boolean;
}

const connections = new WeakMap<LiveNative, LiveConnection>();

export function trackLiveQueries(native: LiveNative): () => void {
  const connection: LiveConnection = { queries: new Set(), closed: false };
  connections.set(native, connection);
  return () => {
    connection.closed = true;
    for (const query of connection.queries) query.dispose();
  };
}

type Envelope = { ok: true; value: unknown } | { ok: false; error: string };

interface Subscriber<V> {
  next: (v: V) => void;
  onError: ((e: NookError) => void) | undefined;
}

interface IterDriver<V> {
  push: (v: V) => void;
  end: (error?: NookError) => void;
}

/** The value a query of `kind` holds before its first snapshot. */
function placeholderFor(kind: LiveKind): unknown {
  switch (kind) {
    case 'list':
    case 'aggregate':
    case 'search':
      return [];
    case 'one':
      return null;
    case 'count':
      return 0;
  }
}

/**
 * The value a framework helper holds while its source returns no query
 * (`null` / `undefined`): `[]`. For a list query that is already a `V`; for
 * `liveOne` / `liveCount` it widens `V` with `[]`, because the helper cannot
 * know which kind of query will come.
 */
export type LiveIdleValue<V> = V extends readonly unknown[] ? V : V | [];

/** Set while {@link livePlaceholder} runs a factory: queries then never register. */
let dryRun = false;

/**
 * Returns the placeholder value of the query `factory` creates (`[]`,
 * `null` or `0`), without registering anything: the query the factory
 * builds is disposed before it reaches the database, so nothing needs to
 * be cleaned up. Returns `[]` if the factory throws.
 *
 * For framework bindings that must render a value before they may create
 * the real query (React renders before its effects run).
 */
export function livePlaceholder<V>(factory: () => LiveQuery<unknown, V>): V {
  const previous = dryRun;
  dryRun = true;
  try {
    return factory().value;
  } catch {
    return [] as V;
  } finally {
    dryRun = previous;
  }
}

/**
 * A reactive query handle. Returned **synchronously** from
 * `collection.live(...)`, `liveOne(...)` and `liveCount(...)`; the
 * underlying native registration runs asynchronously, so `.value` holds a
 * placeholder (`[]`, `null` or `0`) until the first snapshot resolves,
 * then the latest. `subscribe`/`for await` follow behavior-subject
 * semantics. A recompute error is terminal: `onError` fires, `for await`
 * throws, the subscription is cancelled.
 *
 * @typeParam T - the collection's document type.
 * @typeParam V - the value the query produces: `T[]` (the default) for
 *   `live()`, `T | null` for `liveOne()`, `number` for `liveCount()`,
 *   `SearchHit<T>[]` for `liveSearch()`.
 */
export class LiveQuery<T, V = T[]> {
  readonly #kind: LiveKind;
  #value: V;
  #subs = new Set<Subscriber<V>>();
  #iterDrivers = new Set<IterDriver<V>>();
  #subscriptionId: string | undefined;
  #disposed = false;
  #native: LiveNative | undefined;
  #received = false;
  #failure: NookError | undefined;
  #readyWaiters: { resolve: () => void; reject: (e: NookError) => void }[] = [];
  /** Envelopes that arrived before the initial snapshot; `null` once it is applied. */
  #early: string[] | null = [];

  constructor(
    native: LiveNative,
    collection: string,
    filter: Record<string, unknown>,
    optionsJson?: string,
    kind: LiveKind = 'list',
  ) {
    this.#kind = kind;
    this.#value = placeholderFor(kind) as V;
    if (dryRun) {
      this.#disposed = true;
      this.#early = null;
      return;
    }
    const onEmit = (env: string): void => {
      if (this.#early !== null) this.#early.push(env);
      else this.#onEnvelope(env);
    };
    const filterJson = JSON.stringify(filter);
    const registration =
      kind === 'list'
        ? native.live(collection, filterJson, optionsJson, onEmit)
        : native.live(collection, filterJson, optionsJson, onEmit, kind);
    this.#native = native;
    const connection = connections.get(native);
    connection?.queries.add(this);
    void registration
      .then(({ subscriptionId, initialJson }) => {
        if (this.#disposed) {
          // Disposal ran before we had an ID to cancel.
          if (!connection?.closed) native.liveCancel(subscriptionId);
          return;
        }
        this.#subscriptionId = subscriptionId;
        const early = this.#early ?? [];
        this.#early = null;
        this.#onEnvelope(initialJson);
        for (const env of early) this.#onEnvelope(env);
      })
      .catch((err: unknown) => {
        this.#close(err instanceof NookError ? err : mapNativeError(err));
      });
  }

  /**
   * Latest snapshot: the matching documents (`live()`), the first match or
   * `null` (`liveOne()`), or the count (`liveCount()`). Before the first
   * snapshot it is `[]`, `null` or `0`; {@link ready} tells a placeholder
   * from a real result. NOTE: arrays and documents are the internal
   * references (no defensive copy — copying per read/emission would be
   * wasteful); treat them as read-only and do not mutate them.
   */
  get value(): V {
    return this.#value;
  }

  /** What this query computes: `'list'`, `'one'`, `'count'` or `'search'`. */
  get kind(): LiveKind {
    return this.#kind;
  }

  /**
   * Resolves once the initial snapshot has arrived, so `.value` holds real
   * results rather than the placeholder (`[]`, `null` or `0`). Rejects with the typed error
   * if registration fails first. Resolves if the query is disposed before
   * the snapshot arrives, so no caller waits forever.
   */
  ready(): Promise<void> {
    if (this.#failure) return Promise.reject(this.#failure);
    if (this.#received || this.#disposed) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      this.#readyWaiters.push({ resolve, reject });
    });
  }

  subscribe(next: (v: V) => void, onError?: (e: NookError) => void): () => void {
    if (this.#failure !== undefined) {
      onError?.(this.#failure);
      return () => {};
    }
    if (this.#disposed) return () => {};
    const rec: Subscriber<V> = { next, onError };
    this.#subs.add(rec);
    if (this.#received) {
      try {
        next(this.#value);
      } catch (error) {
        // The caller never received an unsubscribe function.
        this.#subs.delete(rec);
        throw error;
      }
    }
    return () => {
      this.#subs.delete(rec);
    };
  }

  [Symbol.asyncIterator](): AsyncIterator<V> {
    const queue: V[] = [];
    const pending: {
      resolve: (result: IteratorResult<V>) => void;
      reject: (error: NookError) => void;
    }[] = [];
    const done = { done: true, value: undefined } as const;
    if (!this.#disposed) {
      if (this.#received) queue.push(this.#value);
      this.#iterDrivers.add({
        push: (value) => {
          const reader = pending.shift();
          if (reader) reader.resolve({ done: false, value });
          else queue.push(value);
        },
        end: (error) => {
          queue.length = 0;
          for (const reader of pending) {
            if (error) reader.reject(error);
            else reader.resolve(done);
          }
          pending.length = 0;
        },
      });
    }
    return {
      next: () => {
        if (this.#failure) return Promise.reject(this.#failure);
        if (this.#disposed) return Promise.resolve(done);
        if (queue.length) return Promise.resolve({ done: false, value: queue.shift() as V });
        return new Promise<IteratorResult<V>>((resolve, reject) => {
          pending.push({ resolve, reject });
        });
      },
      return: () => {
        this.dispose();
        return Promise.resolve(done);
      },
    };
  }

  dispose(): void {
    this.#close();
  }

  #close(error?: NookError): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#failure = error;
    this.#early = null;
    for (const driver of this.#iterDrivers) driver.end(error);
    this.#iterDrivers.clear();
    this.#settleReady();
    try {
      if (error) this.#notify((sub) => sub.onError?.(error));
    } finally {
      this.#subs.clear();
      const native = this.#native;
      this.#native = undefined;
      if (native) {
        const connection = connections.get(native);
        connection?.queries.delete(this);
        if (!connection?.closed && this.#subscriptionId !== undefined) {
          native.liveCancel(this.#subscriptionId);
        }
      }
    }
  }

  #notify(deliver: (sub: Subscriber<V>) => void): void {
    // New listeners already get the current snapshot via subscribe().
    for (const sub of [...this.#subs]) {
      if (!this.#subs.has(sub)) continue;
      try {
        deliver(sub);
      } catch (error) {
        // A callback exception is not a native query failure.
        console.error('LiveQuery subscriber threw', error);
      }
    }
  }

  #settleReady(): void {
    const waiters = this.#readyWaiters;
    this.#readyWaiters = [];
    for (const w of waiters) {
      if (this.#failure) w.reject(this.#failure);
      else w.resolve();
    }
  }

  #onEnvelope(envelopeJson: string): void {
    if (this.#disposed) return;
    let env: Envelope;
    try {
      env = JSON.parse(envelopeJson) as Envelope;
    } catch {
      this.#close(mapNativeError(new Error('[corruption] malformed live envelope')));
      return;
    }
    if (env.ok) {
      this.#value = env.value as V;
      this.#received = true;
      this.#settleReady();
      for (const driver of this.#iterDrivers) driver.push(this.#value);
      if (this.#subs.size) this.#notify((sub) => sub.next(this.#value));
    } else {
      this.#close(mapNativeError(new Error(env.error)));
    }
  }
}
