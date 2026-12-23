import {
  assertCollectionNamesAllowed,
  defineHistoryMembers,
  HISTORY_MEMBER_NAMES,
  makeHistoryMembers,
  liveSearchOptionsJson,
  LiveQuery,
  liveOneFilter,
  type LiveNative,
  NookError,
  RESERVED_COLLECTION_NAMES,
  serializeAggregate,
  serializeMutationFilter,
  serializeSearchOptions,
  serializeUpdate,
  withDocumentIndex,
} from 'nookdb/schema';
import type {
  AttachmentField,
  AttachmentMeta,
  AggregateRow,
  AggregateSpec,
  Collection,
  ExactAggregateSpec,
  CollectionBuilderLike,
  RelationsOf,
  Filter,
  HistoryMembers,
  InsertDoc,
  QueryOptions,
  SchemaShape,
  SearchHit,
  SearchOptions,
  UpdateOps,
  UpsertResult,
} from 'nookdb/schema';

import { mapBridgeError } from '../shared/errors.js';
import { rpc } from '../shared/rpc.js';
import type { QueryOp } from '../shared/wire.js';
import type { RpcDispatcher } from '../shared/rpc.js';
import { remoteLiveNative } from './livenative.js';
import { remoteHistoryBackend } from './history.js';
import { makeRemoteTransaction, type RemoteTransaction } from './transaction.js';
import type { Transport } from '../shared/wire.js';

/** Serializes QueryOptions to the wire optionsJson (public object form), or undefined. */
function serialize(options?: QueryOptions): string | undefined {
  return options ? JSON.stringify(options) : undefined;
}

/** The content a renderer's `putAttachment` accepts: bytes or a `Blob` / `File`. */
export type RemoteAttachmentData = Uint8Array | ArrayBuffer | Blob;

/** An attachment read in a renderer by `getAttachment`. */
export interface RemoteStoredAttachment {
  readonly meta: AttachmentMeta;
  readonly data: Uint8Array;
}

/**
 * The attachment methods of a renderer collection. Content travels over
 * the bridge as transferred `ArrayBuffer`s, 1 MiB at a time, never as
 * base64 or JSON.
 */
export interface RemoteAttachmentMethods<TDoc> {
  /**
   * Stores `data` as the attachment `field` of the document `id`, like the
   * main-process `putAttachment`. A `File` gives the default name and MIME
   * type. The authorizer sees one `putAttachment` with the declared size,
   * MIME type and name before any content is sent.
   */
  putAttachment(
    id: string,
    field: AttachmentField<TDoc>,
    data: RemoteAttachmentData,
    options?: { name?: string; mime?: string },
  ): Promise<AttachmentMeta>;
  /** The attachment `field` of the document `id` with its content, or `null`. */
  getAttachment(id: string, field: AttachmentField<TDoc>): Promise<RemoteStoredAttachment | null>;
  /** Clears the attachment `field` of the document `id`; `false` when there was none. */
  removeAttachment(id: string, field: AttachmentField<TDoc>): Promise<boolean>;
}

/**
 * A collection as seen from a renderer: the main-process
 * {@link Collection} without `explain()`, `explainAggregate()`,
 * `explainSearch()` and `openAttachmentStream()`, which run in the main
 * process only, and with the renderer's attachment methods (bytes or a
 * `Blob` in, a `Uint8Array` out).
 */
export type RemoteCollection<TDoc, TRel = Record<never, never>> = Omit<
  Collection<TDoc, TRel>,
  | 'explain'
  | 'explainAggregate'
  | 'explainSearch'
  | 'openAttachmentStream'
  | 'putAttachment'
  | 'getAttachment'
  | 'removeAttachment'
> &
  RemoteAttachmentMethods<TDoc>;

/** Size of the parts an upload is sent in. */
const UPLOAD_CHUNK = 1024 * 1024;

/** Sends `env` and unwraps the response, throwing the typed error on failure. */
async function call<T>(
  dispatcher: RpcDispatcher,
  env: Parameters<RpcDispatcher['send']>[0],
  onData?: (data: ArrayBuffer) => void,
): Promise<T> {
  const r = await dispatcher.send(env, onData === undefined ? {} : { onData });
  if (r.ok) return r.value as T;
  throw mapBridgeError(r.error);
}

/**
 * The renderer's attachment methods of the collection `collName`. With
 * `txId` every request runs inside that renderer transaction (the methods
 * of `tx.<collection>`): a put or remove is written only if it commits, and
 * a get sees the transaction's own writes.
 */
