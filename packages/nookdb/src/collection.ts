/**
 * Typed collection proxy.
 *
 * `makeCollection` wraps the schema-aware native ops behind a small typed
 * facade keyed off a single `CollectionBuilder`. Its generic parameter is
 * the collection's *inferred* document type — `typeof
 * schema.users.$type` (`DocOf`) — so `db.users.find(...)` resolves
 * to `Promise<User[]>`, `findOne` to `Promise<User | null>`, etc. (the
 * schema is the single source of truth, no type duplication).
 *
 * Native method-name mapping (verified against
 * `crates/nookdb-napi/index.d.ts`):
 * - `.insert(doc)`         → `native.insert(coll, docJson)`
 * - `.insertMany(docs)`    → `native.insertMany(coll, docsJson)`
 * - `.find(filter?)`       → `native.find(coll, filterJson)` (one JSON array)
 * - `.findOne(filter?)`    → `native.findOne(coll, filterJson)`
 * - `.count(filter?)`      → `native.count(coll, filterJson)`
 * - `.explain(filter?)`    → `native.explain(coll, filterJson)`
 * - `.delete(filter?)`     → `native.deleteMany(coll, filterJson)`
 *   (the typed bulk delete; the bare `native.delete` is the raw
 *   bytes-keyspace delete and is intentionally NOT used here).
 * - `.update(filter, ops)` → `native.update(coll, filterJson, opsJson)`
 * - `.upsert(doc)`         → `native.upsert(coll, docJson)`
 * - `.search(q, opts?)`    → `native.search(coll, q, optionsJson)`
 * - `.explainSearch(q, …)` → `native.explainSearch(coll, q, optionsJson)`
 *
 * Every native call is wrapped in the `try/catch → mapNativeError`
 * pattern used throughout `database.ts`, so a `[kind] message` Rust error
 * surfaces as the matching typed `NookError` subclass.
 */

import type { NativeRestoreOptions } from './backup.js';
import {
  mapNativeError,
  NookInvalidArgError,
  parseDocument,
  parseDocuments,
  withDocumentIndex,
} from './errors.js';
import { serializeMutationFilter } from './mutation-filter.js';
import type { Filter, QueryPlan } from './filter.js';
import {
  serializeAggregate,
  type AggregatePlan,
  type AggregateRow,
  type AggregateSpec,
  type ExactAggregateSpec,
} from './aggregate.js';
import { applyDefaults } from './schema/defaults.js';
import {
  attachmentMethods,
  type CollectionAttachmentMethods,
  type NativeAttachments,
} from './attachments.js';
import { LiveQuery, type LiveNative } from './live.js';
import type { IncludeKey, WithIncluded } from './relations.js';
import {
  assertSearchQuery,
  liveSearchOptionsJson,
  serializeSearchOptions,
  type SearchHit,
  type SearchOptions,
  type SearchPlan,
} from './search.js';

/** One `[field, direction]` sort key, used by the order-safe array form. */
export type SortKey = readonly [field: string, direction: 'asc' | 'desc'];

/** Sort/pagination options for read queries. */
export interface QueryOptions {
  /**
   * Sort keys, highest priority first.
   *
   * Two forms:
   * - **Object** `{ field: direction }` — ergonomic for the common case.
   *   Priority follows key order, BUT JavaScript hoists integer-like keys
   *   (e.g. `"2"`, `"2024"`) ahead of string keys, so a multi-key object
   *   that includes an integer-like field name cannot express a reliable
   *   priority — that case throws; use the array form instead.
   * - **Array** `[[field, direction], ...]` — guarantees priority order for
   *   ANY field names, including integer-like ones.
   */
  sort?: Record<string, 'asc' | 'desc'> | readonly SortKey[];
  /** Max rows to return (non-negative integer). */
  limit?: number;
  /** Rows to skip before returning (non-negative integer). */
  offset?: number;
  /**
   * Relations (`s.ref` fields) whose documents are added to each result,
   * under the relation name: `{ include: ['author'] }` for
   * `authorId: s.ref('users')`. Read in the same snapshot as the query, one
   * read per distinct referenced document. Ignored by `count`.
   */
  include?: readonly string[];
}

/**
 * {@link QueryOptions} whose `include` lists relations of the collection
 * (`TRel`); the result type then carries the included documents.
 */
export type IncludeOptions<TRel, I extends readonly IncludeKey<TRel>[]> = Omit<
  QueryOptions,
  'include'
> & {
  include: I;
};

/** {@link QueryOptions} without `include`. */
export type PlainOptions = Omit<QueryOptions, 'include'>;

/**
 * Serializes {@link QueryOptions} to the wire `optionsJson`, or `undefined`
 * when there's nothing to send. `sort` always becomes an array of
 * `[field, dir]` pairs so key/priority order survives the Rust-side JSON
 * decode (a JSON object would lose order). The array form is used verbatim;
 * the object form is converted via `Object.entries`, which is reliable
 * unless integer-like keys would be reordered (guarded below).
 *
 * @internal Shared with the transaction proxy in `database.ts`.
 *
 * @throws {NookInvalidArgError} when `sort` is given in object form with
 *   more than one key and an integer-like field name, since JS key ordering
 *   would silently rewrite the sort priority.
 */
