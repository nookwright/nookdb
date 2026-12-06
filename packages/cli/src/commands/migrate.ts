import type { Database, Migration, SchemaShape } from 'nookdb';
import type { Command } from 'commander';
import { addKeyOption, databaseKey, usingKey } from '../keys.js';
import { printLine } from '../render.js';
import { openRaw, openWithSchema } from '../transfer.js';
import { importUserModule, isRecord } from '../user-module.js';

export interface MigrateCmdCtx {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env?: NodeJS.ProcessEnv;
}

/** What a `--migrations <module>` file provides. */
interface MigrationsModule {
  schema: SchemaShape | undefined;
  migrations: readonly Migration<SchemaShape>[];
}

function parseVersions(raw: string): number[] {
  const tokens = raw
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  const out: number[] = [];
  for (const t of tokens) {
    if (!/^\d+$/.test(t)) {
      throw new Error(`[invalid_arg] not a version number: ${JSON.stringify(t)}`);
    }
    out.push(Number(t));
  }
  return out;
}

/**
 * Imports a migrations module: an ES module (or CommonJS file) exporting
 * `migrations` (an array of `{ version, name?, up }`) and, for `run`, the
 * `schema` the database is opened with. Both may also sit on the default
 * export. Relative paths resolve against the current directory.
 */
async function loadMigrationsModule(file: string): Promise<MigrationsModule> {
  const source = await importUserModule(file, 'migrations module', 'migrations');
  if (!Array.isArray(source.migrations)) {
    throw new Error(`[invalid_arg] ${file} must export \`migrations\` (an array)`);
  }
  return {
    schema: isRecord(source.schema) ? (source.schema as SchemaShape) : undefined,
    migrations: source.migrations as Migration<SchemaShape>[],
  };
}

export function registerMigrateCommand(program: Command, ctx: MigrateCmdCtx): void {
  const out = { stdout: ctx.stdout, stderr: ctx.stderr };
  const cmd = program
    .command('migrate')
    .description('Run migrations and inspect the migration ledger');

  const openBytes = async (db: string, keyFile: string | undefined): Promise<Database> =>
    usingKey(await databaseKey(keyFile, ctx.env), (key) => openRaw(db, key));

  const statusCmd = cmd
    .command('status <db>')
    .description('Show the applied migration versions (and pending ones, given a module)')
    .option('--migrations <module>', 'migrations module; also lists its pending versions');
  addKeyOption(statusCmd).action(
    async (db: string, opts: { migrations?: string; keyFile?: string }) => {
      const mod =
        opts.migrations === undefined ? undefined : await loadMigrationsModule(opts.migrations);
      const handle = await openBytes(db, opts.keyFile);
      try {
        const status = await handle.migrateStatus();
        printLine(out, `current_version: ${status.currentVersion}`);
        const applied = await handle.migrateListApplied();
        printLine(out, `applied:         [${applied.join(', ')}]`);
        if (mod !== undefined) {
          const versions = mod.migrations.map((m) => m.version).sort((a, b) => a - b);
          const pending = await handle.migrateListPending(versions);
          printLine(out, `pending:         [${pending.join(', ')}]`);
        }
      } finally {
        handle.close();
      }
    },
  );

  const runCmd = cmd
    .command('run <db>')
    .alias('up')
    .description(
      'Run the pending migrations of a module (--migrations), or record versions as applied without running code (--versions)',
    )
    .option('--migrations <module>', 'migrations module exporting `schema` and `migrations`')
    .option('--versions <list>', 'comma-separated versions to record as applied (e.g. 1,2,3)');
  addKeyOption(runCmd);
  runCmd.action(
    async (db: string, opts: { migrations?: string; versions?: string; keyFile?: string }) => {
      if ((opts.migrations === undefined) === (opts.versions === undefined)) {
        runCmd.error('error: pass exactly one of --migrations <module> or --versions <list>', {
          code: 'commander.usage',
          exitCode: 2,
        });
      }
      if (opts.versions !== undefined) {
        const versions = parseVersions(opts.versions);
        const handle = await openBytes(db, opts.keyFile);
        try {
          await handle.migrateRun(versions);
          printLine(out, `Migration ledger updated: ${versions.length} version(s) recorded.`);
        } finally {
          handle.close();
        }
        return;
      }
      const file = opts.migrations ?? '';
      const mod = await loadMigrationsModule(file);
      if (mod.schema === undefined) {
        throw new Error(`[invalid_arg] ${file} must export \`schema\` to run migrations`);
      }
      const schema = mod.schema;
      const key = await databaseKey(opts.keyFile, ctx.env);
      let handle;
      let applied: number[];
      try {
        const before = await openRaw(db, key);
        try {
          applied = await before.migrateListApplied();
        } finally {
          before.close();
        }
        handle = await openWithSchema(db, schema, key, mod.migrations);
      } finally {
        key?.fill(0);
      }
      try {
        const ran = (await handle.migrateListApplied()).filter((v) => !applied.includes(v));
        printLine(
          out,
          ran.length === 0
            ? 'No pending migrations.'
            : `Ran ${ran.length} migration(s): ${ran.join(', ')}`,
        );
      } finally {
        handle.close();
      }
    },
  );
}