export function remoteAttachmentMethods<TDoc>(
  dispatcher: RpcDispatcher,
  collName: string,
  txId?: string,
): RemoteAttachmentMethods<TDoc> {
  const inTx = txId === undefined ? {} : { txId };
  return {
    async putAttachment(id, field, data, options = {}) {
      let size: number;
      let part: (start: number, end: number) => Promise<ArrayBuffer>;
      let name = options.name;
      let mime = options.mime;
      if (data instanceof Uint8Array) {
        size = data.byteLength;
        // `Uint8Array#slice` copies, so transferring the part never detaches
        // `data`. Called through the prototype: a Node `Buffer`'s own `slice`
        // returns a view of its (possibly pooled, larger) memory.
        part = (a, b) => Promise.resolve(Uint8Array.prototype.slice.call(data, a, b).buffer);
      } else if (data instanceof ArrayBuffer) {
        size = data.byteLength;
        part = (a, b) => Promise.resolve(data.slice(a, b));
      } else if (typeof Blob !== 'undefined' && data instanceof Blob) {
        size = data.size;
        // Read one part at a time: a large file is never held whole.
        part = (a, b) => data.slice(a, b).arrayBuffer();
        if (name === undefined && typeof (data as File).name === 'string') {
          name = (data as File).name;
        }
        if (mime === undefined && data.type !== '') mime = data.type;
      } else {
        throw mapBridgeError({
          kind: 'invalid_arg',
          message: 'putAttachment data must be a Uint8Array, ArrayBuffer or Blob',
        });
      }
      const { uploadId } = await call<{ uploadId: string }>(dispatcher, {
        type: 'attachment-put',
        id: '',
        collection: collName,
        docId: id,
        field,
        size,
        name,
        mime,
        ...inTx,
      });
      try {
        for (let at = 0; at < size; at += UPLOAD_CHUNK) {
          const buf = await part(at, Math.min(at + UPLOAD_CHUNK, size));
          dispatcher.post({ type: 'attachment-chunk', uploadId, data: buf }, [buf]);
        }
      } catch (err) {
        dispatcher.post({ type: 'attachment-put-abort', uploadId });
        throw err;
      }
      return call<AttachmentMeta>(dispatcher, { type: 'attachment-put-end', id: '', uploadId });
    },
    async getAttachment(id, field) {
      const parts: Uint8Array[] = [];
      let size = 0;
      const meta = await call<AttachmentMeta | null>(
        dispatcher,
        { type: 'attachment-get', id: '', collection: collName, docId: id, field, ...inTx },
        (data) => {
          parts.push(new Uint8Array(data));
          size += data.byteLength;
        },
      );
      if (meta === null) return null;
      if (parts.length === 1 && parts[0] !== undefined) return { meta, data: parts[0] };
      const data = new Uint8Array(size);
      let at = 0;
      for (const p of parts) {
        data.set(p, at);
        at += p.byteLength;
      }
      return { meta, data };
    },
    async removeAttachment(id, field) {
      return call<boolean>(dispatcher, {
        type: 'attachment-remove',
        id: '',
        collection: collName,
        docId: id,
        field,
        ...inTx,
      });
    },
  };
}

/**
 * The handle returned by `connectNook` in a renderer: one typed
 * {@link RemoteCollection} per schema collection, plus `close()` / `disconnect()`
 * (both close the bridge transport; neither closes the main-process
 * database), and the change log and undo members of the main-process
 * database (`changes`, `changeLog`, `undo`, `redo`, `canUndo`, `canRedo`,
 * `onUndoChange`, `clearUndo`), and `transaction(cb, options)`. Other
 * database-level operations such as `backup`, `restore` and migrations run
 * in the main process only and are not part of this type.
 *
 * In a renderer, `canUndo` / `canRedo` are kept current while an
 * `onUndoChange` listener is registered (as `useUndo` does), and after each
 * `undo()` / `redo()` / `clearUndo()` made from it.
 */
export type RemoteDatabase<TSchema extends SchemaShape> = {
  readonly [K in keyof TSchema]: RemoteCollection<TSchema[K]['$type'], RelationsOf<TSchema, K>>;
} & {
  /** Closes the bridge transport. Same as {@link disconnect}. */
  close(): void;
  /** Closes the bridge transport. The main-process database stays open. */
  disconnect(): void;
  /**
   * Runs `cb` in one write transaction on the host, as `db.transaction`
   * does in the main process: `tx.<collection>` reads see the
   * transaction's own writes, everything commits together when `cb`
   * resolves, and nothing is written when it throws. Every `tx` call goes
   * through the host's authorizer. The host rolls the transaction back on
   * its own when it stays open longer than its transaction timeout
   * (30 s by default) or the window closes or reloads. One transaction is
   * one undo step; `{ undoable: false }` keeps it out of the history.
   * Transactions do not nest: one started inside `cb` is independent.
   */
  transaction: RemoteTransaction<TSchema>;
} & HistoryMembers<TSchema>;

