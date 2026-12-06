/**
 * Host — main-process message router for the @nookdb/electron bridge.
 *
 * Each connected renderer port is tracked as a `PortState`. Every value a
 * renderer posts is validated first (`parseRequest`); malformed requests
 * are answered with `invalid_arg`, or dropped when they carry no `id`.
 * On handshake the canonical descriptor is compared byte-for-byte; on
 * success the port is promoted to "hello seen" and query/subscribe
 * requests are authorized and routed.
 *
 * Renderer transactions (`tx` envelopes, and queries carrying a `txId`)
 * are kept per port by `PortTransactions` (see `transactions.ts`).
 *
 * Subscriptions use `Collection.live()` on the main side, with the same
 * coalesce + dispose semantics. Each live query's snapshots are forwarded
 * as `subscribe-emit` envelopes.
 *
 * Transport.close() is NOT called from #drain — the renderer or the
 * schema-mismatch path already triggered close; calling it again would
 * re-invoke onclose (loop). `close()` says `bye` to each port first.
 */

import {
  NookInvalidArgError,
  relationsOf,
  watchCommits,
  type QueryOptions,
  type SchemaDatabase,
  type SchemaShape,
  toDescriptor,
} from 'nookdb';
import { type Authorizer, type SenderInfo } from '../shared/authorizer.js';
import { canonicalize } from '../shared/canonical.js';
import type {
  BridgeOp,
  BridgeOpKind,
  BridgeSearch,
  Envelope,
  HistoryAction,
  IncludedRelation,
  LiveKind,
  QueryOp,
  SerializedError,
} from '../shared/wire.js';
import { parseRequest, type ParsedRequest } from './validate.js';
import {
  PortTransactions,
  resolveTransactionOptions,
  type HostTransactionOptions,
} from './transactions.js';

/**
 * The server-side transport interface. Same shape as the renderer-side
 * `Transport` but documented as the Host's incoming side. The Electron
 * adapter wraps `MessagePortMain`; tests pass a memory stub.
 */
export interface ServerTransport {
  postMessage(env: Envelope): void;
  onmessage(handler: (env: Envelope) => void): void;
  onclose(handler: () => void): void;
  close(): void;
}

export type { SenderInfo };

interface SubscriptionHandle {
  dispose: () => void;
}

interface PortState {
  transport: ServerTransport;
  sender: SenderInfo;
  /** Renderer-chosen subscriptionId → handle that disposes the LiveQuery. */
  subs: Map<string, SubscriptionHandle>;
  /** Subscriptions still registering, by id → how many requests are in flight. */
  registering: Map<string, number>;
  /** Ids cancelled while registering; released once registration finishes. */
  cancelledWhileRegistering: Set<string>;
  helloSeen: boolean;
  closed: boolean;
  /** Stops this port's `history-ping`s, while it watches. */
  unwatchHistory: (() => void) | undefined;
  /** The renderer transactions this port has open. */
  txs: PortTransactions;
}

/** What the host knows about the database's undo setup. */
export interface HostHistoryOptions {
  /** The undoable collections (the `undo` option the database was opened with). */
  undoCollections: readonly string[];
}

const NAME_TO_KIND: Readonly<Record<string, string>> = Object.freeze({
  NookForbiddenError: 'forbidden',
  NookSchemaError: 'schema',
  NookInvalidArgError: 'invalid_arg',
  NookStorageError: 'storage',
  NookCorruptionError: 'corruption',
  NookConflictError: 'conflict',
  NookUndoConflictError: 'undo_conflict',
  NookTransactionError: 'transaction',
  NookClosedError: 'closed',
  NookMigrationError: 'migration',
  NookReferenceError: 'reference',
});

const PREFIX_RE = /^\[([a-z_]+)\] (.*)$/s;

/**
 * Turns any thrown value into the wire error. Typed nookdb errors keep
 * their kind; an error whose message carries the `[kind] message`
 * convention uses that kind; anything else is `internal` with the original
 * message (the renderer sees a plain `NookError`).
 */
