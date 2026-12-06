import type { Command } from 'commander';
import { addKeyOption, databaseKey, keyError, usingKey } from '../keys.js';
import { printLine } from '../render.js';
import { openRaw } from '../transfer.js';

export interface BackupCmdCtx {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env?: NodeJS.ProcessEnv;
}

export function registerBackupCommand(program: Command, ctx: BackupCmdCtx): void {
  const cmd = program
    .command('backup <db> <out>')
    .description(
      'Create a portable .nbkp snapshot of <db> (a backup of an encrypted database stays encrypted)',
    );
  addKeyOption(cmd).action(async (db: string, out: string, opts: { keyFile?: string }) => {
    await usingKey(await databaseKey(opts.keyFile, ctx.env), async (key) => {
      const handle = await openRaw(db, key);
      try {
        const stats = await handle.backup(out).catch((err: unknown) => {
          throw keyError(err);
        });
        printLine(
          { stdout: ctx.stdout, stderr: ctx.stderr },
          `Backup written: ${stats.entryCount} entries, ${stats.bytesWritten} bytes → ${out}`,
        );
      } finally {
        handle.close();
      }
    });
  });
}
