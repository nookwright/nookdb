import {
  mapNativeError,
  NookError,
  NookInvalidArgError,
  NookMigrationError,
  NookSchemaError,
  NookTransactionError,
  parseDocument,
  parseDocuments,
  withDocumentIndex,
} from './errors.js';
import {
  makeCollection,
  parseSearchHits,
  prepareBatch,
  serializeOptions,
  serializeUpdate,
  type Collection,
  type CollectionBuilderLike,
  type IncludeOptions,
  type NativeSchemaDatabase,
  type PlainOptions,
  type QueryOptions,
  type UpdateOps,
  type UpsertResult,
} from './collection.js';
import { serializeMutationFilter } from './mutation-filter.js';
import type { Filter } from './filter.js';
import { trackLiveQueries } from './live.js';
import type { IncludeKey, RelationsOf, WithIncluded } from './relations.js';
import {
  serializeAggregate,
  type AggregateRow,
  type AggregateSpec,
  type ExactAggregateSpec,
} from './aggregate.js';
import { applyDefaults } from './schema/defaults.js';
import { txAttachmentMethods, type AttachmentMethods } from './attachments.js';
import {
  assertSearchQuery,
  serializeSearchOptions,
  type SearchHit,
  type SearchOptions,
} from './search.js';
import {
  nativeRestoreOptions,
  type BackupStats,
  type NativeRestoreOptions,
  type RestoreOptions,
  type RestoreStats,
} from './backup.js';
import { keyBuffer, withKey } from './encryption.js';
import {
  defineHistoryMembers,
  HISTORY_MEMBER_NAMES,
  makeHistoryMembers,
  registerCommitWatch,
  type HistoryBackend,
  type HistoryMembers,
} from './changes.js';
import { nativeHistoryBackend, type HistoryNative } from './history-native.js';

/**
 * Shape of the native `Database` class produced by NAPI. Kept in this
 * file (rather than imported from the binding's `.d.ts`) so the wrapper
 * can be unit-tested with a stub.
 */
export interface NativeDatabase {
  put(collection: string, key: Buffer, value: Buffer): Promise<void>;
  get(collection: string, key: Buffer): Promise<Buffer | null>;
  delete(collection: string, key: Buffer): Promise<boolean>;
  listCollection(collection: string, limit?: number, after?: Buffer): Promise<DbEntry[]>;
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
  migrateListPending(versions: number[]): Promise<number[]>;
  listCollectionNames(): Promise<string[]>;
  close(): void;
}

/** The native copy of a `rekey` argument (`undefined` for `null`). */
function rekeyBuffer(key: Uint8Array | null): Buffer | undefined {
  return key === null ? undefined : keyBuffer(key, 'key');
}

/** One `(key, value)` pair returned from `listCollection`. */
export interface DbEntry {
  key: Buffer;
  value: Buffer;
}

/**
 * Public Nook database handle.
 *
 * **Stability:** Unstable, bytes-only API. For the typed, validated API
 * open the database with a schema (`open(path, { schema })`).
 */
export class Database {
  private readonly inner: NativeDatabase;

  /** Internal constructor. Use {@link open} instead. */
  constructor(inner: NativeDatabase) {
    this.inner = inner;
  }

  async put(collection: string, key: Buffer, value: Buffer): Promise<void> {
    try {
      await this.inner.put(collection, key, value);
    } catch (err) {
      throw mapNativeError(err);
    }
  }

  async get(collection: string, key: Buffer): Promise<Buffer | null> {
    try {
      return await this.inner.get(collection, key);
    } catch (err) {
      throw mapNativeError(err);
    }
  }

  async delete(collection: string, key: Buffer): Promise<boolean> {
    try {
      return await this.inner.delete(collection, key);
    } catch (err) {
      throw mapNativeError(err);
    }
  }

  /** Each call reads a new snapshot. Pass the last key as an exclusive cursor. */
  async listCollection(
    collection: string,
    page?: { limit: number; after?: Buffer },
  ): Promise<DbEntry[]> {
    if (page !== undefined) {
      if (!Number.isInteger(page?.limit) || page.limit < 0 || page.limit > 0xffff_ffff) {
        throw new NookInvalidArgError(
          'listCollection: limit must be a non-negative 32-bit integer',
        );
      }
      if (page.after !== undefined && !Buffer.isBuffer(page.after)) {
        throw new NookInvalidArgError('listCollection: after must be a Buffer');
      }
    }
    try {
      if (page === undefined) return await this.inner.listCollection(collection);
      const { limit, after } = page;
      const rows = await this.inner.listCollection(collection, limit, after);
      // Older bindings ignore both extra arguments and return the full list.
      if (after && rows.length && rows[0]!.key.compare(after) <= 0) {
        const start = rows.findIndex(({ key }) => key.compare(after) > 0);
        return start < 0 ? [] : rows.slice(start, start + limit);
      }
      return rows.length > limit ? rows.slice(0, limit) : rows;
    } catch (err) {
      throw mapNativeError(err);
    }
  }

  async backup(destPath: string): Promise<BackupStats> {
    try {
      return await this.inner.backup(destPath);
    } catch (err) {
      throw mapNativeError(err);
    }
  }

