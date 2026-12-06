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

type Envelope = { ok: true; value: unknown } | { ok: false; error: string };

interface Subscriber<V> {
  next: (v: V) => void;
  onError: ((e: NookError) => void) | undefined;
}

interface IterDriver<V> {
  push: (v: V) => void;
  fail: (e: unknown) => void;
  end: () => void;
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
  #errored = false;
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
    void registration
      .then(({ subscriptionId, initialJson }) => {
        this.#subscriptionId = subscriptionId;
        if (this.#disposed) {
          // LOAD-BEARING: dispose() ran before the async native
          // registration resolved. Cancel the core subscription now or
          // it leaks (dispose() could not see #subscriptionId yet).
          native.liveCancel(subscriptionId);
          return;
        }
        this.#native = native;
        const early = this.#early ?? [];
        this.#early = null;
        this.#onEnvelope(initialJson);
        for (const env of early) this.#onEnvelope(env);
      })
      .catch((err: unknown) => {
        this.#early = null;
        this.#fail(err instanceof NookError ? err : mapNativeError(err));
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
    if (this.#received) next(this.#value);
    return () => {
      this.#subs.delete(rec);
    };
  }

  [Symbol.asyncIterator](): AsyncIterator<V> {
    const queue: V[] = [];
    let pending: ((r: IteratorResult<V>) => void) | undefined;
    let pendingReject: ((e: unknown) => void) | undefined;
    let failWith: unknown = this.#failure;
    let ended = false;
    const driver: IterDriver<V> = {
      push: (v: V) => {
        if (pending) {
          pending({ value: v, done: false });
          pending = undefined;
          pendingReject = undefined;
        } else queue.push(v);
      },
      fail: (e: unknown) => {
        failWith = e;
        if (pendingReject) {
          pendingReject(e);
          pending = undefined;
          pendingReject = undefined;
        }
      },
      end: () => {
        ended = true;
        if (pending) {
          pending({ value: undefined, done: true });
          pending = undefined;
          pendingReject = undefined;
        }
      },
    };
    this.#iterDrivers.add(driver);
    if (this.#received) driver.push(this.#value);
    return {
      next: () =>
        new Promise<IteratorResult<V>>((resolve, reject) => {
          if (failWith !== undefined) {
            // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the failure as the stream raised it
            reject(failWith);
            return;
          }
          if (queue.length) {
            resolve({ value: queue.shift() as V, done: false });
            return;
          }
          if (ended) {
            resolve({ value: undefined, done: true });
            return;
          }
          pending = resolve;
          pendingReject = reject;
        }),
      return: () => {
        this.#iterDrivers.delete(driver);
        this.dispose();
        return Promise.resolve({ value: undefined as unknown as V, done: true });
      },
    };
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const d of this.#iterDrivers) d.end();
    this.#iterDrivers.clear();
    this.#subs.clear();
    this.#settleReady();
    if (this.#subscriptionId && this.#native) this.#native.liveCancel(this.#subscriptionId);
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
    if (this.#disposed || this.#errored) return;
    let env: Envelope;
    try {
      env = JSON.parse(envelopeJson) as Envelope;
    } catch {
      this.#fail(mapNativeError(new Error('[corruption] malformed live envelope')));
      return;
    }
    if (env.ok) {
      this.#value = env.value as V;
      this.#received = true;
      this.#settleReady();
      for (const s of this.#subs) s.next(this.#value);
      for (const d of this.#iterDrivers) d.push(this.#value);
    } else {
      this.#fail(mapNativeError(new Error(env.error)));
    }
  }

  #fail(err: NookError): void {
    if (this.#errored) return;
    this.#errored = true;
    this.#failure = err;
    this.#settleReady();
    for (const s of this.#subs) s.onError?.(err);
    for (const d of this.#iterDrivers) d.fail(err);
    this.dispose();
  }
}
