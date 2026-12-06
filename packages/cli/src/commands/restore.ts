import { existsSync } from 'node:fs';
import type { Command } from 'commander';
import {
  addKeyOption,
  BACKUP_KEY_ENV,
  BACKUP_KEY_HINT,
  backupKey,
  databaseKey,
  keyError,
  usingKey,
} from '../keys.js';
import { printLine } from '../render.js';
import { openRaw } from '../transfer.js';

export interface RestoreCmdCtx {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env?: NodeJS.ProcessEnv;
}

interface RestoreOpts {
  allowOverwrite?: boolean;
  skipSchemaCheck?: boolean;
  create?: boolean;
  keyFile?: string;
  backupKeyFile?: string;
}

export function registerRestoreCommand(program: Command, ctx: RestoreCmdCtx): void {
  const cmd = program
    .command('restore <backup> <db>')
    .description(
      'Restore <db> from a .nbkp file. With --create and a key, <db> is created encrypted: ' +
        'the way to encrypt (or, with an unencrypted target, decrypt) a database',
    )
    .option('--allow-overwrite', 'allow restoring into a non-empty DB', false)
    .option('--skip-schema-check', 'skip backup↔DB schema_hash validation', false)
    .option('--create', 'create <db> if it does not exist', false)
    .option(
      '--backup-key-file <path>',
      `file holding the key of an encrypted backup, when it is not <db>'s key (or set ${BACKUP_KEY_ENV})`,
    );
  addKeyOption(cmd).action(async (backup: string, db: string, options: RestoreOpts) => {
    if (!existsSync(db) && !options.create) {
      throw new Error(
        `[storage] DB file not found: ${db}. Pass --create to make it, or fix the path.`,
      );
    }
    await usingKey(await databaseKey(options.keyFile, ctx.env), async (key) =>
      usingKey(await backupKey(options.backupKeyFile, ctx.env), async (bkKey) => {
        const handle = await openRaw(db, key);
        try {
          const stats = await handle
            .restore(backup, {
              allowOverwrite: options.allowOverwrite ?? false,
              skipSchemaCheck: options.skipSchemaCheck ?? false,
              ...(bkKey === undefined ? {} : { encryptionKey: bkKey }),
            })
            .catch((err: unknown) => {
              throw keyError(err, BACKUP_KEY_HINT);
            });
          printLine(
            { stdout: ctx.stdout, stderr: ctx.stderr },
            `Restore complete: ${stats.entryCount} entries (${stats.bytesRead} bytes read) → ${db}`,
          );
        } finally {
          handle.close();
        }
      }),
    );
  });
}