export function serializeError(err: unknown): SerializedError {
  if (err instanceof Error) {
    const kind = Object.hasOwn(NAME_TO_KIND, err.name) ? NAME_TO_KIND[err.name] : undefined;
    if (kind !== undefined) return { kind, message: err.message };
    const m = PREFIX_RE.exec(err.message);
    if (m?.[1] !== undefined && m[2] !== undefined) return { kind: m[1], message: m[2] };
    return { kind: 'internal', message: err.message };
  }
  return { kind: 'internal', message: String(err) };
}

/**
 * Typed handle for a single collection, narrowed to the ops Host needs.
 * Using `unknown[]` for find/findOne/count/delete to avoid any-propagation
 * through the untyped dispatch path.
 */
interface CollectionHandle {
  insert(doc: unknown): Promise<void>;
  insertMany(docs: unknown[]): Promise<string[]>;
  find(filter: Record<string, unknown>, options?: QueryOptions): Promise<unknown[]>;
  findOne(filter: Record<string, unknown>, options?: QueryOptions): Promise<unknown>;
  count(filter: Record<string, unknown>, options?: QueryOptions): Promise<number>;
  delete(filter: Record<string, unknown>): Promise<number>;
  update(filter: Record<string, unknown>, ops: Record<string, unknown>): Promise<number>;
  upsert(doc: unknown): Promise<string>;
  live(filter: Record<string, unknown>, options?: QueryOptions): LiveQueryHandle;
  liveOne(filter: Record<string, unknown>, options?: QueryOptions): LiveQueryHandle;
  liveCount(filter: Record<string, unknown>): LiveQueryHandle;
  aggregate(spec: Record<string, unknown>): Promise<unknown[]>;
  liveAggregate(spec: Record<string, unknown>): LiveQueryHandle;
  search(query: string, options: SearchCall): Promise<unknown[]>;
  liveSearch(query: string, options: SearchCall): LiveQueryHandle;
}

/** The options a search runs with on the main side. */
interface SearchCall {
  filter: Record<string, unknown>;
  limit?: number;
  offset?: number;
  fields?: string[];
}

/** The main-side search options of an authorized `op`. */
function searchCall(op: BridgeOp): SearchCall {
  const call: SearchCall = { filter: op.filter ?? {} };
  if (op.options?.limit !== undefined) call.limit = op.options.limit;
  if (op.options?.offset !== undefined) call.offset = op.options.offset;
  if (op.search?.fields !== undefined) call.fields = op.search.fields;
  return call;
}

/** The subset of LiveQuery<T, V> that Host depends on. */
interface LiveQueryHandle {
  readonly value: unknown;
  ready(): Promise<void>;
  subscribe(next: (v: unknown) => void, onError: (e: unknown) => void): () => void;
  dispose(): void;
}

/** Ops that read documents and so may include relations. */
const INCLUDE_OPS: ReadonlySet<BridgeOp['kind']> = new Set(['find', 'findOne', 'subscribe']);

/** Ops whose payload is a document rather than a filter. */
const DOC_OPS: ReadonlySet<BridgeOp['kind']> = new Set(['insert', 'upsert']);
/** Ops that take sort / limit / offset. */
const OPTION_OPS: ReadonlySet<BridgeOp['kind']> = new Set([
  'find',
  'findOne',
  'count',
  'search',
  'subscribe',
]);

function bridgeOp(
  collection: string,
  kind: BridgeOp['kind'],
  payload: Record<string, unknown>,
  options: QueryOptions | undefined,
  update?: Record<string, unknown>,
  docs?: Record<string, unknown>[],
  liveKind?: LiveKind,
  include?: IncludedRelation[],
  aggregate?: Record<string, unknown>,
  search?: BridgeSearch,
): BridgeOp {
  let op: BridgeOp;
  if (kind === 'insertMany') op = { collection, kind, docs: docs ?? [] };
  else if (DOC_OPS.has(kind)) op = { collection, kind, doc: payload };
  else op = { collection, kind, filter: payload };
  if (kind === 'update' && update !== undefined) op.update = update;
  if (options !== undefined && OPTION_OPS.has(kind)) op.options = options;
  if (kind === 'subscribe') op.liveKind = liveKind ?? 'list';
  if (include !== undefined && include.length > 0 && INCLUDE_OPS.has(kind)) op.include = include;
  if (aggregate !== undefined && (kind === 'aggregate' || liveKind === 'aggregate')) {
    op.aggregate = aggregate;
  }
  if (search !== undefined && (kind === 'search' || op.liveKind === 'search')) op.search = search;
  return op;
}

