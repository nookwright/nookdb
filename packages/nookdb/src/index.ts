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
import { encryptionKeyBuffer, withKey, type EncryptionOptions } from './encryption.js';
import { mapNativeError, NookInvalidArgError } from './errors.js';
import { toDescriptor } from './schema/s.js';

interface BindingModule {
  Database: {
    open(path: string, key?: Buffer): Promise<NativeDatabase>;
    openWithSchema(
      path: string,
      schemaDescriptor: string,
      optionsJson?: string | null,
      key?: Buffer,
    ): Promise<NativeSchemaDatabase>;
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
  /**
   * Records every change in a persistent, ordered change log, written in
   * the same transaction as the change: read it with `db.changeLog.read()`
   * or stream it with `db.changes()`. Off by default. `true` keeps every
   * entry; `maxEntries` keeps only the newest entries, `maxAge`
   * (milliseconds) drops older ones.
   */
  changeLog?: boolean | ChangeLogOptions;
  /**
   * Enables `db.undo()` / `db.redo()`. `true` makes every collection
   * undoable; `collections` limits it to some. `limit` is the number of
   * steps kept (default 100). The history lives in memory, per handle:
   * it starts empty on every open, and migrations are never undoable.
   */
  undo?: boolean | UndoOptions<keyof TSchema & string>;
  /**
   * The largest attachment this handle accepts, in bytes (default 64 MiB).
   * An `s.attachment().maxSize(...)` lower than this applies to its field.
   * A larger put fails with `NookInvalidArgError`.
   */
  maxAttachmentSize?: number;
  /**
   * Encrypts the database at rest with a 32-byte key (AES-256-GCM). A new
   * file, or an existing one that holds no data yet, becomes encrypted; an
   * encrypted file must always be opened with its key. A wrong or missing
   * key throws {@link NookEncryptionError}, and so does a key given for a
   * database that already holds unencrypted data (convert it with a backup
   * and restore). See the "Encryption at rest" guide for what is and is
   * not protected.
   */
  encryption?: EncryptionOptions;
}

/** Options of the bytes-only `open` overload. */
export interface OpenOptions {
  /** Encryption at rest, as for the schema overload. */
  encryption?: EncryptionOptions;
  schema?: never;
}

/** Change log retention, for `open(path, { changeLog })`. */
export interface ChangeLogOptions {
  /** Keep at most this many entries (the newest). */
  maxEntries?: number;
  /** Drop entries older than this many milliseconds. */
  maxAge?: number;
}

/** Undo settings, for `open(path, { undo })`. */
export interface UndoOptions<C extends string = string> {
  /** The undoable collections. Defaults to all of them. */
  collections?: readonly C[];
  /** Steps kept on the undo stack. Defaults to 100. */
  limit?: number;
}

function positiveInt(value: unknown, what: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    // eslint-disable-next-line @typescript-eslint/no-base-to-string -- any value, shown as given
    throw new NookInvalidArgError(`${what} must be a positive integer, got ${String(value)}`);
  }
  return value;
}

/** The JSON `openWithSchema` takes for `changeLog`, or `undefined`. */
function changeLogJson(changeLog: OpenSchemaOptions<SchemaShape>['changeLog']): string | undefined {
  if (changeLog === undefined || changeLog === false) return undefined;
  if (changeLog === true) return JSON.stringify({ changeLog: {} });
  if (typeof changeLog !== 'object' || changeLog === null) {
    throw new NookInvalidArgError('changeLog must be true, false or an object');
  }
  return JSON.stringify({
    changeLog: {
      maxEntries: positiveInt(changeLog.maxEntries, 'changeLog.maxEntries'),
      maxAge: positiveInt(changeLog.maxAge, 'changeLog.maxAge'),
    },
  });
}

/** The options JSON `openWithSchema` takes, or `undefined` for none. */
function openOptionsJson(options: OpenSchemaOptions<SchemaShape>): string | undefined {
  const changeLog = changeLogJson(options.changeLog);
  const max = options.maxAttachmentSize;
  if (max === undefined) return changeLog;
  if (typeof max !== 'number' || !Number.isSafeInteger(max) || max < 0) {
    throw new NookInvalidArgError('maxAttachmentSize must be a non-negative integer');
  }
  const json = changeLog === undefined ? {} : (JSON.parse(changeLog) as Record<string, unknown>);
  return JSON.stringify({ ...json, maxAttachmentSize: max });
}