export function serializeOptions(options?: QueryOptions): string | undefined {
  if (!options) return undefined;
  const wire: {
    sort?: [string, string][];
    limit?: number;
    offset?: number;
    include?: string[];
  } = {};
  if (options.sort) {
    let pairs: [string, string][];
    if (Array.isArray(options.sort)) {
      pairs = (options.sort as readonly SortKey[]).map(([f, d]) => [f, d] as [string, string]);
    } else {
      pairs = Object.entries(options.sort as Record<string, 'asc' | 'desc'>);
      if (pairs.length > 1 && pairs.some(([k]) => /^\d+$/.test(k))) {
        throw new NookInvalidArgError(
          'sort priority is unreliable for integer-like field names in object form ' +
            '(JS reorders integer-like keys); pass sort as an array of ' +
            '[field, direction] pairs instead',
        );
      }
    }
    if (pairs.length > 0) wire.sort = pairs;
  }
  if (options.limit !== undefined) wire.limit = options.limit;
  if (options.offset !== undefined) wire.offset = options.offset;
  const include: unknown = options.include;
  if (include !== undefined) {
    if (!Array.isArray(include)) {
      throw new NookInvalidArgError('include must be an array of relation names');
    }
    if (include.length > 0) wire.include = [...(include as string[])];
  }
  if (
    wire.sort === undefined &&
    wire.limit === undefined &&
    wire.offset === undefined &&
    wire.include === undefined
  ) {
    return undefined;
  }
  return JSON.stringify(wire);
}

/** The update operators accepted by `update`. */
export type UpdateOperator = '$set' | '$unset' | '$inc' | '$push' | '$pull';

/** Keys of `T` whose (non-null) value type extends `V`. */
type KeysMatching<T, V> = {
  [K in keyof T]-?: NonNullable<T[K]> extends V ? K : never;
}[keyof T];

/** Keys of `T` declared optional (`.optional()` in the schema). */
type OptionalKeysOf<T> = {
  [K in keyof T]-?: Record<never, never> extends Pick<T, K> ? K : never;
}[keyof T];

/** The element type of an array type. */
type ElementOf<A> = A extends readonly (infer E)[] ? E : never;

/**
 * Operator form of an update. Each operator maps top-level fields to an
 * operand:
 *
 * - `$set` — new values (any field; the id field may only repeat its
 *   current value).
 * - `$unset` — removes optional fields (`{ field: true }`).
 * - `$inc` — adds to number fields (a missing field counts as 0).
 * - `$push` — appends one element, or `{ $each: [...] }`, to array fields.
 * - `$pull` — removes every element equal to the operand from array fields.
 */
export interface UpdateOperators<T> {
  $set?: Partial<T>;
  $unset?: Partial<Record<OptionalKeysOf<T>, true>>;
  $inc?: Partial<Record<KeysMatching<T, number>, number>>;
  $push?: {
    [K in KeysMatching<T, readonly unknown[]>]?:
      ElementOf<NonNullable<T[K]>> | { $each: ElementOf<NonNullable<T[K]>>[] };
  };
  $pull?: { [K in KeysMatching<T, readonly unknown[]>]?: ElementOf<NonNullable<T[K]>> };
}

/**
 * Plain-object form of an update: shorthand for `$set`. Setting an optional
 * field to `undefined` removes it (like `$unset`).
 */
export type UpdatePatch<T> = {
  [K in keyof T]?: K extends OptionalKeysOf<T> ? T[K] | undefined : T[K];
};

/**
 * The second argument of `update`: either operators ({@link UpdateOperators})
 * or a plain patch ({@link UpdatePatch}), never both in one object.
 */
export type UpdateOps<T> =
  | (UpdateOperators<T> & Partial<Record<Exclude<keyof T, UpdateOperator>, never>>)
  | (UpdatePatch<T> & Partial<Record<UpdateOperator, never>>);

/** What `upsert` did: inserted a new document or replaced an existing one. */
export type UpsertResult = 'inserted' | 'replaced';

/**
 * Serializes an update to the wire `opsJson`. Operator objects pass
 * through unchanged. A plain patch is sent as `$set`, except that keys
 * whose value is `undefined` (which JSON would silently drop) become
 * `$unset`. A patch mixing operators and plain keys is sent as-is and
 * rejected by the core.
 *
 * @internal Shared with the transaction proxy and the Electron renderer.
 */