export class Host<TSchema extends SchemaShape> {
  readonly #db: SchemaDatabase<TSchema>;
  readonly #schema: TSchema;
  readonly #expectedDescriptor: string;
  readonly #authorizer: Authorizer;
  readonly #ports = new Set<PortState>();
  readonly #undoCollections: string[];
  readonly #txLimits: Required<HostTransactionOptions>;

  constructor(
    db: SchemaDatabase<TSchema>,
    schema: TSchema,
    authorizer: Authorizer,
    history?: HostHistoryOptions,
    transactions?: HostTransactionOptions,
  ) {
    this.#txLimits = resolveTransactionOptions(transactions);
    this.#db = db;
    this.#schema = schema;
    this.#expectedDescriptor = canonicalize(JSON.parse(toDescriptor(schema as never)) as unknown);
    this.#authorizer = authorizer;
    this.#undoCollections = [...(history?.undoCollections ?? Object.keys(schema))];
  }

  /** Registers a connected port. Tests inject a memory ServerTransport. */
  acceptClient(transport: ServerTransport, sender: SenderInfo): void {
    const state: PortState = {
      transport,
      sender,
      subs: new Map(),
      registering: new Map(),
      cancelledWhileRegistering: new Set(),
      helloSeen: false,
      closed: false,
      unwatchHistory: undefined,
      txs: new PortTransactions(this.#db as never, this.#txLimits),
    };
    this.#ports.add(state);
    transport.onmessage((env) => {
      void this.#route(state, env).catch((err: unknown) => {
        console.error('nook bridge route error', err);
      });
    });
    transport.onclose(() => {
      this.#drain(state);
    });
  }

  /** Says `bye` to every connected port, closes it and releases its subscriptions. */
  async close(): Promise<void> {
    // Snapshot first — #drain mutates #ports.
    const ports = [...this.#ports];
    for (const state of ports) {
      if (state.closed) continue;
      try {
        state.transport.postMessage({ type: 'bye', reason: 'host closed' });
      } catch {
        // The port may already be gone; draining below is what matters.
      }
      this.#drain(state);
      state.transport.close();
    }
    return Promise.resolve();
  }

  #respondError(state: PortState, id: string, error: SerializedError): void {
    state.transport.postMessage({ type: 'response', id, ok: false, error });
  }

  async #route(state: PortState, raw: unknown): Promise<void> {
    if (state.closed) return;
    const req = parseRequest(raw);

    if (req.kind === 'invalid' && req.type === 'hello') {
      this.#refuseHello(state, 'malformed hello');
      return;
    }

    if (req.kind === 'hello') {
      if (state.helloSeen) return;
      let incoming: string;
      try {
        incoming = canonicalize(JSON.parse(req.descriptor) as unknown);
      } catch {
        this.#refuseHello(state, 'malformed descriptor');
        return;
      }
      if (incoming !== this.#expectedDescriptor) {
        this.#refuseHello(state, 'descriptor mismatch');
        return;
      }
      state.helloSeen = true;
      state.transport.postMessage({
        type: 'hello-ack',
        clientId: req.clientId,
        sessionId: `s-${Date.now().toString()}-${Math.random().toString(36).slice(2, 8)}`,
      });
      return;
    }

    // No ops before handshake.
    if (!state.helloSeen) return;

    switch (req.kind) {
      case 'invalid':
        // Without an id there is nobody to answer; drop it.
        if (req.id !== undefined) {
          this.#respondError(state, req.id, { kind: 'invalid_arg', message: req.message });
        }
        return;
      case 'ignore':
        // Renderer-bound envelope types must never arrive here; drop them.
        return;
      case 'query':
        await this.#handleQuery(state, req);
        return;
      case 'subscribe':
        await this.#handleSubscribe(state, req);
        return;
      case 'cancel': {
        const handle = state.subs.get(req.subscriptionId);
        if (handle !== undefined) {
          handle.dispose();
          state.subs.delete(req.subscriptionId);
        } else if (state.registering.has(req.subscriptionId)) {
          state.cancelledWhileRegistering.add(req.subscriptionId);
        }
        return;
      }
      case 'history':
        await this.#handleHistory(state, req);
        return;
      case 'watch':
        await this.#handleWatch(state, req.id);
        return;
      case 'unwatch':
        state.unwatchHistory?.();
        state.unwatchHistory = undefined;
        return;
      case 'tx':
        await this.#handleTx(state, req);
        return;
    }
  }

  /**
   * A renderer transaction step. Not authorized: `begin` and `rollback`
   * reach no data, and `commit` writes only operations the authorizer
   * already allowed one by one.
   */
  async #handleTx(state: PortState, req: Extract<ParsedRequest, { kind: 'tx' }>): Promise<void> {
    try {
      let value: unknown;
      if (req.action === 'begin') value = { txId: await state.txs.begin(req.undoable) };
      else if (req.action === 'commit') await state.txs.commit(req.txId ?? '');
      else await state.txs.rollback(req.txId ?? '');
      if (state.closed) return;
      state.transport.postMessage({ type: 'response', id: req.id, ok: true, value });
    } catch (err) {
      if (state.closed) return;
      this.#respondError(state, req.id, serializeError(err));
    }
  }

  /** The authorizer's view of a database-level operation. */
  #historyOp(kind: BridgeOpKind, collections?: string[]): BridgeOp {
    const op: BridgeOp = { collection: '*', kind };
    if (collections !== undefined) op.collections = collections;
    return op;
  }

  async #handleHistory(
    state: PortState,
    req: Extract<ParsedRequest, { kind: 'history' }>,
  ): Promise<void> {
    try {
      const kind: BridgeOpKind = req.action === 'read' ? 'changes' : req.action;
      let collections: string[];
      if (req.read !== undefined) {
        collections = req.read.collections ?? Object.keys(this.#schema);
        for (const c of collections) {
          if (!Object.hasOwn(this.#schema, c)) {
            throw new NookInvalidArgError(`unknown collection ${c}`);
          }
        }
      } else {
        collections = [...this.#undoCollections];
      }
      if (!(await this.#authorize(state, this.#historyOp(kind, [...collections])))) {
        this.#respondError(state, req.id, {
          kind: 'forbidden',
          message: `authorizer denied ${kind}`,
        });
        return;
      }
      const value = await this.#runHistory(req.action, req.read, collections);
      state.transport.postMessage({ type: 'response', id: req.id, ok: true, value });
    } catch (err) {
      this.#respondError(state, req.id, serializeError(err));
    }
  }

  /**
   * Runs an authorized history action. `undo`/`redo` answer with the raw
   * outcome, conflicts included, so the renderer raises the same typed
   * error the main process would.
   */
  async #runHistory(
    action: HistoryAction,
    read: { since: number; limit: number } | undefined,
    collections: string[],
  ): Promise<unknown> {
    const db = this.#db;
    switch (action) {
      case 'read':
        return db.changeLog.read({
          since: read?.since ?? 0,
          limit: read?.limit ?? 100,
          collections: collections as (keyof TSchema & string)[],
        });
      case 'undo':
      case 'redo':
        try {
          const applied = action === 'undo' ? await db.undo() : await db.redo();
          return { status: applied ? 'applied' : 'empty', state: this.#undoState() };
        } catch (err) {
          if (err instanceof Error && err.name === 'NookUndoConflictError') {
            const e = err as Error & { collection?: string; id?: string; reason?: string };
            return {
              status: 'conflict',
              collection: e.collection ?? '',
              id: e.id ?? '',
              reason: e.reason ?? e.message,
              state: this.#undoState(),
            };
          }
          throw err;
        }
      case 'clearUndo':
        await db.clearUndo();
        return { state: this.#undoState() };
    }
  }

  #undoState(): { canUndo: boolean; canRedo: boolean } {
    return { canUndo: this.#db.canUndo, canRedo: this.#db.canRedo };
  }

  async #handleWatch(state: PortState, id: string): Promise<void> {
    try {
      if (!(await this.#authorize(state, this.#historyOp('watchHistory')))) {
        this.#respondError(state, id, {
          kind: 'forbidden',
          message: 'authorizer denied watchHistory',
        });
        return;
      }
      if (state.closed) return;
      state.unwatchHistory ??= watchCommits(this.#db, () => {
        if (state.closed) return;
        try {
          state.transport.postMessage({ type: 'history-ping', state: this.#undoState() });
        } catch {
          // The port is going away; draining releases the watch.
        }
      });
      state.transport.postMessage({ type: 'response', id, ok: true, value: this.#undoState() });
    } catch (err) {
      this.#respondError(state, id, serializeError(err));
    }
  }

  #refuseHello(state: PortState, message: string): void {
    this.#respondError(state, 'hello', { kind: 'schema', message });
    state.transport.close();
  }

  async #authorize(state: PortState, op: BridgeOp): Promise<boolean> {
    return Promise.resolve(this.#authorizer.authorize(state.sender, op));
  }

  async #handleQuery(
    state: PortState,
    req: Extract<ReturnType<typeof parseRequest>, { kind: 'query' }>,
  ): Promise<void> {
    try {
      let coll = this.#getCollection(req.collection);
      if (req.txId !== undefined) {
        coll = state.txs.collection(req.txId, req.collection) as CollectionHandle;
      }
      const op = bridgeOp(
        req.collection,
        req.op,
        req.payload,
        req.options,
        req.update,
        req.docs,
        undefined,
        this.#includes(req.collection, req.options),
        req.aggregate,
        req.search,
      );
      if (req.txId !== undefined) op.txId = req.txId;
      if (!(await this.#authorize(state, op))) {
        this.#respondError(state, req.id, {
          kind: 'forbidden',
          message: `authorizer denied ${req.op} on ${req.collection}`,
        });
        return;
      }
      const value = await this.#dispatch(coll, op);
      if (state.closed) return;
      state.transport.postMessage({ type: 'response', id: req.id, ok: true, value });
    } catch (err) {
      if (state.closed) return;
      this.#respondError(state, req.id, serializeError(err));
    }
  }

  async #handleSubscribe(
    state: PortState,
    req: Extract<ReturnType<typeof parseRequest>, { kind: 'subscribe' }>,
  ): Promise<void> {
    const { subscriptionId } = req;
    state.registering.set(subscriptionId, (state.registering.get(subscriptionId) ?? 0) + 1);
    let lq: LiveQueryHandle | undefined;
    try {
      const coll = this.#getCollection(req.collection);
      const op = bridgeOp(
        req.collection,
        'subscribe',
        req.filter,
        req.options,
        undefined,
        undefined,
        req.liveKind,
        this.#includes(req.collection, req.options),
        req.aggregate,
        req.search,
      );
      if (!(await this.#authorize(state, op))) {
        this.#respondError(state, req.id, {
          kind: 'forbidden',
          message: `authorizer denied subscribe on ${req.collection}`,
        });
        return;
      }
      if (req.liveKind === 'one') lq = coll.liveOne(req.filter, req.options);
      else if (req.liveKind === 'count') lq = coll.liveCount(req.filter);
      else if (req.liveKind === 'aggregate') {
        lq = coll.liveAggregate({ ...op.aggregate, filter: req.filter });
      } else if (req.liveKind === 'search') {
        lq = coll.liveSearch(op.search?.query ?? '', searchCall(op));
      } else lq = coll.live(req.filter, req.options);

      // The native registration is async: wait for the real initial snapshot,
      // otherwise a slow registration hands the renderer an empty result.
      await lq.ready();

      if (state.closed || state.cancelledWhileRegistering.has(subscriptionId)) {
        lq.dispose();
        return;
      }
      const live = lq;
      const initial = JSON.stringify({ ok: true, value: live.value });

      const handle: SubscriptionHandle = { dispose: () => {} };
      const current = (): boolean => !state.closed && state.subs.get(subscriptionId) === handle;
      const off = live.subscribe(
        (snapshot: unknown) => {
          if (!current()) return;
          state.transport.postMessage({
            type: 'subscribe-emit',
            subscriptionId,
            envelope: JSON.stringify({ ok: true, value: snapshot }),
          });
        },
        (e: unknown) => {
          if (!current()) return;
          const s = serializeError(e);
          state.transport.postMessage({
            type: 'subscribe-emit',
            subscriptionId,
            envelope: JSON.stringify({ ok: false, error: `[${s.kind}] ${s.message}` }),
          });
        },
      );
      handle.dispose = () => {
        off();
        live.dispose();
      };

      // A renderer reusing a subscriptionId replaces the old subscription;
      // release the old one or it keeps running with nobody listening.
      state.subs.get(subscriptionId)?.dispose();
      state.subs.set(subscriptionId, handle);

      state.transport.postMessage({
        type: 'response',
        id: req.id,
        ok: true,
        value: { subscriptionId, initialJson: initial },
      });
    } catch (err) {
      lq?.dispose();
      if (state.closed) return;
      this.#respondError(state, req.id, serializeError(err));
    } finally {
      const left = (state.registering.get(subscriptionId) ?? 1) - 1;
      if (left > 0) state.registering.set(subscriptionId, left);
      else {
        state.registering.delete(subscriptionId);
        state.cancelledWhileRegistering.delete(subscriptionId);
      }
    }
  }

  /**
   * Resolves the relations `options.include` names to the collections their
   * documents come from, so the authorizer sees them.
   *
   * @throws {NookInvalidArgError} when `include` is not an array of
   *   relation names of `collection`.
   */
  #includes(collection: string, options: QueryOptions | undefined): IncludedRelation[] | undefined {
    const include: unknown = options?.include;
    if (include === undefined) return undefined;
    if (!Array.isArray(include)) {
      throw new NookInvalidArgError('include must be an array of relation names');
    }
    const builder = this.#schema[collection];
    const relations: ReadonlyMap<string, { collection: string }> =
      builder === undefined ? new Map() : relationsOf(builder);
    return (include as unknown[]).map((name) => {
      const rel = typeof name === 'string' ? relations.get(name) : undefined;
      if (rel === undefined) {
        throw new NookInvalidArgError(
          `cannot include ${JSON.stringify(name)}: collection ${JSON.stringify(collection)} has no such relation`,
        );
      }
      return { relation: name as string, collection: rel.collection };
    });
  }

  /** Retrieves a collection handle; only names declared in the schema qualify. */
  #getCollection(collection: string): CollectionHandle {
    if (!Object.hasOwn(this.#schema, collection)) {
      throw new NookInvalidArgError(`unknown collection ${collection}`);
    }
    const coll = (this.#db as unknown as Record<string, unknown>)[collection];
    if (typeof coll !== 'object' || coll === null) {
      throw new NookInvalidArgError(`unknown collection ${collection}`);
    }
    return coll as CollectionHandle;
  }

  /** Runs an authorized operation: exactly the `op` the authorizer saw. */
  async #dispatch(coll: CollectionHandle, op: BridgeOp): Promise<unknown> {
    const filter = op.filter ?? {};
    switch (op.kind as QueryOp) {
      case 'insert':
        await coll.insert(op.doc);
        return undefined;
      case 'insertMany':
        return coll.insertMany(op.docs ?? []);
      case 'find':
        return coll.find(filter, op.options);
      case 'findOne':
        return coll.findOne(filter, op.options);
      case 'count':
        return coll.count(filter, op.options);
      case 'delete':
        return coll.delete(filter);
      case 'update':
        return coll.update(filter, op.update ?? {});
      case 'upsert':
        return coll.upsert(op.doc);
      case 'aggregate':
        return coll.aggregate({ ...op.aggregate, filter });
      case 'search':
        return coll.search(op.search?.query ?? '', searchCall(op));
    }
  }

  #drain(state: PortState): void {
    if (state.closed) return;
    state.closed = true;
    state.unwatchHistory?.();
    state.unwatchHistory = undefined;
    state.txs.dispose();
    for (const [, handle] of state.subs) handle.dispose();
    state.subs.clear();
    this.#ports.delete(state);
  }
}