/** The members of {@link RemoteDatabase} other than its collections. */
type RemoteDatabaseMember = keyof RemoteDatabase<Record<never, never>>;

/** Remote handle members a collection name must not shadow. */
const REMOTE_DATABASE_MEMBERS = [
  'close',
  'disconnect',
  'transaction',
  ...HISTORY_MEMBER_NAMES,
] as const satisfies readonly RemoteDatabaseMember[];

/**
 * Throws `NookSchemaError` when a schema collection would shadow a member
 * of the renderer handle, or of the main-process handle (such a schema
 * cannot be opened in the main process either).
 */
export function assertRemoteCollectionNamesAllowed(schema: SchemaShape): void {
  assertCollectionNamesAllowed(schema, [...RESERVED_COLLECTION_NAMES, ...REMOTE_DATABASE_MEMBERS]);
}

/**
 * Builds a typed `Collection<TDoc>` proxy that routes ops over the
 * bridge. Matches the `Collection<TDoc>` shape exactly so existing
 * app code (`db.users.find(...)`, `db.users.live(...).subscribe(...)`)
 * is byte-identical to its main-process form.
 *
 * Default-filling (UUID v7 + `.default()`) happens in the main process:
 * the host fills the documents of `insert` / `insertMany` / `upsert`
 * before its authorizer sees them, so a renderer write stores the same
 * document as the same write made in the main process.
 */
export function makeRemoteCollection<TDoc>(
  dispatcher: RpcDispatcher,
  live: LiveNative,
  collName: string,
  // Fixes `TDoc` for the returned collection; `liveOne` reads its id field.
  builder: CollectionBuilderLike<TDoc>,
): RemoteCollection<TDoc> {
  const impl = {
    ...remoteQueries<TDoc>(dispatcher, collName),
    ...remoteAttachmentMethods<TDoc>(dispatcher, collName),
    live(filter: Filter<TDoc> = {}, options?: QueryOptions): LiveQuery<TDoc> {
      return new LiveQuery<TDoc>(live, collName, filter, serialize(options));
    },
    liveOne(
      idOrFilter: string | Filter<TDoc>,
      options?: QueryOptions,
    ): LiveQuery<TDoc, TDoc | null> {
      const filter = liveOneFilter(builder, idOrFilter);
      return new LiveQuery<TDoc, TDoc | null>(live, collName, filter, serialize(options), 'one');
    },
    liveCount(filter: Filter<TDoc> = {}): LiveQuery<TDoc, number> {
      return new LiveQuery<TDoc, number>(live, collName, filter, undefined, 'count');
    },
    liveAggregate<const S extends AggregateSpec<TDoc>>(
      spec: ExactAggregateSpec<S>,
    ): LiveQuery<TDoc, AggregateRow<TDoc, S>[]> {
      const { specJson } = serializeAggregate(spec);
      const filter = ((spec as { filter?: unknown }).filter ?? {}) as Record<string, unknown>;
      return new LiveQuery<TDoc, AggregateRow<TDoc, S>[]>(
        live,
        collName,
        filter,
        specJson,
        'aggregate',
      );
    },
    liveSearch(query: string, options?: SearchOptions<TDoc>): LiveQuery<TDoc, SearchHit<TDoc>[]> {
      return new LiveQuery<TDoc, SearchHit<TDoc>[]>(
        live,
        collName,
        options?.filter ?? {},
        liveSearchOptionsJson(query, options as SearchOptions<never> | undefined),
        'search',
      );
    },
  };
  // The typed signatures (generic over `include`) are on `Collection`.
  return impl as unknown as RemoteCollection<TDoc>;
}

/**
 * The one-request methods of a remote collection (everything but the live
 * queries), each one request to the host. With `txId` every request runs
 * inside that renderer transaction: these are then the methods of
 * `tx.<collection>` in a renderer's `db.transaction(cb)`.
 */