export function serializeUpdate(ops: object): string {
  if (Array.isArray(ops) || Object.keys(ops).some((k) => k.startsWith('$'))) {
    return JSON.stringify(ops);
  }
  const set: Record<string, unknown> = {};
  const unset: Record<string, true> = {};
  for (const [k, v] of Object.entries(ops)) {
    if (v === undefined) unset[k] = true;
    else set[k] = v;
  }
  if (Object.keys(unset).length === 0) return JSON.stringify(set);
  return JSON.stringify({ $set: set, $unset: unset });
}

/**
 * The schema-aware subset of the native `Database` used by the typed
 * proxy. Declared here (rather than imported from the binding `.d.ts`)
 * so the proxy can be unit-tested against a stub, mirroring
 * `database.ts`'s `NativeDatabase`.
 */
export interface NativeSchemaDatabase extends LiveNative, NativeAttachments {
  insert(collection: string, docJson: string): Promise<void>;
  /** Inserts a JSON array of documents in one write transaction; resolves to the count. */
  insertMany(collection: string, docsJson: string): Promise<number>;
  /** Resolves to the matching documents as one JSON array. */
  find(collection: string, filterJson: string, optionsJson?: string): Promise<string>;
  findOne(collection: string, filterJson: string, optionsJson?: string): Promise<string | null>;
  count(collection: string, filterJson: string, optionsJson?: string): Promise<number>;
  explain(collection: string, filterJson: string, optionsJson?: string): Promise<string>;
  /** Resolves to the rows of an aggregation as one JSON array. */
  aggregate(collection: string, filterJson: string, specJson: string): Promise<string>;
  explainAggregate(collection: string, filterJson: string, specJson: string): Promise<string>;
  deleteMany(collection: string, filterJson: string): Promise<number>;
  update(collection: string, filterJson: string, opsJson: string): Promise<number>;
  upsert(collection: string, docJson: string): Promise<string>;
  /** Resolves to `[{ doc, score }, …]` as one JSON array. */
  search(collection: string, query: string, optionsJson?: string): Promise<string>;
  explainSearch(collection: string, query: string, optionsJson?: string): Promise<string>;
  // Transaction primitives. Each `tx*` write runs when it is called,
  // against the transaction's state so far (its result and errors are those
  // of the transaction at that point); reads (`txFind` / `txFindOne` /
  // `txCount`) see the transaction's uncommitted writes. `commitWriteTxn`
  // writes everything in one write transaction; `rollbackWriteTxn`
  // discards it.
  /** `undoable: false` keeps the transaction out of the undo history. */
  beginWriteTxn(undoable?: boolean): Promise<number>;
  commitWriteTxn(txHandle: number): Promise<void>;
  rollbackWriteTxn(txHandle: number): Promise<void>;
  txInsert(txHandle: number, collection: string, docJson: string): Promise<void>;
  txInsertMany(txHandle: number, collection: string, docsJson: string): Promise<number>;
  txFind(
    txHandle: number,
    collection: string,
    filterJson: string,
    optionsJson?: string,
  ): Promise<string>;
  txFindOne(
    txHandle: number,
    collection: string,
    filterJson: string,
    optionsJson?: string,
  ): Promise<string | null>;
  txCount(
    txHandle: number,
    collection: string,
    filterJson: string,
    optionsJson?: string,
  ): Promise<number>;
  txAggregate(
    txHandle: number,
    collection: string,
    filterJson: string,
    specJson: string,
  ): Promise<string>;
  txDeleteMany(txHandle: number, collection: string, filterJson: string): Promise<number>;
  txUpdate(
    txHandle: number,
    collection: string,
    filterJson: string,
    opsJson: string,
  ): Promise<number>;
  txUpsert(txHandle: number, collection: string, docJson: string): Promise<string>;
  txSearch(
    txHandle: number,
    collection: string,
    query: string,
    optionsJson?: string,
  ): Promise<string>;
  txRecordMigration(txHandle: number, version: number): Promise<void>;
  /**
   * Verifies references added since the last verification against the
   * stored documents (`open` calls it after the migrations).
   */
  verifyReferences(): Promise<void>;
  backup(destPath: string): Promise<{ entryCount: number; bytesWritten: number }>;
  restore(
    srcPath: string,
    opts?: NativeRestoreOptions,
  ): Promise<{ entryCount: number; bytesRead: number }>;
  /** Re-encrypts with `key`, or decrypts for `null`. */
  rekey(key: Buffer | null): Promise<void>;
  migrateStatus(): Promise<{ currentVersion: number; appliedCount: number }>;
  migrateRun(versions: number[]): Promise<void>;
  migrateListApplied(): Promise<number[]>;
  migratePlan(versions: number[]): Promise<number[]>;
  migrateListPending(versions: number[]): Promise<number[]>;
  listCollectionNames(): Promise<string[]>;
  close(): void;
}

/**
 * Structural view of a `CollectionBuilder` (the class is not exported
 * from `s.ts`). The `$type` phantom carries the inferred document type;
 * only it is needed at the type level. `_fields` is the runtime field map
 * `applyDefaults` reads.
 */
