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
  serializeSearchOptions,
  serializeUpdate,
  withDocumentIndex,
} from 'nookdb/schema';
import type {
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

import { rpc } from '../shared/rpc.js';
import type { RpcDispatcher } from '../shared/rpc.js';
import { remoteLiveNative } from './livenative.js';
import { remoteHistoryBackend } from './history.js';
import type { Transport } from '../shared/wire.js';

/** Serializes QueryOptions to the wire optionsJson (public object form), or undefined. */
function serialize(options?: QueryOptions): string | undefined {
  return options ? JSON.stringify(options) : undefined;
}

/**
 * A collection as seen from a renderer: the main-process
 * {@link Collection} without `explain()`, `explainAggregate()` and
 * `explainSearch()`, which run in the main process only.
 */
export type RemoteCollection<TDoc, TRel = Record<never, never>> = Omit<
  Collection<TDoc, TRel>,
  'explain' | 'explainAggregate' | 'explainSearch'
>;

/**
 * The handle returned by `connectNook` in a renderer: one typed
 * {@link RemoteCollection} per schema collection, plus `close()` / `disconnect()`
 * (both close the bridge transport; neither closes the main-process
 * database), and the change log and undo members of the main-process
 * database (`changes`, `changeLog`, `undo`, `redo`, `canUndo`, `canRedo`,
 * `onUndoChange`, `clearUndo`). Other database-level operations such as
 * `backup`, `restore`, migrations and `transaction` run in the main
 * process only and are not part of this type.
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
} & HistoryMembers<TSchema>;

/** The members of {@link RemoteDatabase} other than its collections. */
type RemoteDatabaseMember = keyof RemoteDatabase<Record<never, never>>;

/** Remote handle members a collection name must not shadow. */
const REMOTE_DATABASE_MEMBERS = [
  'close',
  'disconnect',
  ...HISTORY_MEMBER_NAMES,
] as const satisfies readonly RemoteDatabaseMember[];

/**
 * Throws `NookSchemaError` when a schema collection would shadow a member
 * of the renderer handle, or of the main-process handle (such a schema
 * cannot be opened in the main process either).
 */
export function assertRemoteCollectionNamesAllowed(schema: SchemaShape): void {
  assertCollectionNamesAllowed(
    schema,
    [...RESERVED_COLLECTION_NAMES, ...REMOTE_DATABASE_MEMBERS],
  );
}

/**
 * Builds a typed `Collection<TDoc>` proxy that routes ops over the
 * bridge. Matches the `Collection<TDoc>` shape exactly so existing
 * app code (`db.users.find(...)`, `db.users.live(...).subscribe(...)`)
 * is byte-identical to its main-process form.
 *
 * Default-filling (UUID v7 + `.default()`) happens in the main process:
 * the host runs `insert` / `insertMany` / `upsert` through the
 * main-process collection, which fills them before the Rust core
 * validates the document.
 */
export function makeRemoteCollection<TDoc>(
  dispatcher: RpcDispatcher,
  live: LiveNative,
  collName: string,
  // Fixes `TDoc` for the returned collection; `liveOne` reads its id field.
  builder: CollectionBuilderLike<TDoc>,
): RemoteCollection<TDoc> {
  const impl = {
    async insert(doc: InsertDoc<TDoc>): Promise<void> {
      await rpc<void>(dispatcher, 'insert', collName, JSON.stringify(doc));
    },
    async insertMany(docs: readonly InsertDoc<TDoc>[]): Promise<string[]> {
      // One request: the main process inserts the batch in one transaction.
      try {
        return await rpc<string[]>(dispatcher, 'insertMany', collName, JSON.stringify(docs));
      } catch (err) {
        throw err instanceof NookError ? withDocumentIndex(err) : err;
      }
    },
    async find(filter: Filter<TDoc> = {}, options?: QueryOptions): Promise<TDoc[]> {
      return rpc<TDoc[]>(dispatcher, 'find', collName, JSON.stringify(filter), serialize(options));
    },
    async findOne(filter: Filter<TDoc> = {}, options?: QueryOptions): Promise<TDoc | null> {
      return rpc<TDoc | null>(dispatcher, 'findOne', collName, JSON.stringify(filter), serialize(options));
    },
    async count(filter: Filter<TDoc> = {}, options?: QueryOptions): Promise<number> {
      return rpc<number>(dispatcher, 'count', collName, JSON.stringify(filter), serialize(options));
    },
    async delete(filter: Filter<TDoc> = {}): Promise<number> {
      return rpc<number>(dispatcher, 'delete', collName, JSON.stringify(filter));
    },
    async aggregate<const S extends AggregateSpec<TDoc>>(
      spec: ExactAggregateSpec<S>,
    ): Promise<AggregateRow<TDoc, S>[]> {
      // The filter travels as the op's argument, the rest as its options.
      const { filterJson, specJson } = serializeAggregate(spec);
      return rpc<AggregateRow<TDoc, S>[]>(dispatcher, 'aggregate', collName, filterJson, specJson);
    },
    async update(filter: Filter<TDoc>, ops: UpdateOps<TDoc>): Promise<number> {
      // One request: the main process applies it in a single transaction.
      const argsJson = `{"filter":${JSON.stringify(filter)},"ops":${serializeUpdate(ops)}}`;
      return rpc<number>(dispatcher, 'update', collName, argsJson);
    },
    async upsert(doc: InsertDoc<TDoc>): Promise<UpsertResult> {
      return rpc<UpsertResult>(dispatcher, 'upsert', collName, JSON.stringify(doc));
    },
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
    async search(query: string, options?: SearchOptions<TDoc>): Promise<SearchHit<TDoc>[]> {
      // One request: `{ query, filter }` as arguments, pagination and
      // fields as options.
      const { filter, ...rest } = options ?? {};
      const argsJson = JSON.stringify({ query, filter: filter ?? {} });
      return rpc<SearchHit<TDoc>[]>(
        dispatcher,
        'search',
        collName,
        argsJson,
        serializeSearchOptions(rest as SearchOptions<never>),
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
