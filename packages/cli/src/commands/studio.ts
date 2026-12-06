import { openBrowser, startStudioServer } from '@nookdb/studio';
import type { Command } from 'commander';
import { loadSchemaModule } from '../user-module.js';
import { addKeyOption, databaseKey, encryptionOption, keyError, usingKey } from '../keys.js';

export interface StudioCmdCtx {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env?: NodeJS.ProcessEnv;
}

interface StudioOpts {
  schema?: string;
  write: boolean;
  changeLog: boolean;
  port?: string;
  open: boolean;
  keyFile?: string;
}

/** Resolves on Ctrl+C (SIGINT) or SIGTERM. */
function untilStopped(): Promise<void> {
  return new Promise((resolve) => {
    const stop = (): void => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      resolve();
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
}

/**
 * `nookdb studio <db> --schema <module>` — opens a closed database file and
 * serves nookdb Studio on 127.0.0.1 with a per-session token in the URL,
 * read-only unless --write. Runs until Ctrl+C.
 */
export function registerStudioCommand(program: Command, ctx: StudioCmdCtx): void {
  const cmd = program
    .command('studio <db>')
    .description('Browse, query and explain a database in nookdb Studio (read-only unless --write)')
    .option('--schema <module>', 'module exporting `schema` (the object passed to open); required')
    .option('--write', 'allow inserting, editing and deleting documents', false)
    .option(
      '--change-log',
      'open with the change log on (shows history; use it if the app records one)',
      false,
    )
    .option('--port <n>', 'port on 127.0.0.1 (default: a free port)')
    .option('--no-open', 'do not open the browser; just print the URL');
  addKeyOption(cmd).action(async (db: string, opts: StudioOpts) => {
    if (opts.schema === undefined) {
      throw new Error(
        '[invalid_arg] --schema <module> is required: Studio reads the database through the app schema',
      );
    }
    let port: number | undefined;
    if (opts.port !== undefined) {
      if (!/^\d+$/.test(opts.port) || Number(opts.port) > 65_535) {
        throw new Error(
          `[invalid_arg] --port must be an integer from 0 to 65535, got ${JSON.stringify(opts.port)}`,
        );
      }
      port = Number(opts.port);
    }
    const schema = await loadSchemaModule(opts.schema);
    const server = await usingKey(await databaseKey(opts.keyFile, ctx.env), async (key) => {
      try {
        return await startStudioServer({
          path: db,
          schema,
          write: opts.write,
          changeLog: opts.changeLog,
          ...encryptionOption(key),
          ...(port === undefined ? {} : { port }),
        });
      } catch (err) {
        throw keyError(err);
      }
    });
    const access = server.writable ? 'read-write' : 'read-only';
    ctx.stdout.write(
      `nookdb studio · ${db} · ${access}\n\n  ${server.url}\n\n` +
        'Only this machine can connect, and only with this URL (it changes on every start).\n' +
        'The database stays open, and locked, until you stop Studio: press Ctrl+C.\n',
    );
    if (opts.open && !(await openBrowser(server.url))) {
      ctx.stderr.write('Could not open a browser; open the URL above.\n');
    }
    await untilStopped();
    await server.close();
    ctx.stdout.write('Studio stopped; the database is closed.\n');
  });
}