export interface CollectionBuilderLike<TDoc> {
  /** Compile-time inferred document type (`DocOf<TFields>`). */
  readonly $type: TDoc;
  /** Runtime field-builder map (consumed by `applyDefaults`). */
  readonly _fields: Record<
    string,
    { readonly _state: { readonly type: string; readonly defaultVal?: unknown } }
  >;
}

/**
 * Input document for `.insert`. All keys are optional: the auto-generated
 * `s.id()` value and every `.default(...)`-carrying field are filled by
 * `applyDefaults` *before* the document reaches the wire, and the Rust
 * core is the authoritative validator for everything else (required
 * fields, types, ranges, enum membership, unique indexes). `.default()` /
 * `s.id()` carry no type-level marker in the builder phantoms, so
 * a precise `Omit<Doc, defaulted|id>` is not type-recoverable without
 * widening the DSL; `Partial<TDoc>` is the
 * ergonomic, never-wrongly-rejecting input — it accepts exactly the
 * valid shapes plus any field the runtime fills, deferring authoritative
 * rejection to Rust (the same client-trusts-Rust split `s.ts` documents
 * for index legality).
 */
export type InsertDoc<TDoc> = Partial<TDoc>;

/**
 * The typed collection facade returned for each `db[collectionName]`.
 *
 * `TRel` maps the collection's relation names (its `s.ref` fields) to the
 * type `include` adds for each; it is empty for a collection without
 * references.
 */
export interface Collection<
  TDoc,
  TRel = Record<never, never>,