  async restore(srcPath: string, opts?: RestoreOptions): Promise<RestoreStats> {
    const { native, key } = nativeRestoreOptions(opts);
    try {
      return await withKey(key, () => this.inner.restore(srcPath, native));
    } catch (err) {
      throw mapNativeError(err);
    }
  }

  /**
   * Re-encrypts an encrypted database with `key` (32 bytes), or decrypts
   * it for `null`, in one write transaction. See the schema handle's
   * `rekey`.
   */
  async rekey(key: Uint8Array | null): Promise<void> {
    const copy = rekeyBuffer(key);
    try {
      await withKey(copy, () => this.inner.rekey(copy ?? null));
    } catch (err) {
      throw mapNativeError(err);
    }
  }

  async migrateStatus(): Promise<{ currentVersion: number; appliedCount: number }> {
    try {
      return await this.inner.migrateStatus();
    } catch (err) {
      throw mapNativeError(err);
    }
  }

  async migrateRun(versions: number[]): Promise<void> {
    try {
      await this.inner.migrateRun(versions);
    } catch (err) {
      throw mapNativeError(err);
    }
  }

  async migrateListApplied(): Promise<number[]> {
    try {
      return await this.inner.migrateListApplied();
    } catch (err) {
      throw mapNativeError(err);
    }
  }

  /** Returns the versions in `versions` that the ledger has not recorded, in the given order. */
  async migrateListPending(versions: number[]): Promise<number[]> {
    try {
      return await this.inner.migrateListPending(versions);
    } catch (err) {
      throw mapNativeError(err);
    }
  }

  async listCollectionNames(): Promise<string[]> {
    try {
      return await this.inner.listCollectionNames();
    } catch (err) {
      throw mapNativeError(err);
    }
  }

  /**
   * Releases the underlying database handle. Calling `close()` again (or
   * any other method) after the database is closed throws
   * {@link NookClosedError}.
   */
  close(): void {
    try {
      this.inner.close();
    } catch (err) {
      throw mapNativeError(err);
    }
  }
}

// ── Schema-aware (typed) database handle ─────────────────────────────────────

/**
 * A schema object as passed to `open(path, { schema })`: a map from
 * collection name to the `s.collection(...)` builder. Each builder's
 * `$type` phantom carries that collection's inferred document type
 * (`DocOf`), so the returned handle is fully typed with **no type
 * duplication**.
 *
 * Constrained structurally (the `CollectionBuilder` class is not exported
 * from `s.ts`) via {@link CollectionBuilderLike}, whose `$type` member is
 * `unknown` here so any concrete builder map is assignable while each
 * collection's *own* `$type` is still recovered per key in
 * {@link SchemaDatabase}.
 */
export type SchemaShape = Record<string, CollectionBuilderLike<unknown>>;

/**
 * The collection proxy presented inside a `db.transaction(async (tx) => …)`
 * callback (and to a migration's `up`). Same surface as the top-level
 * {@link Collection} (insert / insertMany / find / findOne / count / delete /
 * update / upsert / search) but every op is bound to the enclosing write transaction;
 * reads, and the results of `delete` / `update` / `upsert`, see the
 * transaction's own uncommitted writes. Each write is checked when it is
 * called: a failing write rejects at once and leaves the transaction as it
 * was, so the callback may catch the error and go on.
 */
export interface TxCollection<TDoc, TRel = Record<never, never>> extends AttachmentMethods<TDoc> {
  insert(doc: Partial<TDoc>): Promise<void>;
  insertMany(docs: readonly Partial<TDoc>[]): Promise<string[]>;
  find<const I extends readonly IncludeKey<TRel>[]>(
    filter: Filter<TDoc> | undefined,
    options: IncludeOptions<TRel, I>,
  ): Promise<WithIncluded<TDoc, TRel, I>[]>;
  find(filter?: Filter<TDoc>, options?: PlainOptions): Promise<TDoc[]>;
  findOne<const I extends readonly IncludeKey<TRel>[]>(
    filter: Filter<TDoc> | undefined,
    options: IncludeOptions<TRel, I>,
  ): Promise<WithIncluded<TDoc, TRel, I> | null>;
  findOne(filter?: Filter<TDoc>, options?: PlainOptions): Promise<TDoc | null>;
  count(filter?: Filter<TDoc>, options?: QueryOptions): Promise<number>;
  /** {@link Collection.aggregate}, seeing the transaction's own writes. */
  aggregate<const S extends AggregateSpec<TDoc>>(
    spec: ExactAggregateSpec<S>,
  ): Promise<AggregateRow<TDoc, S>[]>;
  delete(filter?: Filter<TDoc>): Promise<number>;
  update(filter: Filter<TDoc>, ops: UpdateOps<TDoc>): Promise<number>;
  upsert(doc: Partial<TDoc>): Promise<UpsertResult>;
  /** Full-text search that also sees the transaction's own writes. */
  search(query: string, options?: SearchOptions<TDoc>): Promise<SearchHit<TDoc>[]>;
}

