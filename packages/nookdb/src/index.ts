import { loadBinding } from './loader.js';
import {
  assertCollectionNamesAllowed,
  Database,
  makeSchemaDatabase,
  RESERVED_COLLECTION_NAMES,
  runMigrations,
  validateMigrations,
  type Migration,
  type NativeDatabase,
  type SchemaDatabase,
  type SchemaShape,
} from './database.js';
import { type NativeSchemaDatabase } from './collection.js';
import { mapNativeError } from './errors.js';
import { toDescriptor } from './schema/s.js';

interface BindingModule {
  Database: {
    open(path: string): Promise<NativeDatabase>;
    openWithSchema(path: string, schemaDescriptor: string): Promise<NativeSchemaDatabase>;
  };
}

let bindingCache: BindingModule | null = null;
function getBinding(): BindingModule {
  if (bindingCache !== null) return bindingCache;
  // Cast is safe: this local BindingModule is the typed, wider view of the
  // loader's intentionally-`unknown` Database shape (FFI boundary narrowing).
  bindingCache = loadBinding() as BindingModule;
  return bindingCache;
}

/** Options accepted by the schema-aware `open` overload. */
export interface OpenSchemaOptions<TSchema extends SchemaShape> {
  /**
   * The schema object built with `s.*` (a map of collection name →
   * `s.collection(...)`). Drives both the authoritative server-side
   * compile and the fully-typed `db[collectionName]` proxies.
   */
  schema: TSchema;
  /**
   * User-defined migrations. Pending ones (versions the database has not
   * recorded) run during `open`, in ascending version order, each in its
   * own write transaction together with its ledger record. See
   * {@link Migration}.
   */
  migrations?: readonly Migration<TSchema>[];
}

/**
 * Opens (or creates) a Nook database at `path`.
 *
 * Pass `':memory:'` as the path for a new, empty database held entirely in
 * memory: nothing touches disk, every such `open` is independent, and the
 * data is gone on `close()`. The full API works on it, `backup()` included.
 *
 * **Bytes-only overload.** Returns the unstable bytes-level
 * {@link Database}.
 */
export async function open(path: string): Promise<Database>;
/**
 * Opens (or creates) a Nook database at `path`, bound to `options.schema`.
 * `':memory:'` opens a new in-memory database instead of a file (ideal for
 * tests).
 *
 * Returns the typed {@link SchemaDatabase} handle: `db[collectionName]`
 * is a fully-typed collection proxy whose document type derives from the
 * schema (no type duplication). The schema is compiled and
 * validated authoritatively by the Rust core.
 *
 * When `options.migrations` is given, pending migrations run before the
 * handle is returned. If one fails, the database is closed again and the
 * promise rejects with {@link NookMigrationError}.
 *
 * References (`s.ref`) that are new to the database (or point at another
 * collection than before) are then checked against the stored documents,
 * once. If a stored document references a document that does not exist,
 * the database is closed again and the promise rejects with
 * {@link NookReferenceError} naming it; repair such data in a migration.
 */
export async function open<TSchema extends SchemaShape>(
  path: string,
  options: OpenSchemaOptions<TSchema>,
): Promise<SchemaDatabase<TSchema>>;
export async function open<TSchema extends SchemaShape>(
  path: string,
  options?: OpenSchemaOptions<TSchema>,
): Promise<Database | SchemaDatabase<TSchema>> {
  if (options === undefined) {
    try {
      const native = await getBinding().Database.open(path);
      return new Database(native);
    } catch (err) {
      throw mapNativeError(err);
    }
  }

  // Before the native open, so a rejected schema or migration list leaves
  // no file or lock behind.
  assertCollectionNamesAllowed(options.schema, RESERVED_COLLECTION_NAMES);
  const migrations = options.migrations ?? [];
  validateMigrations(migrations);

  let native: NativeSchemaDatabase;
  try {
    native = await getBinding().Database.openWithSchema(
      path,
      toDescriptor(options.schema as never),
    );
  } catch (err) {
    throw mapNativeError(err);
  }
  try {
    await runMigrations(native, options.schema, migrations);
    // After the migrations, which may repair data: references new to this
    // database are checked against the stored documents.
    try {
      await native.verifyReferences();
    } catch (err) {
      throw mapNativeError(err);
    }
  } catch (err) {
    try {
      native.close();
    } catch {
      // Already closed; the original error is what matters.
    }
    throw err;
  }
  return makeSchemaDatabase(
    native,
    options.schema,
    migrations.map((m) => m.version),
  );
}

export { assertCollectionNamesAllowed, Database, RESERVED_COLLECTION_NAMES } from './database.js';
export type {
  DbEntry,
  Migration,
  MigrationStatus,
  NativeDatabase,
  SchemaDatabase,
  SchemaShape,
  TxCollection,
  TxProxy,
} from './database.js';
export type { BackupStats, RestoreOptions, RestoreStats } from './backup.js';
export { backupToPath, restoreFromPath } from './backup.js';
export type {
  Collection,
  CollectionBuilderLike,
  IncludeOptions,
  PlainOptions,
  InsertDoc,
  NativeSchemaDatabase,
  QueryOptions,
  SortKey,
  UpdateOperator,
  UpdateOperators,
  UpdateOps,
  UpdatePatch,
  UpsertResult,
} from './collection.js';
export { idFieldOf, liveOneFilter, serializeUpdate } from './collection.js';
export type { FieldCondition, FieldOperators, Filter, QueryPlan } from './filter.js';
export type {
  AggregatePlan,
  AggregateRow,
  AggregateSortField,
  AggregateSortKey,
  AggregateSpec,
  ExactAggregateSpec,
  GroupableField,
  NumberField,
  OrderableField,
} from './aggregate.js';
export type {
  SearchClausePlan,
  SearchFieldTerms,
  SearchHit,
  SearchOptions,
  SearchPlan,
} from './search.js';
export { LiveQuery, livePlaceholder } from './live.js';
export type { LiveIdleValue, LiveKind, LiveNative } from './live.js';
export { s, toDescriptor } from './schema/s.js';
export type {
  AnyBuilder,
  DocOf,
  OnDelete,
  RefOptions,
  RelationName,
  TimestampsOptions,
} from './schema/s.js';
export { relationName, relationsOf } from './relations.js';
export type {
  IncludeKey,
  RelationInfo,
  RelationMap,
  RelationsOf,
  WithIncluded,
} from './relations.js';
export type { FromOptions } from './schema/from.js';
export type { StandardSchemaV1 } from './schema/standard-schema.js';
export {
  NookError,
  NookStorageError,
  NookCorruptionError,
  NookConflictError,
  NookTransactionError,
  NookInvalidArgError,
  NookClosedError,
  NookSchemaError,
  NookMigrationError,
  NookReferenceError,
  NookPlatformError,
  mapNativeError,
} from './errors.js';
export type {
  PlatformDescriptor,
  SupportedArch,
  SupportedLibc,
  SupportedPlatform,
} from './loader.js';