> extends CollectionAttachmentMethods<TDoc> {
  /**
   * Validates (server-side) and stores one document, after filling the
   * `s.id()` field (UUID v7) and any `.default(...)` fields client-side.
   */
  insert(doc: InsertDoc<TDoc>): Promise<void>;
  /**
   * Inserts every document of `docs` in one write transaction (one durable
   * commit): all of them or none. Defaults are filled per document as in
   * {@link insert}. Resolves to the inserted documents' ids, in order.
   *
   * If a document fails validation or conflicts (an id already stored or
   * repeated in the batch, a duplicate unique value), nothing is written and
   * the promise rejects with that error; its {@link NookError.index} is the
   * position of the first failing document in `docs`. A live query sees the
   * batch as one change.
   */
  insertMany(docs: readonly InsertDoc<TDoc>[]): Promise<string[]>;
  /**
   * Returns every document matching `filter` (default: all documents).
   * `options.include` adds the documents of the named relations.
   */
  find<const I extends readonly IncludeKey<TRel>[]>(
    filter: Filter<TDoc> | undefined,
    options: IncludeOptions<TRel, I>,
  ): Promise<WithIncluded<TDoc, TRel, I>[]>;
  find(filter?: Filter<TDoc>, options?: PlainOptions): Promise<TDoc[]>;
  /** Returns the first document matching `filter`, or `null`. */
  findOne<const I extends readonly IncludeKey<TRel>[]>(
    filter: Filter<TDoc> | undefined,
    options: IncludeOptions<TRel, I>,
  ): Promise<WithIncluded<TDoc, TRel, I> | null>;
  findOne(filter?: Filter<TDoc>, options?: PlainOptions): Promise<TDoc | null>;
  /** Returns the number of documents matching `filter`. */
  count(filter?: Filter<TDoc>, options?: QueryOptions): Promise<number>;
  /**
   * Runs `find(filter, options)` and reports how it was executed: which
   * index was read and how, whether the sort was served by the index, and
   * how many documents were read. See {@link QueryPlan}.
   */
  explain(filter?: Filter<TDoc>, options?: QueryOptions): Promise<QueryPlan>;
  /**
   * Groups the documents matching `spec.filter` by `spec.groupBy` and
   * computes `count`, `sum`, `avg`, `min` and `max` per group, in the
   * core: no document is sent to JavaScript, only the rows. The row type
   * is inferred from the schema and the spec. Missing and `null` values
   * are skipped; see {@link AggregateSpec} for the details.
   *
   * @throws {NookSchemaError} when a field is unknown or has a type its
   *   operator does not accept (e.g. `sum` of a string field).
   * @throws {NookInvalidArgError} when the spec is malformed.
   */
  aggregate<const S extends AggregateSpec<TDoc>>(
    spec: ExactAggregateSpec<S>,
  ): Promise<AggregateRow<TDoc, S>[]>;
  /**
   * Runs `aggregate(spec)` and reports how it was executed: which index
   * was read, and whether the values came from the index alone. See
   * {@link AggregatePlan}.
   */
  explainAggregate<const S extends AggregateSpec<TDoc>>(
    spec: ExactAggregateSpec<S>,
  ): Promise<AggregatePlan>;
  /** Deletes matches. Omit the argument or use {} to delete all. Explicit undefined is invalid. */
  delete(filter?: Filter<TDoc>): Promise<number>;
  /**
   * Updates every document matching `filter` with `ops` — operators
   * (`$set`, `$unset`, `$inc`, `$push`, `$pull`) or a plain patch
   * (shorthand for `$set`) — atomically in one write transaction, and
   * returns how many documents matched.
   *
   * Each result is validated against the schema and indexes are kept in
   * step; if any document fails (validation, unique conflict), nothing
   * changes. The id field cannot be changed ({@link NookSchemaError}).
   */
  update(filter: Filter<TDoc>, ops: UpdateOps<TDoc>): Promise<number>;
  /**
   * Inserts `doc` if no document has its id, otherwise replaces the stored
   * document with it as a whole. Defaults are filled first (so a document
   * without an id is always inserted). Atomic; resolves to what happened.
   */
  upsert(doc: InsertDoc<TDoc>): Promise<UpsertResult>;
  /**
   * Opens a reactive live query for this collection. The returned
   * {@link LiveQuery} fires its subscribers/async-iterator on every
   * committed write that touches a document matching `filter`. With
   * `options.include` it also re-emits when an included document changes.
   */
  live<const I extends readonly IncludeKey<TRel>[]>(
    filter: Filter<TDoc> | undefined,
    options: IncludeOptions<TRel, I>,
  ): LiveQuery<WithIncluded<TDoc, TRel, I>>;
  live(filter?: Filter<TDoc>, options?: PlainOptions): LiveQuery<TDoc>;
  /**
   * Opens a live query for one document: the document with id
   * `idOrFilter` (a string), or the first document matching the filter
   * `idOrFilter` after `options` (sort / offset). Its value is that
   * document, or `null` when there is none (`null` is also the placeholder
   * before the first snapshot; `ready()` tells them apart). It emits only
   * when that document, or which document is first, changes.
   *
   * @throws {NookInvalidArgError} when `idOrFilter` is neither a string nor
   *   a filter object.
   */
  liveOne<const I extends readonly IncludeKey<TRel>[]>(
    idOrFilter: string | Filter<TDoc>,
    options: IncludeOptions<TRel, I>,
  ): LiveQuery<WithIncluded<TDoc, TRel, I>, WithIncluded<TDoc, TRel, I> | null>;
  liveOne(idOrFilter: string | Filter<TDoc>, options?: PlainOptions): LiveQuery<TDoc, TDoc | null>;
  /**
   * Opens a live count of the documents matching `filter` (default: all
   * documents). The count is computed in the core, so no document is sent
   * to JavaScript, and it emits only when the number changes. Its value is
   * `0` before the first snapshot; `ready()` tells a placeholder from a
   * real zero.
   */
  liveCount(filter?: Filter<TDoc>): LiveQuery<TDoc, number>;
  /**
   * Opens a live aggregation: its value is the rows of `aggregate(spec)`,
   * recomputed in the core on every commit to the collection and emitted
   * only when the rows change. Its value is `[]` before the first
   * snapshot; `ready()` tells the placeholder from a real result.
   */
  liveAggregate<const S extends AggregateSpec<TDoc>>(
    spec: ExactAggregateSpec<S>,
  ): LiveQuery<TDoc, AggregateRow<TDoc, S>[]>;
  /**
   * Full-text search over the collection's `.searchable()` fields: the
   * documents matching `query` (and `options.filter`), best match first
   * (BM25; ties by id), after `offset` / `limit`.
   *
   * Query syntax: `local first` (both terms), `nook*` (prefix),
   * `"local first"` (phrase), `-draft` (exclude). Case and accents are
   * ignored. An empty query matches nothing.
   *
   * @throws {NookSchemaError} when the collection has no searchable field.
   * @throws {NookInvalidArgError} for an invalid filter or a non-searchable
   *   field in `options.fields`.
   */
  search(query: string, options?: SearchOptions<TDoc>): Promise<SearchHit<TDoc>[]>;
  /**
   * Runs `search(query, options)` and reports how: the stored terms each
   * clause read, how many documents matched, were read and returned. See
   * {@link SearchPlan}.
   */
  explainSearch(query: string, options?: SearchOptions<TDoc>): Promise<SearchPlan>;
  /**
   * A live {@link search}: its value is the current results, and it emits
   * when the matching documents, their content or their order change (not
   * when only scores move because other documents changed). `[]` before
   * the first snapshot.
   */
  liveSearch(query: string, options?: SearchOptions<TDoc>): LiveQuery<TDoc, SearchHit<TDoc>[]>;
}

/**
 * Turns the argument of `liveOne` into a filter: an id string becomes
 * `{ [idField]: id }`, a filter object is used as it is.
 *
 * @internal Shared with the renderer bridge.
 *
 * @throws {NookInvalidArgError} when `idOrFilter` is neither a string nor a
 *   plain object.
 */
export function liveOneFilter(
  builder: Pick<CollectionBuilderLike<unknown>, '_fields'>,
  idOrFilter: unknown,
): Record<string, unknown> {
  if (typeof idOrFilter === 'string') return { [idFieldOf(builder)]: idOrFilter };
  if (typeof idOrFilter === 'object' && idOrFilter !== null && !Array.isArray(idOrFilter)) {
    return idOrFilter as Record<string, unknown>;
  }
  throw new NookInvalidArgError('liveOne expects an id string or a filter object');
}

