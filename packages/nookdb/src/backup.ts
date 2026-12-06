import { keyBuffer } from './encryption.js';
import { mapNativeError } from './errors.js';

export interface BackupStats {
  entryCount: number;
  bytesWritten: number;
}

export interface RestoreStats {
  entryCount: number;
  bytesRead: number;
}

export interface RestoreOptions {
  /**
   * When false (default), `restore` throws `NookConflictError` if the
   * target DB has any entries. Set `true` for destructive replace.
   */
  allowOverwrite?: boolean;
  /**
   * When false (default) AND both sides carry a schema hash, restore
   * validates them and throws `NookSchemaError` on mismatch. When either
   * side has no schema hash, the check is silently skipped.
   */
  skipSchemaCheck?: boolean;
  /**
   * The 32-byte key of an encrypted backup. Defaults to the database's own
   * key, so it is only needed when the backup was made with another key or
   * is restored into a database that is not encrypted. A wrong or missing
   * key throws `NookEncryptionError` before anything is written.
   */
  encryptionKey?: Uint8Array;
}

/** The restore options the native binding takes. @internal */
export interface NativeRestoreOptions {
  allowOverwrite?: boolean;
  skipSchemaCheck?: boolean;
  backupKey?: Buffer;
}

/**
 * Converts {@link RestoreOptions} for the native binding, copying the key.
 * The caller zeroes `key` once the native call settles.
 *
 * @internal
 */
export function nativeRestoreOptions(opts: RestoreOptions | undefined): {
  native: NativeRestoreOptions | undefined;
  key: Buffer | undefined;
} {
  if (opts === undefined) return { native: undefined, key: undefined };
  const { encryptionKey, ...rest } = opts;
  if (encryptionKey === undefined) return { native: rest, key: undefined };
  const key = keyBuffer(encryptionKey, 'encryptionKey');
  return { native: { ...rest, backupKey: key }, key };
}

/** Minimal shape the freestanding helpers need from a Database-like handle. */
export interface BackupCapable {
  backup(destPath: string): Promise<BackupStats>;
  restore(srcPath: string, opts?: RestoreOptions): Promise<RestoreStats>;
}

/**
 * Creates a portable `.nbkp` snapshot at `destPath`. The DB's schema
 * hash (if any) is recorded automatically. Atomic write (`.tmp` + fsync
 * + rename) — a partial backup never masquerades as a valid file.
 *
 * Equivalent to `db.backup(destPath)`; exists so external orchestrators
 * (point-in-time backup schedulers, corruption recovery tools, etc.)
 * have a stable, side-effectful API by reference rather than by method
 * call.
 */
export function backupToPath(db: BackupCapable, destPath: string): Promise<BackupStats> {
  return db.backup(destPath);
}

/**
 * Restores `srcPath` into `db` per `opts`. The DB's current schema hash
 * (if any) is forwarded automatically for the validation check.
 *
 * Equivalent to `db.restore(srcPath, opts)`; exists for the same
 * orchestrator pattern as `backupToPath`.
 */
export function restoreFromPath(
  db: BackupCapable,
  srcPath: string,
  opts?: RestoreOptions,
): Promise<RestoreStats> {
  return db.restore(srcPath, opts);
}

/**
 * Maps a native error thrown from the NAPI `backup` / `restore` calls
 * into the typed `NookError` hierarchy. Re-exported so the freestanding
 * helpers can keep error mapping in one place.
 *
 * @internal — exposed for the `Database` method wrappers; not part of
 * the published API.
 */
export const __mapBackupError = mapNativeError;
