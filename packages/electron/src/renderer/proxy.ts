import {
  assertCollectionNamesAllowed,
  idFieldOf,
  LiveQuery,
  type LiveNative,
  mapNativeError,
  RESERVED_COLLECTION_NAMES,
} from 'nookdb/schema';
import type {
  Collection,
  CollectionBuilderLike,
  InsertDoc,
  QueryOptions,
  SchemaShape,
} from 'nookdb/schema';

import { rpc } from '../shared/rpc.js';
import type { RpcDispatcher } from '../shared/rpc.js';
import { remoteLiveNative } from './livenative.js';
import type { Transport } from '../shared/wire.js';

/** Serializes QueryOptions to the wire optionsJson (public object form), or undefined. */
function serialize(options?: QueryOptions): string | undefined {
  return options ? JSON.stringify(options) : undefined;
}

/**
 * The handle returned by `connectNook` in a renderer: one typed
 * {@link Collection} per schema collection, plus `close()` / `disconnect()`
 * (both close the bridge transport; neither closes the main-process
 * database). Database-level operations such as `backup`, `restore`,
 * migrations and `transaction` run in the main process only and are not
 * part of this type.
 */
export type RemoteDatabase<TSchema extends SchemaShape> = {
  readonly [K in keyof TSchema]: Collection<TSchema[K]['$type']>;
} & {
  /** Closes the bridge transport. Same as {@link disconnect}. */
  close(): void;
  /** Closes the bridge transport. The main-process database stays open. */
  disconnect(): void;
};

/** The members of {@link RemoteDatabase} other than its collections. */
type RemoteDatabaseMember = keyof RemoteDatabase<Record<never, never>>;

/** Remote handle members a collection name must not shadow. */
const REMOTE_DATABASE_MEMBERS = ['close', 'disconnect'] as const satisfies readonly RemoteDatabaseMember[];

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
 * Default-filling (UUID v7 + `.default()`) is currently NOT applied here
 * — `nookdb` does not export `applyDefaults`. The Rust core is the
 * authoritative validator and rejects missing required fields cleanly.
 */
export function makeRemoteCollection<TDoc>(
  dispatcher: RpcDispatcher,
  live: LiveNative,
  collName: string,
  builder: CollectionBuilderLike<TDoc>,
): Collection<TDoc> {
  return {
    async insert(doc: InsertDoc<TDoc>): Promise<void> {
      await rpc<void>(dispatcher, 'insert', collName, JSON.stringify(doc));
    },
    async find(filter: Record<string, unknown> = {}, options?: QueryOptions): Promise<TDoc[]> {
      return rpc<TDoc[]>(dispatcher, 'find', collName, JSON.stringify(filter), serialize(options));
    },
    async findOne(filter: Record<string, unknown> = {}, options?: QueryOptions): Promise<TDoc | null> {
      return rpc<TDoc | null>(dispatcher, 'findOne', collName, JSON.stringify(filter), serialize(options));
    },
    async count(filter: Record<string, unknown> = {}, options?: QueryOptions): Promise<number> {
      return rpc<number>(dispatcher, 'count', collName, JSON.stringify(filter), serialize(options));
    },
    async delete(filter: Record<string, unknown> = {}): Promise<number> {
      return rpc<number>(dispatcher, 'delete', collName, JSON.stringify(filter));
    },
    async update(
      filter: Record<string, unknown>,
      patch: Partial<TDoc>,
    ): Promise<number> {
      // Renderer-side find + per-match delete+insert over the wire. Each
      // delete and insert is atomic in the main process, but across
      // several matched docs there is no atomicity guarantee: another
      // renderer can observe intermediate state.
      const idField = idFieldOf(builder);
      const patchRecord = patch as Record<string, unknown>;
      const matches = await rpc<Record<string, unknown>[]>(
        dispatcher,
        'find',
        collName,
        JSON.stringify(filter),
      );
      let count = 0;
      for (const doc of matches) {
        const idValue = doc[idField];
        if (idValue === undefined || idValue === null) {
          throw mapNativeError(
            new Error(`[schema] matched document has no value for id field '${idField}'`),
          );
        }
        if (idField in patchRecord && patchRecord[idField] !== idValue) {
          throw mapNativeError(
            new Error(
              `[schema] cannot change id field '${idField}' in update (matched ${idField}=${String(idValue)})`,
            ),
          );
        }
        const merged = { ...doc, ...patchRecord };
        await rpc<number>(dispatcher, 'delete', collName, JSON.stringify({ [idField]: idValue }));
        await rpc<void>(dispatcher, 'insert', collName, JSON.stringify(merged));
        count += 1;
      }
      return count;
    },
    live(filter: Record<string, unknown> = {}, options?: QueryOptions): LiveQuery<TDoc> {
      return new LiveQuery<TDoc>(live, collName, filter, serialize(options));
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
  const handle: Record<string, unknown> = {
    disconnect(): void {
      transport.close();
    },
    close(): void {
      transport.close();
    },
  };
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
