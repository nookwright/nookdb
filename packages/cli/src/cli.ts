import { Command } from 'commander';
import { createRequire } from 'node:module';
import { registerBackupCommand } from './commands/backup.js';
import { registerRestoreCommand } from './commands/restore.js';
import { registerMigrateCommand } from './commands/migrate.js';
import { registerInspectCommand } from './commands/inspect.js';
import { registerMcpCommand } from './commands/mcp.js';
import { registerExportCommand } from './commands/export.js';
import { registerImportCommand } from './commands/import.js';
import { registerStudioCommand } from './commands/studio.js';

const require = createRequire(import.meta.url);
const pkg = require('../package.json') as { version: string };

/** The path `open` reads as "a new in-memory database" rather than a file. */
const MEMORY_PATH = ':memory:';

export interface ProgramCtx {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  /** Where `NOOKDB_KEY` / `NOOKDB_BACKUP_KEY` are read. Default `process.env`. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Builds the root commander Program with every subcommand registered:
 * backup, restore, migrate, inspect, mcp, export, import and studio.
 */
export function buildProgram(ctx: ProgramCtx): Command {
  const program = new Command();
  program
    .name('nookdb')
    .description(
      'CLI for nookdb: backup, restore, migrate, inspect, export, import, mcp (serve to an ' +
        'MCP client) and studio (browse in nookdb Studio).',
    )
    .version(pkg.version)
    .option('--debug', 'print stack traces on error', false)
    .showHelpAfterError(false)
    .allowExcessArguments(false)
    .exitOverride()
    // Every command works on a database file that outlives it. `:memory:`
    // would open a new, empty database that is gone when the command
    // exits, so refuse it before any command runs.
    .hook('preAction', (_program, command) => {
      command.registeredArguments.forEach((arg, i) => {
        if (arg.name() === 'db' && command.args[i] === MEMORY_PATH) {
          throw new Error(
            `[invalid_arg] ${MEMORY_PATH} is an in-memory database that would be empty and gone ` +
              `as soon as the command exits; pass the path of a database file instead`,
          );
        }
      });
    });

  registerBackupCommand(program, ctx);
  registerRestoreCommand(program, ctx);
  registerMigrateCommand(program, ctx);
  registerInspectCommand(program, ctx);
  registerMcpCommand(program, ctx);
  registerExportCommand(program, ctx);
  registerImportCommand(program, ctx);
  registerStudioCommand(program, ctx);

  return program;
}
