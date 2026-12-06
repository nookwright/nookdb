/**
 * `nookdb/adapter`: builds the typed database handle over a native
 * implementation other than the Node binding.
 *
 * A runtime that reaches the nookdb core some other way (the Tauri plugin,
 * through `@nookdb/tauri`) implements {@link NativeSchemaDatabase} over its
 * transport and passes it to {@link makeSchemaDatabase}: collections, live
 * queries, transactions, migrations, the change log and undo then behave
 * exactly as with `open()`. Browser-safe: no Node built-ins, no binding.
 *
 * Application code does not need this entry; use `nookdb`, `nookdb/schema`
 * or a runtime package.
 */

export { makeSchemaDatabase, runMigrations, validateMigrations } from './database.js';
export type { NativeSchemaDatabase } from './collection.js';