/** The JSON `enableUndo` takes, or `undefined` when undo is off. */
function undoJson(
  undo: OpenSchemaOptions<SchemaShape>['undo'],
  schema: SchemaShape,
): string | undefined {
  if (undo === undefined || undo === false) return undefined;
  if (undo === true) return JSON.stringify({});
  if (typeof undo !== 'object' || undo === null) {
    throw new NookInvalidArgError('undo must be true, false or an object');
  }
  const collections = undo.collections === undefined ? undefined : [...undo.collections];
  for (const c of collections ?? []) {
    if (!Object.hasOwn(schema, c)) {
      throw new NookInvalidArgError(`undo.collections: unknown collection '${c}'`);
    }
  }
  return JSON.stringify({ collections, limit: positiveInt(undo.limit, 'undo.limit') });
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
export async function open(path: string, options?: OpenOptions): Promise<Database>;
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
  options?: OpenSchemaOptions<TSchema> | OpenOptions,
): Promise<Database | SchemaDatabase<TSchema>> {
  if (options?.schema === undefined) {
    const key = encryptionKeyBuffer(options?.encryption);
    try {
      const native = await withKey(key, () =>
        key === undefined
          ? getBinding().Database.open(path)
          : getBinding().Database.open(path, key),
      );
      return new Database(native);
    } catch (err) {
      throw mapNativeError(err);
    }
  }

  return openWithSchema(path, options as OpenSchemaOptions<TSchema>);
}

async function openWithSchema<TSchema extends SchemaShape>(
  path: string,
  options: OpenSchemaOptions<TSchema>,
): Promise<SchemaDatabase<TSchema>> {
  // Before the native open, so a rejected schema or migration list leaves
  // no file or lock behind.
  assertCollectionNamesAllowed(options.schema, RESERVED_COLLECTION_NAMES);
  const migrations = options.migrations ?? [];
  validateMigrations(migrations);
  const openJson = openOptionsJson(options);
  const enableUndo = undoJson(options.undo, options.schema);
  const key = encryptionKeyBuffer(options.encryption);

  let native: NativeSchemaDatabase;
  try {
    const descriptor = toDescriptor(options.schema as never);
    native = await withKey(key, () => {
      const binding = getBinding().Database;
      if (key !== undefined) return binding.openWithSchema(path, descriptor, openJson ?? null, key);
      return openJson === undefined
        ? binding.openWithSchema(path, descriptor)
        : binding.openWithSchema(path, descriptor, openJson);
    });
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
    // After the migrations, so they can never be undone.
    if (enableUndo !== undefined) {
      (native as NativeSchemaDatabase & { enableUndo(json: string): void }).enableUndo(enableUndo);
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

export {
  assertCollectionNamesAllowed,
  beginTransaction,
  Database,
  RESERVED_COLLECTION_NAMES,
} from './database.js';
export type {
  DbEntry,
  TransactionOptions,
  Migration,
  MigrationStatus,
  NativeDatabase,
  OpenTransaction,
  SchemaDatabase,
  SchemaShape,
  TxCollection,
  TxProxy,
} from './database.js';
export type { BackupStats, RestoreOptions, RestoreStats } from './backup.js';
export { ENCRYPTION_KEY_BYTES } from './encryption.js';
export type { EncryptionOptions } from './encryption.js';
export {
  HISTORY_MEMBER_NAMES,
  makeHistoryMembers,
  NookChangeLogTrimmedError,
  NookUndoConflictError,
  watchCommits,
} from './changes.js';
export type {
  ChangeEntry,
  ChangeLogApi,
  ChangeLogPage,
  ChangeLogReadOptions,
  ChangeOp,
  ChangesOptions,
  ChangeStream,
  HistoryBackend,
  HistoryMembers,
  SchemaChange,
  UndoOutcomeWire,
  UndoSource,
  UndoState,
} from './changes.js';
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
/**
 * Fills the generated id and the `.default(...)` values of a document, as
 * `insert` does. @internal Used by the Electron host so the authorizer sees
 * the document that is stored.
 */
export { applyDefaults } from './schema/defaults.js';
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
  AttachmentBuilder,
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
export type {
  AttachmentData,
  AttachmentField,
  AttachmentMeta,
  AttachmentMethods,
  AttachmentStream,
  CollectionAttachmentMethods,
  PutAttachmentOptions,
  StoredAttachment,
} from './attachments.js';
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
  NookEncryptionError,
  NookPlatformError,
  mapNativeError,
} from './errors.js';
export type {
  PlatformDescriptor,
  SupportedArch,
  SupportedLibc,
  SupportedPlatform,
} from './loader.js';