/**
 * Returns the name of the collection's `s.id()` field (e.g. `'id'`, or
 * `'uid'` for `uid: s.id()`). Mirrors how `toDescriptor` picks the
 * descriptor's `idField`, so the client and the Rust core agree on which
 * field keys a document.
 *
 * @throws {NookSchemaError} when the collection declares no `s.id()` field.
 */
export function idFieldOf(builder: Pick<CollectionBuilderLike<unknown>, '_fields'>): string {
  for (const [name, field] of Object.entries(builder._fields)) {
    if (field._state.type === 'id') return name;
  }
  throw mapNativeError(new Error('[schema] collection has no s.id() field'));
}

/**
 * Fills defaults on every document of an `insertMany` batch and serializes
 * the batch. Returns the wire JSON and the documents' ids, in order.
 *
 * @internal Shared with the transaction proxy.
 *
 * @throws {NookInvalidArgError} when `docs` is not an array.
 */
export function prepareBatch(
  builder: Pick<CollectionBuilderLike<unknown>, '_fields'>,
  docs: readonly object[],
): { json: string; ids: string[] } {
  if (!Array.isArray(docs)) {
    throw new NookInvalidArgError('insertMany expects an array of documents');
  }
  const idField = idFieldOf(builder);
  const filled = (docs as readonly unknown[]).map((d, i) => {
    if (typeof d !== 'object' || d === null || Array.isArray(d)) {
      throw withDocumentIndex(new NookInvalidArgError(`document ${String(i)}: expected an object`));
    }
    return applyDefaults(builder, d as Record<string, unknown>);
  });
  const ids = filled.map((d) => d[idField] as string);
  return { json: JSON.stringify(filled), ids };
}

/**
 * Builds the typed proxy for one collection.
 *
 * @typeParam TDoc - the collection's inferred document type, recovered
 *   from `builder.$type` (so callers never restate the shape).
 */
