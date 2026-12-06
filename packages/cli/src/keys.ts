/**
 * Encryption keys on the command line: `--key-file <path>` or the
 * `NOOKDB_KEY` environment variable (and `--backup-key-file` /
 * `NOOKDB_BACKUP_KEY` for the key of an encrypted backup).
 *
 * A key is never accepted as an option value: command lines end up in shell
 * history and are visible to other users through the process list.
 */
import { loadEncryptionKey, KEY_ENV } from '@nookdb/mcp';
import { NookEncryptionError, NookInvalidArgError } from 'nookdb';
import type { Command } from 'commander';

export { KEY_ENV };

/** Environment variable holding the key of an encrypted backup. */
export const BACKUP_KEY_ENV = 'NOOKDB_BACKUP_KEY';

/** How to pass the database key, appended to "is encrypted" errors. */
export const KEY_HINT = `Pass --key-file <path> or set ${KEY_ENV}.`;
/** How to pass the backup key. */
export const BACKUP_KEY_HINT = `Pass --backup-key-file <path> or set ${BACKUP_KEY_ENV}.`;

/** Adds `--key-file <path>` to `cmd`. */
export function addKeyOption(cmd: Command): Command {
  return cmd.option(
    '--key-file <path>',
    `file holding the key of an encrypted database: 32 raw bytes, 64 hex characters or base64 (or set ${KEY_ENV})`,
  );
}

/** The database key: `--key-file`, else `$NOOKDB_KEY`, else none. */
export function databaseKey(
  keyFile: string | undefined,
  env: NodeJS.ProcessEnv | undefined,
): Promise<Buffer | undefined> {
  return loadKey(keyFile, env, KEY_ENV);
}

/** The backup key: `--backup-key-file`, else `$NOOKDB_BACKUP_KEY`, else none. */
export function backupKey(
  keyFile: string | undefined,
  env: NodeJS.ProcessEnv | undefined,
): Promise<Buffer | undefined> {
  return loadKey(keyFile, env, BACKUP_KEY_ENV);
}

/** {@link loadEncryptionKey}, with the CLI's `[invalid_arg]` error format. */
async function loadKey(
  keyFile: string | undefined,
  env: NodeJS.ProcessEnv | undefined,
  envName: string,
): Promise<Buffer | undefined> {
  try {
    return await loadEncryptionKey(keyFile, env ?? process.env, envName);
  } catch (err) {
    if (err instanceof NookInvalidArgError) {
      throw new Error(`[invalid_arg] ${err.message}`, { cause: err });
    }
    throw err;
  }
}

/** `{ encryption: { key } }` for `open`, or nothing without a key. */
export function encryptionOption(key: Buffer | undefined): { encryption?: { key: Buffer } } {
  return key === undefined ? {} : { encryption: { key } };
}

/**
 * Turns a {@link NookEncryptionError} into a CLI error with its `[encryption]`
 * kind, adding `hint` when a key is missing. Other errors pass through.
 */
export function keyError(err: unknown, hint: string = KEY_HINT): unknown {
  if (!(err instanceof NookEncryptionError)) return err;
  const missing = /is encrypted|wrong key for this backup/.test(err.message);
  return new Error(`[encryption] ${err.message}${missing ? `. ${hint}` : ''}`, { cause: err });
}

/** Runs `fn` with a key, then zeroes the key. */
export async function usingKey<T>(
  key: Buffer | undefined,
  fn: (key: Buffer | undefined) => Promise<T>,
): Promise<T> {
  try {
    return await fn(key);
  } finally {
    key?.fill(0);
  }
}