/**
 * The typed proxy passed into a `db.transaction(async (tx) => …)`
 * callback: `tx[collName]` is a {@link TxCollection} whose document
 * type mirrors the schema's per-collection `$type` phantom (same
 * inference rules as the top-level {@link SchemaDatabase}).
 */
export type TxProxy<TSchema extends SchemaShape> = {
  readonly [K in keyof TSchema]: TxCollection<TSchema[K]['$type'], RelationsOf<TSchema, K>>;
};

/** Options of `db.transaction(cb, options)`. */
export interface TransactionOptions {
  /**
   * `false` keeps the transaction out of the undo history: it pushes no
   * undo step and leaves redo intact (use it for writes the user did not
   * make, such as changes pulled from a server). Undoing an earlier step
   * whose documents it changed is then refused with
   * `NookUndoConflictError`. Defaults to `true`. It is recorded in the
   * change log either way.
   */
  undoable?: boolean;
}

/**
 * One user-defined migration, passed to `open(path, { schema, migrations })`.
 *
 * Pending migrations (versions the database has not recorded) run when the
 * database opens, in ascending `version` order. Each runs in its own write
 * transaction together with its ledger record: if `up` throws (or its
 * writes fail at commit), that migration leaves no trace and `open`
 * rejects with {@link NookMigrationError}; migrations that completed
 * before it stay applied.
 */
export interface Migration<TSchema extends SchemaShape> {
  /** Positive integer, unique within the list. New migrations need a version above every applied one. */
  version: number;
  /** Optional label, used in error messages. */
  name?: string;
  /** The migration body. `tx` is the same proxy `db.transaction` passes to its callback. */
  up(tx: TxProxy<TSchema>): Promise<unknown>;
}

/** Snapshot of the migration ledger. */
export interface MigrationStatus {
  /** The highest applied version, or 0. */
  currentVersion: number;
  /** How many versions are recorded as applied. */
  appliedCount: number;
  /** Versions from the `migrations` passed to `open` that are not applied, in ascending order. */
  pending: number[];
}

/**
 * The handle returned by `open(path, { schema })`.
 *
 * `db[collectionName]` is the typed {@link Collection} proxy for that
 * collection, with its document type recovered from the matching
 * builder's `$type` phantom — so `db.users.find()` is
 * `Promise<{ id: string; … }[]>`, **not** `Promise<unknown[]>`. `close()`
 * releases the underlying native handle.
 */
