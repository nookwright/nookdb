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
 * Renderer transactions (`tx` envelopes, and queries or attachment
 * operations carrying a `txId`) are kept per port by `PortTransactions`
 * (see `transactions.ts`).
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
  applyDefaults,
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
  AttachmentOpKind,
  BridgeAttachment,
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
  /** Attachment uploads in progress, by host-chosen upload id. */
  uploads: Map<string, Upload>;
}

/** An attachment upload: authorized, receiving its parts. */
interface Upload {
  collection: string;
  docId: string;
  field: string;
  size: number;
  name: string | undefined;
  mime: string | undefined;
  parts: Uint8Array[];
  received: number;
  /** Set when a part did not fit the declared size; reported at the end. */
  error: string | undefined;
  /** The renderer transaction the put runs in; undefined outside one. */
  txId: string | undefined;
}

/** Default of {@link HostOptions.maxSubscriptions}. */
export const DEFAULT_MAX_SUBSCRIPTIONS = 1024;

/** Uploads one port may have in progress at once. */
const MAX_UPLOADS_PER_PORT = 4;

/** The default `maxAttachmentSize` of a nookdb database (64 MiB). */
const DEFAULT_MAX_ATTACHMENT_SIZE = 64 * 1024 * 1024;

/** Size of the parts an attachment read inside a transaction is sent in. */
const DOWNLOAD_CHUNK = 1024 * 1024;

/** Options of the {@link Host} constructor (all optional). */
export interface HostOptions {
  /** Limits on renderer transactions (see `openHost`'s `transactions`). */
  transactions?: HostTransactionOptions;
  /**
   * The `maxAttachmentSize` the database was opened with (default 64 MiB).
   * An upload declaring more is refused before any part is sent.
   */
  maxAttachmentSize?: number;
  /**
   * Live subscriptions one renderer connection may hold at once (default
   * {@link DEFAULT_MAX_SUBSCRIPTIONS}). One more is refused with
   * `NookInvalidArgError`; replacing or cancelling one frees its place.
   */
  maxSubscriptions?: number;
}

/**
 * For each collection, the other collections a delete in it may also write
 * to: those referencing it with `onDelete: 'cascade'` (followed
 * transitively, since their deletes cascade in turn) or `'setNull'`.
 */
function deleteCascades(schema: SchemaShape): Map<string, string[]> {
  const referrers = new Map<string, { collection: string; onDelete: string }[]>();
  for (const [collection, builder] of Object.entries(schema)) {
    const fields = (builder as { _fields?: Record<string, unknown> })._fields ?? {};
    for (const field of Object.values(fields)) {
      const ref = (field as { _state?: { ref?: { collection: string; onDelete?: string } } })._state
        ?.ref;
      if (ref === undefined) continue;
      const onDelete = ref.onDelete ?? 'restrict';
      if (onDelete === 'restrict') continue;
      const list = referrers.get(ref.collection) ?? [];
      list.push({ collection, onDelete });
      referrers.set(ref.collection, list);
    }
  }
  const out = new Map<string, string[]>();
  for (const start of Object.keys(schema)) {
    const reached = new Set<string>();
    const expanded = new Set<string>([start]);
    const queue = [start];
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      for (const r of referrers.get(next) ?? []) {
        reached.add(r.collection);
        if (r.onDelete === 'cascade' && !expanded.has(r.collection)) {
          expanded.add(r.collection);
          queue.push(r.collection);
        }
      }
    }
    reached.delete(start);
    if (reached.size > 0) out.set(start, [...reached].sort());
  }
  return out;
}

/** The metadata an attachment field holds. */
interface AttachmentMetaLike {
  name: string;
  mime: string;
  size: number;
  sha256: string;
  id: string;
}

/** The web stream the main-process `openAttachmentStream` returns. */
interface AttachmentStreamHandle {
  meta: AttachmentMetaLike;
  stream: ReadableStream<Uint8Array>;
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
  NookEncryptionError: 'encryption',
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
  putAttachment(
    id: string,
    field: string,
    data: Uint8Array,
    options: { name?: string; mime?: string },
  ): Promise<unknown>;
  openAttachmentStream(id: string, field: string): Promise<AttachmentStreamHandle | null>;
  /** Inside a transaction only (transaction collections have no stream). */
  getAttachment(
    id: string,
    field: string,
  ): Promise<{ meta: AttachmentMetaLike; data: Uint8Array } | null>;
  removeAttachment(id: string, field: string): Promise<boolean>;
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
  readonly #maxAttachmentSize: number;
  readonly #maxSubscriptions: number;
  readonly #cascades: Map<string, string[]>;