export function makeCollection<TDoc, TRel = Record<never, never>>(
  native: NativeSchemaDatabase,
  collName: string,
  builder: CollectionBuilderLike<TDoc>,
): Collection<TDoc, TRel> {
  // The typed signatures (generic over `include`) are on `Collection`; the
  // implementation works on plain documents.
  const impl = {
    ...attachmentMethods<TDoc>(native, collName, builder),

    async insert(doc: InsertDoc<TDoc>): Promise<void> {
      const filled = applyDefaults(builder, doc);
      try {
        await native.insert(collName, JSON.stringify(filled));
      } catch (err) {
        throw mapNativeError(err);
      }
    },

    async insertMany(docs: readonly InsertDoc<TDoc>[]): Promise<string[]> {
      const { json, ids } = prepareBatch(builder, docs);
      if (ids.length === 0) return [];
      try {
        await native.insertMany(collName, json);
      } catch (err) {
        throw withDocumentIndex(mapNativeError(err));
      }
      return ids;
    },

    async find(filter: Filter<TDoc> = {}, options?: QueryOptions): Promise<TDoc[]> {
      // Serialize options outside the try: a bad client-side options shape
      // (e.g. the integer-key sort guard) must surface as its own typed
      // error, not be funneled through `mapNativeError` (native-error path).
      const optionsJson = serializeOptions(options);
      let rows: string;
      try {
        rows = await native.find(collName, JSON.stringify(filter), optionsJson);
      } catch (err) {
        throw mapNativeError(err);
      }
      // Safety: the cast is sound because the Rust core is the authoritative
      // validator: every stored document has already been validated against
      // the schema, whose at-rest JSON shape mirrors `applyDefaults` in the
      // insert direction, so the returned documents match `TDoc`.
      return parseDocuments<TDoc>(rows);
    },

    async findOne(filter: Filter<TDoc> = {}, options?: QueryOptions): Promise<TDoc | null> {
      const optionsJson = serializeOptions(options);
      let row: string | null;
      try {
        row = await native.findOne(collName, JSON.stringify(filter), optionsJson);
      } catch (err) {
        throw mapNativeError(err);
      }
      // Safety: same Rust-authority / schema-driven codec rationale as `find` above.
      return parseDocument<TDoc>(row);
    },

    async count(filter: Filter<TDoc> = {}, options?: QueryOptions): Promise<number> {
      const optionsJson = serializeOptions(options);
      try {
        return await native.count(collName, JSON.stringify(filter), optionsJson);
      } catch (err) {
        throw mapNativeError(err);
      }
    },

    async explain(filter: Filter<TDoc> = {}, options?: QueryOptions): Promise<QueryPlan> {
      const optionsJson = serializeOptions(options);
      let plan: string;
      try {
        plan = await native.explain(collName, JSON.stringify(filter), optionsJson);
      } catch (err) {
        throw mapNativeError(err);
      }
      return JSON.parse(plan) as QueryPlan;
    },

    async aggregate<const S extends AggregateSpec<TDoc>>(
      spec: ExactAggregateSpec<S>,
    ): Promise<AggregateRow<TDoc, S>[]> {
      const { filterJson, specJson } = serializeAggregate(spec);
      let rows: string;
      try {
        rows = await native.aggregate(collName, filterJson, specJson);
      } catch (err) {
        throw mapNativeError(err);
      }
      return JSON.parse(rows) as AggregateRow<TDoc, S>[];
    },

    async explainAggregate<const S extends AggregateSpec<TDoc>>(
      spec: ExactAggregateSpec<S>,
    ): Promise<AggregatePlan> {
      const { filterJson, specJson } = serializeAggregate(spec);
      let plan: string;
      try {
        plan = await native.explainAggregate(collName, filterJson, specJson);
      } catch (err) {
        throw mapNativeError(err);
      }
      return JSON.parse(plan) as AggregatePlan;
    },

    async delete(filter?: Filter<TDoc>): Promise<number> {
      try {
        return await native.deleteMany(
          collName,
          arguments.length === 0 ? '{}' : serializeMutationFilter(filter),
        );
      } catch (err) {
        throw mapNativeError(err);
      }
    },

    async update(filter: Filter<TDoc>, ops: UpdateOps<TDoc>): Promise<number> {
      try {
        return await native.update(collName, serializeMutationFilter(filter), serializeUpdate(ops));
      } catch (err) {
        throw mapNativeError(err);
      }
    },

    async upsert(doc: InsertDoc<TDoc>): Promise<UpsertResult> {
      const filled = applyDefaults(builder, doc);
      try {
        return (await native.upsert(collName, JSON.stringify(filled))) as UpsertResult;
      } catch (err) {
        throw mapNativeError(err);
      }
    },

    live(filter: Filter<TDoc> = {}, options?: QueryOptions): LiveQuery<TDoc> {
      return new LiveQuery<TDoc>(native, collName, filter, serializeOptions(options));
    },

    liveOne(
      idOrFilter: string | Filter<TDoc>,
      options?: QueryOptions,
    ): LiveQuery<TDoc, TDoc | null> {
      const filter = liveOneFilter(builder, idOrFilter);
      return new LiveQuery<TDoc, TDoc | null>(
        native,
        collName,
        filter,
        serializeOptions(options),
        'one',
      );
    },

    liveCount(filter: Filter<TDoc> = {}): LiveQuery<TDoc, number> {
      return new LiveQuery<TDoc, number>(native, collName, filter, undefined, 'count');
    },

    liveAggregate<const S extends AggregateSpec<TDoc>>(
      spec: ExactAggregateSpec<S>,
    ): LiveQuery<TDoc, AggregateRow<TDoc, S>[]> {
      const { specJson } = serializeAggregate(spec);
      const filter = ((spec as { filter?: unknown }).filter ?? {}) as Record<string, unknown>;
      return new LiveQuery<TDoc, AggregateRow<TDoc, S>[]>(
        native,
        collName,
        filter,
        specJson,
        'aggregate',
      );
    },

    async search(query: string, options?: SearchOptions<TDoc>): Promise<SearchHit<TDoc>[]> {
      assertSearchQuery(query);
      const optionsJson = serializeSearchOptions(options as SearchOptions<never> | undefined);
      let rows: string;
      try {
        rows = await native.search(collName, query, optionsJson);
      } catch (err) {
        throw mapNativeError(err);
      }
      // Safety: same Rust-authority rationale as `find`: every stored
      // document was validated against the schema.
      return parseSearchHits<TDoc>(rows);
    },

    async explainSearch(query: string, options?: SearchOptions<TDoc>): Promise<SearchPlan> {
      assertSearchQuery(query);
      const optionsJson = serializeSearchOptions(options as SearchOptions<never> | undefined);
      let plan: string;
      try {
        plan = await native.explainSearch(collName, query, optionsJson);
      } catch (err) {
        throw mapNativeError(err);
      }
      return JSON.parse(plan) as SearchPlan;
    },

    liveSearch(query: string, options?: SearchOptions<TDoc>): LiveQuery<TDoc, SearchHit<TDoc>[]> {
      assertSearchQuery(query);
      return new LiveQuery<TDoc, SearchHit<TDoc>[]>(
        native,
        collName,
        options?.filter ?? {},
        liveSearchOptionsJson(query, options as SearchOptions<never> | undefined),
        'search',
      );
    },
  };
  return impl as unknown as Collection<TDoc, TRel>;
}

/**
 * Parses the native search result (`[{ doc, score }, …]`).
 *
 * @internal Shared with the transaction proxy.
 */
export function parseSearchHits<TDoc>(json: string): SearchHit<TDoc>[] {
  try {
    return JSON.parse(json) as SearchHit<TDoc>[];
  } catch {
    throw mapNativeError(new Error('[corruption] malformed search result'));
  }
}