export function remoteQueries<TDoc>(
  dispatcher: RpcDispatcher,
  collName: string,
  txId?: string,
): Record<string, (...args: never[]) => Promise<unknown>> {
  const call = <T>(op: QueryOp, argsJson: string, optionsJson?: string): Promise<T> =>
    rpc<T>(dispatcher, op, collName, argsJson, optionsJson, txId);
  return {
    async insert(doc: InsertDoc<TDoc>): Promise<void> {
      await call<void>('insert', JSON.stringify(doc));
    },
    async insertMany(docs: readonly InsertDoc<TDoc>[]): Promise<string[]> {
      // One request: the main process inserts the batch in one transaction.
      try {
        return await call<string[]>('insertMany', JSON.stringify(docs));
      } catch (err) {
        throw err instanceof NookError ? withDocumentIndex(err) : err;
      }
    },
    async find(filter: Filter<TDoc> = {}, options?: QueryOptions): Promise<TDoc[]> {
      return call<TDoc[]>('find', JSON.stringify(filter), serialize(options));
    },
    async findOne(filter: Filter<TDoc> = {}, options?: QueryOptions): Promise<TDoc | null> {
      return call<TDoc | null>('findOne', JSON.stringify(filter), serialize(options));
    },
    async count(filter: Filter<TDoc> = {}, options?: QueryOptions): Promise<number> {
      return call<number>('count', JSON.stringify(filter), serialize(options));
    },
    async delete(filter?: Filter<TDoc>): Promise<number> {
      return call<number>(
        'delete',
        arguments.length === 0 ? '{}' : serializeMutationFilter(filter),
      );
    },
    async aggregate<const S extends AggregateSpec<TDoc>>(
      spec: ExactAggregateSpec<S>,
    ): Promise<AggregateRow<TDoc, S>[]> {
      // The filter travels as the op's argument, the rest as its options.
      const { filterJson, specJson } = serializeAggregate(spec);
      return call<AggregateRow<TDoc, S>[]>('aggregate', filterJson, specJson);
    },
    async update(filter: Filter<TDoc>, ops: UpdateOps<TDoc>): Promise<number> {
      // One request: the main process applies it in a single transaction.
      const argsJson = `{"filter":${serializeMutationFilter(filter)},"ops":${serializeUpdate(ops)}}`;
      return call<number>('update', argsJson);
    },
    async upsert(doc: InsertDoc<TDoc>): Promise<UpsertResult> {
      return call<UpsertResult>('upsert', JSON.stringify(doc));
    },
    async search(query: string, options?: SearchOptions<TDoc>): Promise<SearchHit<TDoc>[]> {
      // One request: `{ query, filter }` as arguments, pagination and
      // fields as options.
      const { filter, ...rest } = options ?? {};
      const argsJson = JSON.stringify({ query, filter: filter ?? {} });
      return call<SearchHit<TDoc>[]>('search', argsJson, serializeSearchOptions(rest));
    },
  };
}

/**
 * Wraps the bridge transport + dispatcher + schema into a typed
 * {@link RemoteDatabase} handle. Each schema collection becomes a remote
 * collection proxy.
 */
export function makeRemoteDatabase<TSchema extends SchemaShape>(
  transport: Transport,
  dispatcher: RpcDispatcher,
  schema: TSchema,
): RemoteDatabase<TSchema> {
  assertRemoteCollectionNamesAllowed(schema);
  const live = remoteLiveNative(transport, dispatcher);
  const history = makeHistoryMembers<TSchema>(remoteHistoryBackend(dispatcher));
  const handle: Record<string, unknown> = {
    disconnect(): void {
      history.control.dispose();
      transport.close();
    },
    close(): void {
      history.control.dispose();
      transport.close();
    },
  };
  defineHistoryMembers(handle, history.members);
  handle.transaction = makeRemoteTransaction(dispatcher, schema, (collName, txId) => ({
    ...remoteQueries(dispatcher, collName, txId),
    ...(remoteAttachmentMethods(dispatcher, collName, txId) as unknown as Record<
      string,
      (...args: never[]) => Promise<unknown>
    >),
  }));
  for (const [collName, builder] of Object.entries(schema)) {
    handle[collName] = makeRemoteCollection(dispatcher, live, collName, builder);
  }
  return handle as RemoteDatabase<TSchema>;
}

// Compile-time guard: every non-collection member of `RemoteDatabase` is
// reserved, so a collection can never shadow one.
type _Equals<A, B> =
  (<G>() => G extends A ? 1 : 2) extends <G>() => G extends B ? 1 : 2 ? true : false;
type _AssertTrue<T extends true> = T;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _RemoteMembersReserved = _AssertTrue<
  _Equals<(typeof REMOTE_DATABASE_MEMBERS)[number], RemoteDatabaseMember>
>;