  constructor(
    db: SchemaDatabase<TSchema>,
    schema: TSchema,
    authorizer: Authorizer,
    history?: HostHistoryOptions,
    options?: HostOptions,
  ) {
    this.#txLimits = resolveTransactionOptions(options?.transactions);
    this.#db = db;
    this.#schema = schema;
    this.#expectedDescriptor = canonicalize(JSON.parse(toDescriptor(schema as never)) as unknown);
    this.#authorizer = authorizer;
    this.#undoCollections = [...(history?.undoCollections ?? Object.keys(schema))];
    this.#maxAttachmentSize = options?.maxAttachmentSize ?? DEFAULT_MAX_ATTACHMENT_SIZE;
    const maxSubscriptions = options?.maxSubscriptions ?? DEFAULT_MAX_SUBSCRIPTIONS;
    if (!Number.isSafeInteger(maxSubscriptions) || maxSubscriptions < 1) {
      throw new NookInvalidArgError(
        `maxSubscriptions must be a positive integer, got ${String(maxSubscriptions)}`,
      );
    }
    this.#maxSubscriptions = maxSubscriptions;
    this.#cascades = deleteCascades(schema);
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
      txs: new PortTransactions(this.#db, this.#txLimits),
      uploads: new Map(),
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
        this.#refuseHello(
          state,
          'descriptor mismatch: the schema passed to connectNook differs from the schema the ' +
            'main process opened the database with. Import the same schema module in both ' +
            '(a renderer bundle built from an older schema also causes this)',
        );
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
      case 'attachment-put':
        await this.#handlePutBegin(state, req);
        return;
      case 'attachment-chunk':
        // Synchronous, so parts are taken in the order they were posted.
        this.#handleChunk(state, req.uploadId, req.data);
        return;
      case 'attachment-put-end':
        await this.#handlePutEnd(state, req.id, req.uploadId);
        return;
      case 'attachment-put-abort':
        state.uploads.delete(req.uploadId);
        return;
      case 'attachment-get':
        await this.#handleGet(state, req);
        return;
      case 'attachment-remove':
        await this.#handleRemove(state, req);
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

  /**
   * The authorizer's view of an attachment operation; `txId` when it runs
   * inside a renderer transaction.
   */
  #attachmentOp(
    collection: string,
    kind: AttachmentOpKind,
    attachment: BridgeAttachment,
    txId: string | undefined,
  ): BridgeOp {
    const op: BridgeOp = { collection, kind, attachment };
    if (txId !== undefined) op.txId = txId;
    return op;
  }