export type SchemaDatabase<TSchema extends SchemaShape> = {
  readonly [K in keyof TSchema]: Collection<TSchema[K]['$type'], RelationsOf<TSchema, K>>;
} & {
  /**
   * Releases the underlying database handle. Calling any collection op
   * after `close()` throws {@link NookClosedError}.
   */
  close(): void;
  backup(destPath: string): Promise<BackupStats>;
  restore(srcPath: string, opts?: RestoreOptions): Promise<RestoreStats>;
  /**
   * Changes the encryption key of an encrypted database to `key` (32
   * bytes), or decrypts it in place for `null`, in one write transaction:
   * every document and change log entry is re-encrypted and the indexes
   * are rebuilt. A crash or error leaves the database under the old key.
   * Reopen with the new key afterwards.
   *
   * Throws {@link NookEncryptionError} on a database that is not
   * encrypted: encrypting in place would leave the old plaintext in the
   * file's free pages. Back it up and restore the backup into a new
   * database opened with a key instead.
   */
  rekey(key: Uint8Array | null): Promise<void>;
  /** The migration ledger, with the pending versions of the `migrations` passed to `open`. */
  migrateStatus(): Promise<MigrationStatus>;
  /**
   * Records `versions` as applied without running any code (for example to
   * baseline a database whose data already matches). Already-recorded
   * versions are skipped.
   */
  migrateRun(versions: number[]): Promise<void>;
  migrateListApplied(): Promise<number[]>;
  /**
   * Returns the versions not applied yet, in the given order. Defaults to
   * the versions of the `migrations` passed to `open`.
   */
  migrateListPending(versions?: number[]): Promise<number[]>;
  listCollectionNames(): Promise<string[]>;
  /**
   * Runs `cb` inside a single atomic write transaction. Every
   * `tx.collection.insert` / `insertMany` / `delete` / `update` / `upsert`
   * issued from the callback is committed together, in one durable write,
   * when `cb` returns; any throw inside `cb` rolls the entire transaction
   * back. Each write runs (and fails) when it is called, at a cost that
   * does not depend on how many writes came before it.
   *
   * The transaction does not block other writers while `cb` runs, and its
   * reads see their commits. If such a commit makes one of the
   * transaction's writes fail (for example a unique value taken in the
   * meantime), the commit rejects with that error and nothing is written.
   *
   * Nested transactions are not supported — calling `transaction` from
   * within an already-running `transaction` callback throws
   * {@link NookTransactionError}.
   *
   * Reads inside the callback (`tx.collection.find` / `findOne` /
   * `count`) see the transaction's own uncommitted writes, and
   * `tx.collection.delete` returns the number of documents it removes.
   *
   * The whole transaction is one undo step; pass `{ undoable: false }` to
   * keep it out of the undo history.
   */
  transaction<T>(
    cb: (tx: TxProxy<TSchema>) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T>;
} & HistoryMembers<TSchema>;

/** The database-level members of {@link SchemaDatabase} (everything but the collections). */
type SchemaDatabaseMember = keyof SchemaDatabase<Record<never, never>>;

/**
 * Collection names that cannot be used in a schema because the database
 * handle already has a member with that name (`db.close`, `db.backup`, …).
 * A compile-time guard at the bottom of this file keeps the list equal to
 * the members of {@link SchemaDatabase}.
 */
export const RESERVED_COLLECTION_NAMES = [
  'close',
  'backup',
  'restore',
  'rekey',
  'migrateStatus',
  'migrateRun',
  'migrateListApplied',
  'migrateListPending',
  'listCollectionNames',
  'transaction',
  ...HISTORY_MEMBER_NAMES,
] as const satisfies readonly SchemaDatabaseMember[];

/**
 * Throws {@link NookSchemaError} when a schema declares a collection whose
 * name is in `reserved` (or is `__proto__`, which cannot be an own
 * property of a plain object). Such a collection would shadow a handle
 * member or vanish from the handle, so it is rejected before anything is
 * opened.
 *
 * @param handleKind - how the error message refers to the handle.
 */
export function assertCollectionNamesAllowed(
  schema: SchemaShape,
  reserved: readonly string[],
  handleKind = 'database handle',
): void {
  for (const name of Object.keys(schema)) {
    if (name === '__proto__' || reserved.includes(name)) {
      throw new NookSchemaError(
        `collection name '${name}' is reserved: it clashes with the ${handleKind}'s own '${name}' member`,
      );
    }
  }
}

/**
 * Per-`NativeSchemaDatabase` "is a write transaction currently in flight?"
 * flag, used to reject nested `db.transaction(...)` calls (nested
 * transactions are not supported). Scoped via {@link WeakMap}
 * rather than a property on `SchemaDatabase` so each native instance
 * carries its own flag and the entry is garbage-collected together with
 * the native handle.
 */
const inWriteTxnFlags = new WeakMap<NativeSchemaDatabase, boolean>();

/**
 * Runs `cb` in one write transaction on `native`: commits when it
 * resolves, rolls back when it throws. `cb` also receives the raw
 * transaction handle so internal callers can add extra ops (the
 * migration ledger record) to the same transaction.
 *
 * Rejects nested use on the same `native` with {@link NookTransactionError}.
 */
async function runTransaction<TSchema extends SchemaShape, T>(
  native: NativeSchemaDatabase,
  schema: TSchema,
  cb: (tx: TxProxy<TSchema>, txHandle: number) => Promise<T>,
  undoable = true,
): Promise<T> {
  if (inWriteTxnFlags.get(native) === true) {
    throw new NookTransactionError('nested transactions are not supported');
  }
  inWriteTxnFlags.set(native, true);

  let txHandle: number;
  try {
    txHandle = undoable ? await native.beginWriteTxn() : await native.beginWriteTxn(false);
  } catch (err) {
    // `beginWriteTxn` failed before any state changed on the Rust
    // side — release the flag here so a subsequent `transaction`
    // call on this `native` can proceed.
    inWriteTxnFlags.delete(native);
    throw mapNativeError(err);
  }

  const tx = makeTxProxy<TSchema>(native, txHandle, schema);

  try {
    const result = await cb(tx, txHandle);
    await native.commitWriteTxn(txHandle);
    return result;
  } catch (err) {
    // The user's `cb` (or `commitWriteTxn`) threw. Roll back the
    // transaction, but swallow any rollback error so the
    // user-visible error is the original cause — not a secondary
    // "[transaction] unknown tx handle" if the commit already ended it.
    try {
      await native.rollbackWriteTxn(txHandle);
    } catch {
      // Intentionally swallowed: surface the ORIGINAL error.
    }
    // Re-throw policy:
    //
    // Most inner paths are already typed: `makeTxCollection`'s per-op try/catches
    // route NAPI errors through `mapNativeError`, so cb-internal failures are
    // already `NookError` subclasses when they hit this catch. But `commitWriteTxn`
    // (the line above) calls into NAPI raw — commit-time failures (e.g. an insert
    // that conflicts with a write committed while the transaction was open)
    // arrive here untyped. So we map only `Error` instances that are NOT already `NookError`,
    // preserving subclass identity for everything else (and propagating user-thrown
    // non-`Error` values unchanged).
    throw err instanceof NookError ? err : err instanceof Error ? mapNativeError(err) : err;
  } finally {
    inWriteTxnFlags.delete(native);
  }
}

/**
 * A write transaction opened with {@link beginTransaction}: run operations
 * on `tx`, then end it with exactly one `commit()` or `rollback()`.
 */
export interface OpenTransaction<TSchema extends SchemaShape> {
  /** The same proxy `db.transaction` passes to its callback. */
  readonly tx: TxProxy<TSchema>;
  /**
   * Writes every operation in one durable write. Rejects with the
   * operation's error if another writer's commit made one of them fail
   * (nothing is written then), and with {@link NookTransactionError} when
   * the transaction already ended.
   */
  commit(): Promise<void>;
  /** Discards the transaction. Does nothing once it has ended. */
  rollback(): Promise<void>;
}

type TransactionOpener = (undoable: boolean) => Promise<OpenTransaction<SchemaShape>>;

const transactionOpeners = new WeakMap<object, TransactionOpener>();

/**
 * Opens a write transaction on `db` (a handle returned by
 * `open(path, { schema })`) without a callback, for integrations that
 * drive a transaction from somewhere else, such as a renderer process
 * over a bridge. Application code uses `db.transaction(cb)`.
 *
 * Unlike `db.transaction`, any number of these may be open at the same
 * time; each one is independent. An open transaction holds no lock: other
 * writers keep committing, and its reads see their commits (see
 * `db.transaction`). Its writes stay in memory until `commit()`. A
 * transaction that is never ended keeps that memory, so always end it.
 *
 * @throws {NookInvalidArgError} when `db` is not a database handle.
 */
export async function beginTransaction<TSchema extends SchemaShape>(
  db: SchemaDatabase<TSchema>,
  options?: TransactionOptions,
): Promise<OpenTransaction<TSchema>> {
  const opener = transactionOpeners.get(db);
  if (opener === undefined) {
    throw new NookInvalidArgError('beginTransaction: not a database handle');
  }
  return (await opener(options?.undoable !== false)) as unknown as OpenTransaction<TSchema>;
}

/** The {@link TransactionOpener} of the handle over `native`. */
function transactionOpener<TSchema extends SchemaShape>(
  native: NativeSchemaDatabase,
  schema: TSchema,
): (undoable: boolean) => Promise<OpenTransaction<TSchema>> {
  return async (undoable) => {
    let txHandle: number;
    try {
      txHandle = undoable ? await native.beginWriteTxn() : await native.beginWriteTxn(false);
    } catch (err) {
      throw mapNativeError(err);
    }
    let ended = false;
    return {
      tx: makeTxProxy<TSchema>(native, txHandle, schema),
      async commit(): Promise<void> {
        if (ended) throw new NookTransactionError('the transaction has already ended');
        ended = true;
        try {
          await native.commitWriteTxn(txHandle);
        } catch (err) {
          throw err instanceof NookError ? err : mapNativeError(err);
        }
      },
      async rollback(): Promise<void> {
        if (ended) return;
        ended = true;
        try {
          await native.rollbackWriteTxn(txHandle);
        } catch {
          // Already gone on the native side: nothing left to discard.
        }
      },
    };
  };
}

/** Largest migration version the ledger can store (`u32`). */
const MAX_MIGRATION_VERSION = 0xffff_ffff;

/**
 * Checks the shape of a `migrations` list before anything is opened.
 *
 * @throws {NookMigrationError} when the list is not an array, an entry is
 *   not an object, a `version` is not an integer in 1..2^32-1 or repeats,
 *   `up` is not a function, or `name` is not a string.
 */
export function validateMigrations(migrations: unknown): void {
  if (!Array.isArray(migrations)) {
    throw new NookMigrationError('migrations must be an array');
  }
  const seen = new Set<number>();
  for (const [i, m] of (migrations as unknown[]).entries()) {
    if (typeof m !== 'object' || m === null) {
      throw new NookMigrationError(`migrations[${String(i)}] must be an object`);
    }
    const { version, name, up } = m as { version?: unknown; name?: unknown; up?: unknown };
    if (
      typeof version !== 'number' ||
      !Number.isInteger(version) ||
      version < 1 ||
      version > MAX_MIGRATION_VERSION
    ) {
      throw new NookMigrationError(
        `migrations[${String(i)}].version must be an integer from 1 to ${String(MAX_MIGRATION_VERSION)}, got ${String(version)}`,
      );
    }
    if (seen.has(version)) {
      throw new NookMigrationError(`migration version ${String(version)} appears more than once`);
    }
    seen.add(version);
    if (typeof up !== 'function') {
      throw new NookMigrationError(`migration ${String(version)} has no up() function`);
    }
    if (name !== undefined && typeof name !== 'string') {
      throw new NookMigrationError(`migration ${String(version)} has a non-string name`);
    }
  }
}

/**
 * Runs the pending `migrations` (already checked by
 * {@link validateMigrations}) in ascending version order, each in its own
 * write transaction together with its ledger record. Resolves to the
 * versions that ran.
 *
 * @throws {NookMigrationError} when the list does not fit the ledger (a
 *   pending version below an applied one), or naming the version (and
 *   name) of the migration that failed, with the original error as `cause`.
 */
export async function runMigrations<TSchema extends SchemaShape>(
  native: NativeSchemaDatabase,
  schema: TSchema,
  migrations: readonly Migration<TSchema>[],
): Promise<number[]> {
  if (migrations.length === 0) return [];
  let pending: number[];
  try {
    pending = await native.migratePlan(migrations.map((m) => m.version));
  } catch (err) {
    throw mapNativeError(err);
  }
  const byVersion = new Map(migrations.map((m) => [m.version, m]));
  for (const version of pending) {
    const migration = byVersion.get(version);
    if (migration === undefined) continue;
    try {
      await runTransaction(native, schema, async (tx, txHandle) => {
        await migration.up(tx);
        try {
          await native.txRecordMigration(txHandle, version);
        } catch (err) {
          throw mapNativeError(err);
        }
      });
    } catch (err) {
      const label =
        migration.name === undefined ? String(version) : `${String(version)} (${migration.name})`;
      const reason = err instanceof Error ? err.message : String(err);
      throw new NookMigrationError(`migration ${label} failed: ${reason}`, { cause: err });
    }
  }
  return pending;
}

/**
 * Builds the typed {@link SchemaDatabase} handle from an already-opened
 * schema-aware native database plus the original schema object.
 *
 * One {@link makeCollection} proxy is created per declared collection;
 * `close()` is forwarded to the native handle through the same
 * `try/catch → mapNativeError` pattern as {@link Database.close}.
 * `migrationVersions` are the versions of the `migrations` passed to
 * `open`, reported as pending by `migrateStatus` until applied.
 * `historyBackend` replaces the change log / undo backend built from the
 * native binding (a native implementation whose calls are all
 * asynchronous, such as the Tauri client, supplies its own).
 */
export function makeSchemaDatabase<TSchema extends SchemaShape>(
  native: NativeSchemaDatabase,
  schema: TSchema,
  migrationVersions: readonly number[] = [],
  historyBackend?: HistoryBackend,
): SchemaDatabase<TSchema> {
  const registered = [...migrationVersions].sort((a, b) => a - b);
  const backend =
    historyBackend ?? nativeHistoryBackend(native as NativeSchemaDatabase & Partial<HistoryNative>);
  const history = makeHistoryMembers<TSchema>(backend);
  const disposeLiveQueries = trackLiveQueries(native);
  const handle: Record<string, unknown> = {
    close(): void {
      history.control.dispose();
      try {
        native.close();
      } catch (err) {
        throw mapNativeError(err);
      } finally {
        disposeLiveQueries();
      }
    },
    async backup(destPath: string): Promise<BackupStats> {
      try {
        return await native.backup(destPath);
      } catch (err) {
        throw mapNativeError(err);
      }
    },
    async restore(srcPath: string, opts?: RestoreOptions): Promise<RestoreStats> {
      const { native: nativeOpts, key } = nativeRestoreOptions(opts);
      try {
        return await withKey(key, () => native.restore(srcPath, nativeOpts));
      } catch (err) {
        throw mapNativeError(err);
      }
    },
    async rekey(key: Uint8Array | null): Promise<void> {
      const copy = rekeyBuffer(key);
      try {
        await withKey(copy, () => native.rekey(copy ?? null));
      } catch (err) {
        throw mapNativeError(err);
      }
    },
    async migrateStatus(): Promise<MigrationStatus> {
      try {
        const status = await native.migrateStatus();
        const pending = await native.migrateListPending(registered);
        return {
          currentVersion: status.currentVersion,
          appliedCount: status.appliedCount,
          pending,
        };
      } catch (err) {
        throw mapNativeError(err);
      }
    },
    async migrateRun(versions: number[]): Promise<void> {
      try {
        await native.migrateRun(versions);
      } catch (err) {
        throw mapNativeError(err);
      }
    },
    async migrateListApplied(): Promise<number[]> {
      try {
        return await native.migrateListApplied();
      } catch (err) {
        throw mapNativeError(err);
      }
    },
    async migrateListPending(versions: number[] = registered): Promise<number[]> {
      try {
        return await native.migrateListPending(versions);
      } catch (err) {
        throw mapNativeError(err);
      }
    },
    async listCollectionNames(): Promise<string[]> {
      try {
        return await native.listCollectionNames();
      } catch (err) {
        throw mapNativeError(err);
      }
    },
    async transaction<T>(
      cb: (tx: TxProxy<TSchema>) => Promise<T>,
      options?: TransactionOptions,
    ): Promise<T> {
      return runTransaction(native, schema, (tx) => cb(tx), options?.undoable !== false);
    },
  };
  defineHistoryMembers(handle, history.members);
  registerCommitWatch(handle, (onCommit) => backend.watch(onCommit));
  transactionOpeners.set(handle, transactionOpener(native, schema));

  // Checked against the handle's actual members so a newly added db-level
  // method can never be silently overwritten by a collection.
  assertCollectionNamesAllowed(schema, Object.keys(handle));
  for (const [collName, builder] of Object.entries(schema)) {
    handle[collName] = makeCollection(native, collName, builder);
  }

  return handle as SchemaDatabase<TSchema>;
}

/**
 * Builds the {@link TxProxy} passed into a `db.transaction(cb)`
 * callback: one {@link TxCollection} per declared schema entry, every
 * op bound to the in-flight `txHandle`.
 */
function makeTxProxy<TSchema extends SchemaShape>(
  native: NativeSchemaDatabase,
  txHandle: number,
  schema: TSchema,
): TxProxy<TSchema> {
  const proxy: Record<string, unknown> = {};

  for (const [collName, builder] of Object.entries(schema)) {
    proxy[collName] = makeTxCollection(native, txHandle, collName, builder);
  }

  return proxy as TxProxy<TSchema>;
}

/**
 * Builds the typed transaction-bound collection proxy for one
 * collection. The shape mirrors {@link makeCollection} (the top-level
 * proxy), except that every native call routes through the `tx*`
 * primitives bound to `txHandle`: writes are kept on the Rust side until
 * `db.transaction` commits them atomically, and reads see them.
 */
function makeTxCollection<TDoc>(
  native: NativeSchemaDatabase,
  txHandle: number,
  collName: string,
  builder: CollectionBuilderLike<TDoc>,
): TxCollection<TDoc> {
  const impl = {
    ...txAttachmentMethods<TDoc>(native, txHandle, collName, builder),
    async insert(doc: Partial<TDoc>): Promise<void> {
      const filled = applyDefaults(builder, doc);
      try {
        await native.txInsert(txHandle, collName, JSON.stringify(filled));
      } catch (err) {
        throw mapNativeError(err);
      }
    },
    async insertMany(docs: readonly Partial<TDoc>[]): Promise<string[]> {
      const { json, ids } = prepareBatch(builder, docs);
      if (ids.length === 0) return [];
      try {
        await native.txInsertMany(txHandle, collName, json);
      } catch (err) {
        throw withDocumentIndex(mapNativeError(err));
      }
      return ids;
    },
    async find(filter: Filter<TDoc> = {}, options?: QueryOptions): Promise<TDoc[]> {
      const optionsJson = serializeOptions(options);
      let rows: string;
      try {
        rows = await native.txFind(txHandle, collName, JSON.stringify(filter), optionsJson);
      } catch (err) {
        throw mapNativeError(err);
      }
      // Safety: same Rust-authority / schema-driven codec rationale as
      // `makeCollection`'s `find`: every stored doc has been validated.
      return parseDocuments<TDoc>(rows);
    },
    async findOne(filter: Filter<TDoc> = {}, options?: QueryOptions): Promise<TDoc | null> {
      const optionsJson = serializeOptions(options);
      let row: string | null;
      try {
        row = await native.txFindOne(txHandle, collName, JSON.stringify(filter), optionsJson);
      } catch (err) {
        throw mapNativeError(err);
      }
      return parseDocument<TDoc>(row);
    },
    async count(filter: Filter<TDoc> = {}, options?: QueryOptions): Promise<number> {
      const optionsJson = serializeOptions(options);
      try {
        return await native.txCount(txHandle, collName, JSON.stringify(filter), optionsJson);
      } catch (err) {
        throw mapNativeError(err);
      }
    },
    async aggregate<const S extends AggregateSpec<TDoc>>(
      spec: ExactAggregateSpec<S>,
    ): Promise<AggregateRow<TDoc, S>[]> {
      const { filterJson, specJson } = serializeAggregate(spec);
      let rows: string;
      try {
        rows = await native.txAggregate(txHandle, collName, filterJson, specJson);
      } catch (err) {
        throw mapNativeError(err);
      }
      return JSON.parse(rows) as AggregateRow<TDoc, S>[];
    },
    async delete(filter?: Filter<TDoc>): Promise<number> {
      try {
        return await native.txDeleteMany(
          txHandle,
          collName,
          arguments.length === 0 ? '{}' : serializeMutationFilter(filter),
        );
      } catch (err) {
        throw mapNativeError(err);
      }
    },
    async update(filter: Record<string, unknown>, ops: UpdateOps<TDoc>): Promise<number> {
      try {
        return await native.txUpdate(
          txHandle,
          collName,
          serializeMutationFilter(filter),
          serializeUpdate(ops),
        );
      } catch (err) {
        throw mapNativeError(err);
      }
    },
    async upsert(doc: Partial<TDoc>): Promise<UpsertResult> {
      const filled = applyDefaults(builder, doc);
      try {
        return (await native.txUpsert(txHandle, collName, JSON.stringify(filled))) as UpsertResult;
      } catch (err) {
        throw mapNativeError(err);
      }
    },
    async search(query: string, options?: SearchOptions<TDoc>): Promise<SearchHit<TDoc>[]> {
      assertSearchQuery(query);
      const optionsJson = serializeSearchOptions(options as SearchOptions<never> | undefined);
      let rows: string;
      try {
        rows = await native.txSearch(txHandle, collName, query, optionsJson);
      } catch (err) {
        throw mapNativeError(err);
      }
      return parseSearchHits<TDoc>(rows);
    },
  };
  // The typed signatures (generic over `include`) are on `TxCollection`.
  return impl as unknown as TxCollection<TDoc>;
}

// ── Compile-time SchemaDatabase type guard (zero runtime) ─
//
// Pins the REAL user seam: `SchemaDatabase<typeof _seedSchema>` (what a caller
// actually gets from `open(path, { schema })`), NOT just `makeCollection<…>`
// directly (which the `_dxProbe` in collection.ts already covers).
//
// If `SchemaDatabase` regresses so that `db.users.find()` widens to
// `Promise<unknown[]>` instead of `Promise<Doc[]>`, the `AssertTrue<Equals<…>>`
// aliases below produce a compile error at `tsc --noEmit` time (the CI typecheck
// gate), because `Equals<unknown[], Doc[]>` evaluates to `false`, which is not
// assignable to the `true` constraint.
//
// This is TYPE-ONLY (zero runtime behavior impact): `_seedSchema` is a `const`
// that is module-private, never exported, and never referenced by any runtime
// path — a tree-shaker drops it. The `s` import is also only used in this block.
//
// Lives in `src/database.ts` (included by `tsconfig.json`'s `src/**/*`) so
// `pnpm --filter nookdb typecheck` / `pnpm lint` enforces it; `__tests__/` is
// excluded by tsconfig and `expectTypeOf` is a vitest-run no-op, so the guard
// MUST live in `src/`.

import { s as _s } from './schema/s.js';

/** `true` iff `A` and `B` are mutually assignable (exact type equality). */
type _Equals<A, B> =
  (<G>() => G extends A ? 1 : 2) extends <G>() => G extends B ? 1 : 2 ? true : false;

/** Compile error unless `T` is exactly `true`. */
type _AssertTrue<T extends true> = T;

// A LIVE `s.*` schema chain — mirrors the `_liveCanonical` pattern in
// `s.ts`. Module-private const: never exported, never referenced at runtime.
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- used only in type assertions
const _seedSchema = {
  users: _s
    .collection({
      id: _s.id(),
      email: _s.string().email(),
      role: _s.enum(['admin', 'user'] as const),
    })
    .uniqueIndex('email')
    .index('role'),
};

// The mapped handle type the user receives from `open(path, { schema })`.
type _SeedDb = SchemaDatabase<typeof _seedSchema>;

// `db.users.find()` MUST resolve to `Doc[]` (NOT `unknown[]`).
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _SeedFindReturnsDocArray = _AssertTrue<
  _Equals<
    Awaited<ReturnType<_SeedDb['users']['find']>>,
    { id: string; email: string; role: 'admin' | 'user' }[]
  >
>;

// `db.users.findOne()` MUST resolve to `Doc | null`.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _SeedFindOneReturnsDocOrNull = _AssertTrue<
  _Equals<
    Awaited<ReturnType<_SeedDb['users']['findOne']>>,
    { id: string; email: string; role: 'admin' | 'user' } | null
  >
>;

// `SchemaDatabase` MUST expose `close(): void`.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _SeedDbHasClose = _AssertTrue<_Equals<_SeedDb['close'], () => void>>;

// Extract `TxProxy<TSchema>` from the `transaction(cb)` callback parameter:
// the same surface a user sees as `tx` inside `db.transaction(async (tx) => …)`.
type _SeedTxProxy = Parameters<_SeedDb['transaction']>[0] extends (
  tx: infer TxP,
) => Promise<unknown>
  ? TxP
  : never;

// `tx.users.find()` MUST resolve to `Promise<Doc[]>` — same `TSchema[K]['$type']`
// guarantee as the top-level proxy. Pins the transaction proxy
// against any future regression that drops the per-collection `$type` lookup
// in `TxProxy<TSchema>` back to `unknown` (mirroring the existing top-level
// `_SeedFindReturnsDocArray` guard above).
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _SeedTxUsersFindReturnsDocArray = _AssertTrue<
  _Equals<
    Awaited<ReturnType<_SeedTxProxy['users']['find']>>,
    { id: string; email: string; role: 'admin' | 'user' }[]
  >
>;

// Every database-level member of `SchemaDatabase` MUST be listed in
// `RESERVED_COLLECTION_NAMES`, so a collection can never shadow one.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _ReservedNamesCoverMembers = _AssertTrue<
  _Equals<(typeof RESERVED_COLLECTION_NAMES)[number], SchemaDatabaseMember>
>;

// `include` MUST add each included relation's document, typed from the
// target collection (`| null` for an optional or nullable reference), and
// leave the result untouched without `include`.
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- used only in type assertions
const _refSchema = {
  users: _s.collection({ id: _s.id(), name: _s.string() }),
  posts: _s.collection({
    id: _s.id(),
    authorId: _s.ref('users'),
    editorId: _s.ref('users', { onDelete: 'setNull' }).nullable(),
  }),
};
type _RefDb = SchemaDatabase<typeof _refSchema>;
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- used only in type assertions
declare const _refDb: _RefDb;
interface _RefUser {
  id: string;
  name: string;
}
interface _RefPost {
  id: string;
  authorId: string;
  editorId: string | null;
}
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _IncludeTypesRelations = _AssertTrue<
  _Equals<
    Awaited<ReturnType<typeof _refDb.posts.find<readonly ['author', 'editor']>>>,
    {
      id: string;
      authorId: string;
      editorId: string | null;
      author: _RefUser;
      editor: _RefUser | null;
    }[]
  >
>;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _NoIncludeIsTheDocument = _AssertTrue<
  _Equals<Awaited<ReturnType<_RefDb['posts']['find']>>, _RefPost[]>
>;