// ── Compile-time DX guard: `$type` consumption (zero runtime) ─────────
//
// Proves the headline typed-collection DX is NOT silently hollow: a `db[coll]`
// proxy built from a LIVE `s.*` chain must expose `find()` typed as
// `Promise<Doc[]>` / `findOne()` as `Promise<Doc | null>` / `insert(doc)`
// accepting the document — NOT `Promise<unknown[]>`. This is TYPE-ONLY
// (no values, no JS emitted) and lives in a file the default
// `tsconfig.json` type-checks (`src/**/*`, `__tests__` excluded), so a
// regression that drops the inferred document type back to `unknown`
// fails `tsc --noEmit` (the CI typecheck gate) — mirroring the
// `_InferenceGuard` pattern in `s.ts`. The
// runtime-facing `expectTypeOf` mirror lives in
// `__tests__/collection.test.ts`.

/** `true` iff `A` and `B` are mutually assignable (exact type equality). */
type Equals<A, B> =
  (<G>() => G extends A ? 1 : 2) extends <G>() => G extends B ? 1 : 2 ? true : false;

/** Compile error unless `T` is exactly `true`. */
type AssertTrue<T extends true> = T;

// A LIVE `s.*` schema chain exercised end-to-end through the real
// `makeCollection` return type, so any regression in the typed-proxy
// generics is caught at `tsc --noEmit` time. `_dxProbe` is intentionally
// unused at runtime: module-private, unreferenced, never exported — a
// tree-shaker drops it with zero behavior impact.
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- used only in type assertions
declare const _dxProbe: {
  users: ReturnType<
    typeof makeCollection<{
      id: string;
      email: string;
      role: 'admin' | 'user';
      age?: number;
    }>
  >;
};

interface _UsersDoc {
  id: string;
  email: string;
  role: 'admin' | 'user';
  age?: number;
}

// `find()` MUST be `Promise<_UsersDoc[]>` (NOT `Promise<unknown[]>`).
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _FindReturnsDocArray = AssertTrue<
  Equals<Awaited<ReturnType<(typeof _dxProbe)['users']['find']>>, _UsersDoc[]>
>;
// `findOne()` MUST be `Promise<_UsersDoc | null>`.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _FindOneReturnsDocOrNull = AssertTrue<
  Equals<Awaited<ReturnType<(typeof _dxProbe)['users']['findOne']>>, _UsersDoc | null>
>;
// `count()` / `delete()` MUST be `Promise<number>`.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _CountReturnsNumber = AssertTrue<
  Equals<Awaited<ReturnType<(typeof _dxProbe)['users']['count']>>, number>
>;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _DeleteReturnsNumber = AssertTrue<
  Equals<Awaited<ReturnType<(typeof _dxProbe)['users']['delete']>>, number>
>;
// `insert` MUST accept the (partial) document — not `never` / `unknown`.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _InsertAcceptsDoc = AssertTrue<
  Equals<Parameters<(typeof _dxProbe)['users']['insert']>[0], Partial<_UsersDoc>>
>;
// `update` MUST take the typed operators and `upsert` MUST report its outcome.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _UpdateTakesOps = AssertTrue<
  Equals<Parameters<(typeof _dxProbe)['users']['update']>[1], UpdateOps<_UsersDoc>>
>;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _UpsertReturnsOutcome = AssertTrue<
  Equals<Awaited<ReturnType<(typeof _dxProbe)['users']['upsert']>>, 'inserted' | 'replaced'>
>;
// `$inc` MUST only name number fields.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _IncKeysAreNumeric = AssertTrue<
  Equals<keyof NonNullable<UpdateOperators<_UsersDoc>['$inc']>, 'age'>
>;
// `live()` MUST return `LiveQuery<_UsersDoc>` (NOT `LiveQuery<unknown>`).
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _LiveReturnsLiveQuery = AssertTrue<
  Equals<ReturnType<(typeof _dxProbe)['users']['live']>, LiveQuery<_UsersDoc>>
>;
// `liveOne()` MUST produce `_UsersDoc | null` and `liveCount()` a `number`.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _LiveOneValue = AssertTrue<
  Equals<ReturnType<(typeof _dxProbe)['users']['liveOne']>['value'], _UsersDoc | null>
>;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _LiveCountValue = AssertTrue<
  Equals<ReturnType<(typeof _dxProbe)['users']['liveCount']>['value'], number>
>;
// `search()` MUST resolve to typed hits and `liveSearch()` MUST hold them.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _SearchReturnsHits = AssertTrue<
  Equals<Awaited<ReturnType<(typeof _dxProbe)['users']['search']>>, SearchHit<_UsersDoc>[]>
>;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _LiveSearchValue = AssertTrue<
  Equals<ReturnType<(typeof _dxProbe)['users']['liveSearch']>['value'], SearchHit<_UsersDoc>[]>
>;