  /**
   * The collection an operation runs on: the database's, or with `txId`
   * the one bound to that renderer transaction of `state`.
   *
   * @throws {NookInvalidArgError} for a collection the schema does not declare.
   * @throws {NookTransactionError} when `txId` is not open on this port.
   */
  #collectionFor(state: PortState, collection: string, txId: string | undefined): CollectionHandle {
    const coll = this.#getCollection(collection);
    if (txId === undefined) return coll;
    return state.txs.collection(txId, collection) as CollectionHandle;
  }

  /** The largest upload `collection.field` accepts. */
  #attachmentLimit(collection: string, field: string): number {
    const builder = this.#schema[collection] as
      | { _fields: Record<string, { _state: { type: string; maxSize?: number } } | undefined> }
      | undefined;
    const st =
      builder !== undefined && Object.hasOwn(builder._fields, field)
        ? builder._fields[field]?._state
        : undefined;
    if (st?.type !== 'attachment') {
      throw new NookInvalidArgError(
        `collection ${JSON.stringify(collection)} has no attachment field ${JSON.stringify(field)}`,
      );
    }
    return Math.min(st.maxSize ?? Infinity, this.#maxAttachmentSize);
  }

  #forbidden(state: PortState, id: string, kind: string, collection: string): void {
    this.#respondError(state, id, {
      kind: 'forbidden',
      message: `authorizer denied ${kind} on ${collection}`,
    });
  }

  async #handlePutBegin(
    state: PortState,
    req: Extract<ParsedRequest, { kind: 'attachment-put' }>,
  ): Promise<void> {
    try {
      // Fails early when the transaction is not open.
      this.#collectionFor(state, req.collection, req.txId);
      const limit = this.#attachmentLimit(req.collection, req.field);
      if (req.size > limit) {
        throw new NookInvalidArgError(
          `attachment too large: ${String(req.size)} bytes exceeds the ${String(limit)}-byte limit of ${req.collection}.${req.field}`,
        );
      }
      if (state.uploads.size >= MAX_UPLOADS_PER_PORT) {
        throw new NookInvalidArgError(
          `too many attachment uploads in progress (at most ${String(MAX_UPLOADS_PER_PORT)})`,
        );
      }
      const attachment: BridgeAttachment = { docId: req.docId, field: req.field, size: req.size };
      if (req.mime !== undefined) attachment.mime = req.mime;
      if (req.name !== undefined) attachment.name = req.name;
      const op = this.#attachmentOp(req.collection, 'putAttachment', attachment, req.txId);
      if (!(await this.#authorize(state, op))) {
        this.#forbidden(state, req.id, 'putAttachment', req.collection);
        return;
      }
      if (state.closed) return;
      const uploadId = `u-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      state.uploads.set(uploadId, {
        collection: req.collection,
        docId: req.docId,
        field: req.field,
        size: req.size,
        name: req.name,
        mime: req.mime,
        parts: [],
        received: 0,
        error: undefined,
        txId: req.txId,
      });
      state.transport.postMessage({ type: 'response', id: req.id, ok: true, value: { uploadId } });
    } catch (err) {
      if (state.closed) return;
      this.#respondError(state, req.id, serializeError(err));
    }
  }

  #handleChunk(state: PortState, uploadId: string, data: Uint8Array): void {
    const upload = state.uploads.get(uploadId);
    if (upload === undefined || upload.error !== undefined) return;
    if (upload.received + data.byteLength > upload.size) {
      // Free what was received; the end reports the error.
      upload.parts = [];
      upload.error = `attachment upload sent more than the ${String(upload.size)} bytes it declared`;
      return;
    }
    upload.parts.push(data);
    upload.received += data.byteLength;
  }

  async #handlePutEnd(state: PortState, id: string, uploadId: string): Promise<void> {
    const upload = state.uploads.get(uploadId);
    state.uploads.delete(uploadId);
    try {
      if (upload === undefined) {
        throw new NookInvalidArgError(
          `no attachment upload ${JSON.stringify(uploadId)} in progress`,
        );
      }
      if (upload.error !== undefined) throw new NookInvalidArgError(upload.error);
      if (upload.received !== upload.size) {
        throw new NookInvalidArgError(
          `attachment upload ended after ${String(upload.received)} of the ${String(upload.size)} bytes it declared`,
        );
      }
      const data =
        upload.parts.length === 1 && upload.parts[0] !== undefined
          ? upload.parts[0]
          : Buffer.concat(upload.parts, upload.received);
      upload.parts = [];
      const options: { name?: string; mime?: string } = {};
      if (upload.name !== undefined) options.name = upload.name;
      if (upload.mime !== undefined) options.mime = upload.mime;
      const coll = this.#collectionFor(state, upload.collection, upload.txId);
      const meta = await coll.putAttachment(upload.docId, upload.field, data, options);
      if (state.closed) return;
      state.transport.postMessage({ type: 'response', id, ok: true, value: meta });
    } catch (err) {
      if (state.closed) return;
      this.#respondError(state, id, serializeError(err));
    }
  }

  async #handleGet(
    state: PortState,
    req: Extract<ParsedRequest, { kind: 'attachment-get' | 'attachment-remove' }>,
  ): Promise<void> {
    if (req.txId !== undefined) {
      await this.#handleTxGet(state, req, req.txId);
      return;
    }
    let opened: AttachmentStreamHandle | null = null;
    try {
      const coll = this.#getCollection(req.collection);
      this.#attachmentLimit(req.collection, req.field);
      opened = await coll.openAttachmentStream(req.docId, req.field);
      const attachment: BridgeAttachment = { docId: req.docId, field: req.field };
      if (opened !== null) {
        attachment.size = opened.meta.size;
        attachment.mime = opened.meta.mime;
        attachment.name = opened.meta.name;
      }
      const op = this.#attachmentOp(req.collection, 'getAttachment', attachment, undefined);
      if (!(await this.#authorize(state, op))) {
        // Release the stream opened only to read the metadata.
        await opened?.stream.cancel().catch(() => undefined);
        opened = null;
        this.#forbidden(state, req.id, 'getAttachment', req.collection);
        return;
      }
      if (state.closed) {
        await opened?.stream.cancel().catch(() => undefined);
        return;
      }
      if (opened === null) {
        if (!state.closed) {
          state.transport.postMessage({ type: 'response', id: req.id, ok: true, value: null });
        }
        return;
      }
      const { meta } = opened;
      const reader = opened.stream.getReader();
      opened = null;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (state.closed) return;
          // An exact copy: the part may be a view into a larger buffer.
          const data = value.buffer.slice(
            value.byteOffset,
            value.byteOffset + value.byteLength,
          ) as ArrayBuffer;
          state.transport.postMessage({ type: 'attachment-data', id: req.id, data });
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
      if (state.closed) return;
      state.transport.postMessage({ type: 'response', id: req.id, ok: true, value: meta });
    } catch (err) {
      void opened?.stream.cancel();
      if (state.closed) return;
      this.#respondError(state, req.id, serializeError(err));
    }
  }

  /**
   * An attachment read inside a renderer transaction. The transaction's
   * view (its own uncommitted puts included) is read in full, the
   * authorizer sees its metadata, and only then is the content sent, in
   * 1 MiB parts like a streamed read.
   */
  async #handleTxGet(
    state: PortState,
    req: Extract<ParsedRequest, { kind: 'attachment-get' | 'attachment-remove' }>,
    txId: string,
  ): Promise<void> {
    try {
      const coll = this.#collectionFor(state, req.collection, txId);
      this.#attachmentLimit(req.collection, req.field);
      const stored = await coll.getAttachment(req.docId, req.field);
      const attachment: BridgeAttachment = { docId: req.docId, field: req.field };
      if (stored !== null) {
        attachment.size = stored.meta.size;
        attachment.mime = stored.meta.mime;
        attachment.name = stored.meta.name;
      }
      const op = this.#attachmentOp(req.collection, 'getAttachment', attachment, txId);
      if (!(await this.#authorize(state, op))) {
        this.#forbidden(state, req.id, 'getAttachment', req.collection);
        return;
      }
      if (state.closed) return;
      if (stored !== null) {
        const { data } = stored;
        for (let at = 0; at < data.byteLength; at += DOWNLOAD_CHUNK) {
          if (state.closed) return;
          const end = Math.min(at + DOWNLOAD_CHUNK, data.byteLength);
          // An exact copy: `data` may be a view into a larger buffer.
          const part = data.buffer.slice(
            data.byteOffset + at,
            data.byteOffset + end,
          ) as ArrayBuffer;
          state.transport.postMessage({ type: 'attachment-data', id: req.id, data: part });
        }
      }
      if (state.closed) return;
      state.transport.postMessage({
        type: 'response',
        id: req.id,
        ok: true,
        value: stored?.meta ?? null,
      });
    } catch (err) {
      if (state.closed) return;
      this.#respondError(state, req.id, serializeError(err));
    }
  }

  async #handleRemove(
    state: PortState,
    req: Extract<ParsedRequest, { kind: 'attachment-get' | 'attachment-remove' }>,
  ): Promise<void> {
    try {
      const coll = this.#collectionFor(state, req.collection, req.txId);
      this.#attachmentLimit(req.collection, req.field);
      const op = this.#attachmentOp(
        req.collection,
        'removeAttachment',
        { docId: req.docId, field: req.field },
        req.txId,
      );
      if (!(await this.#authorize(state, op))) {
        this.#forbidden(state, req.id, 'removeAttachment', req.collection);
        return;
      }
      const value = await coll.removeAttachment(req.docId, req.field);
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
          collections: collections,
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

  /**
   * Fills the generated id and the schema defaults of the documents an
   * `insert`, `insertMany` or `upsert` writes, here in the main process
   * (function defaults run here, never in the renderer). The authorizer then
   * sees, and the collection stores, the same complete documents a
   * main-process write of the same input would store.
   */
  #fillDefaults(op: BridgeOp): void {
    const builder = this.#schema[op.collection];
    if (builder === undefined) return;
    const fill = (doc: unknown): Record<string, unknown> =>
      applyDefaults(builder, doc as Record<string, unknown>);
    if (op.kind === 'insertMany') op.docs = (op.docs ?? []).map(fill);
    else if (DOC_OPS.has(op.kind) && op.doc !== undefined) op.doc = fill(op.doc);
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
      this.#fillDefaults(op);
      const cascades = req.op === 'delete' ? this.#cascades.get(req.collection) : undefined;
      if (cascades !== undefined) op.cascades = [...cascades];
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
    // Bound what one connection can make the main process hold. A reused id
    // replaces its subscription, so it takes no new place.
    let inFlight = 0;
    for (const n of state.registering.values()) inFlight += n;
    if (!state.subs.has(subscriptionId) && state.subs.size + inFlight >= this.#maxSubscriptions) {
      this.#respondError(state, req.id, {
        kind: 'invalid_arg',
        message: `too many subscriptions: this connection already has ${String(this.#maxSubscriptions)}`,
      });
      return;
    }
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
    const suppliedFilter = op.filter;
    // An authorizer may have changed the parsed operation.
    if ((op.kind === 'delete' || op.kind === 'update') && suppliedFilter == null) {
      throw new NookInvalidArgError(`missing filter for ${op.kind}`);
    }
    const filter = suppliedFilter ?? {};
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
    state.uploads.clear();
    this.#ports.delete(state);
  }
}
