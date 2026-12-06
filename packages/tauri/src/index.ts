/**
 * `@nookdb/tauri`: nookdb in a Tauri 2 webview.
 *
 * `tauri-plugin-nookdb` runs the nookdb core in the app process; this
 * package turns its commands into the same typed handle `open()` returns in
 * Node: `db.todos.find()`, `db.todos.live()`, `db.transaction()`,
 * migrations, the change log and undo. Live queries are `LiveQuery`
 * objects, so `@nookdb/react`, `@nookdb/vue`, `@nookdb/svelte` and
 * `@nookdb/solid` work unchanged.
 */

import {
  assertCollectionNamesAllowed,
  NookError,
  NookInvalidArgError,
  RESERVED_COLLECTION_NAMES,
  toDescriptor,
  type Migration,
  type SchemaDatabase,
  type SchemaShape,
} from 'nookdb/schema';
import { makeSchemaDatabase, runMigrations, validateMigrations } from 'nookdb/adapter';
import { toNookError } from './errors.js';
import { tauriHistoryBackend } from './history.js';
import { callPlugin, tauriNative, type OpenInfo } from './native.js';

export { NookForbiddenError } from './errors.js';

/**
 * The database handle in a Tauri webview: the same API as the handle
 * `open(path, { schema })` returns in Node, with these differences:
 *
 * - `close()` closes this connection (its transactions, live queries and
 *   commit watchers), not the database, which the app keeps open for its
 *   other windows until it exits.
 * - `backup(path)` / `restore(path)` need the `nookdb:backup-restore`
 *   permission; a relative path is resolved against the app data directory.
 */
export type TauriDatabase<TSchema extends SchemaShape> = SchemaDatabase<TSchema>;

/** Change log retention, for `connectNook({ changeLog })`. */
export interface ChangeLogOptions {
  /** Keep at most this many entries (the newest). */
  maxEntries?: number;
  /** Drop entries older than this many milliseconds. */
  maxAge?: number;
}

/** Undo settings, for `connectNook({ undo })`. */
export interface UndoOptions<C extends string = string> {
  /** The undoable collections. Defaults to all of them. */
  collections?: readonly C[];
  /** Steps kept on the undo stack. Defaults to 100. */
  limit?: number;
}

/** Options of {@link connectNook}. */
export interface ConnectNookOptions<TSchema extends SchemaShape> {
  /** The schema built with `s.*` (import `s` from `nookdb/schema`). */
  schema: TSchema;
  /**
   * Migrations, as for `open()`. The pending ones run when the first
   * connection after an upgrade connects, each in its own transaction.
   */
  migrations?: readonly Migration<TSchema>[];
  /**
   * Records every change in a persistent change log (`db.changeLog`,
   * `db.changes()`). Takes effect when the database opens, that is on the
   * app's first connection; later connections must pass the same value.
   */
  changeLog?: boolean | ChangeLogOptions;
  /**
   * Enables `db.undo()` / `db.redo()`. The history is kept in the app
   * process, shared by its windows, and starts empty when the app starts.
   * Later connections must pass the same value.
   */
  undo?: boolean | UndoOptions<keyof TSchema & string>;
}

function positiveInt(value: unknown, what: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    // eslint-disable-next-line @typescript-eslint/no-base-to-string -- any value, shown as given
    throw new NookInvalidArgError(`${what} must be a positive integer, got ${String(value)}`);
  }
  return value;
}

/** The plugin's open options (undefined fields are left out of the JSON). */
function openOptions(options: ConnectNookOptions<SchemaShape>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const { changeLog, undo, schema } = options;
  if (changeLog !== undefined && changeLog !== false) {
    if (changeLog !== true && (typeof changeLog !== 'object' || changeLog === null)) {
      throw new NookInvalidArgError('changeLog must be true, false or an object');
    }
    out['changeLog'] =
      changeLog === true
        ? {}
        : {
            maxEntries: positiveInt(changeLog.maxEntries, 'changeLog.maxEntries'),
            maxAge: positiveInt(changeLog.maxAge, 'changeLog.maxAge'),
          };
  }
  if (undo !== undefined && undo !== false) {
    if (undo !== true && (typeof undo !== 'object' || undo === null)) {
      throw new NookInvalidArgError('undo must be true, false or an object');
    }
    if (undo === true) {
      out['undo'] = {};
    } else {
      const collections = undo.collections === undefined ? undefined : [...undo.collections];
      for (const c of collections ?? []) {
        if (!Object.hasOwn(schema, c)) {
          throw new NookInvalidArgError(`undo.collections: unknown collection '${c}'`);
        }
      }
      out['undo'] = { collections, limit: positiveInt(undo.limit, 'undo.limit') };
    }
  }
  return out;
}

function assertInTauri(): void {
  const internals = (globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  if (internals === undefined) {
    throw new NookError(
      'connectNook() must run in a Tauri webview (window.__TAURI_INTERNALS__ is missing); in Node, use open() from nookdb',
    );
  }
}

/**
 * Connects the webview to the app's nookdb database and returns the typed
 * handle.
 *
 * The first connection opens the database (at the path configured on the
 * Rust side) with this schema; later connections, from other windows or a
 * reloaded page, share it and must use a schema with the same hash. Pending
 * `migrations` run before the promise resolves; new references are then
 * verified, as `open()` does.
 *
 * @throws {NookSchemaError} when the schema is invalid or differs from the
 *   open database's (or from the schema pinned on the Rust side).
 * @throws {NookMigrationError} when a migration fails (the connection is
 *   closed again).
 * @throws {NookForbiddenError} when the window's capability does not allow
 *   the nookdb commands.
 */
export async function connectNook<TSchema extends SchemaShape>(
  options: ConnectNookOptions<TSchema>,
): Promise<TauriDatabase<TSchema>> {
  const { schema } = options;
  assertCollectionNamesAllowed(schema, RESERVED_COLLECTION_NAMES);
  const migrations = options.migrations ?? [];
  validateMigrations(migrations);
  const wireOptions = openOptions(options);
  const descriptor = toDescriptor(schema as never);
  assertInTauri();

  const info = await callPlugin<OpenInfo>('open', { descriptor, options: wireOptions });
  const native = tauriNative(info.connection);
  try {
    await runMigrations(native, schema, migrations);
    // After the migrations, which may repair data. Also starts undo, so
    // migrations are never undoable.
    await native.verifyReferences();
  } catch (err) {
    native.close();
    throw err instanceof NookError ? err : toNookError(err);
  }

  const history = tauriHistoryBackend(native, info.undoState);
  if (wireOptions['undo'] !== undefined) {
    // Keep `canUndo` / `canRedo` current for as long as the connection is open.
    const stop = history.watch(
      () => undefined,
      () => undefined,
    );
    native.onClose(stop);
  }
  return makeSchemaDatabase(
    native,
    schema,
    migrations.map((m) => m.version),
    history,
  );
}
