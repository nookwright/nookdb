import { loadSchemaModule, runStdioServer } from '@nookdb/mcp';
import { addKeyOption, databaseKey, keyError, usingKey } from '../keys.js';
import type { Command } from 'commander';

export interface McpCmdCtx {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env?: NodeJS.ProcessEnv;
}

interface McpOpts {
  schema?: string;
  write: boolean;
  maxResults?: string;
  keyFile?: string;
}

/**
 * `nookdb mcp <db>` — serves the database to an MCP client over stdio
 * (the `nookdb-mcp` server of `@nookdb/mcp`). stdout carries the protocol,
 * so the command prints nothing there; it returns once the client
 * disconnects.
 */
export function registerMcpCommand(program: Command, ctx: McpCmdCtx): void {
  const cmd = program
    .command('mcp <db>')
    .description('Serve the database to an MCP client over stdio (read-only unless --write)')
    .option('--schema <module>', 'module exporting `schema`; enables typed queries and explain')
    .option('--write', 'also expose insert, update and delete (needs --schema)', false)
    .option('--max-results <n>', 'most documents one find call returns (default 100)');
  addKeyOption(cmd).action(async (db: string, opts: McpOpts) => {
    let maxResults: number | undefined;
    if (opts.maxResults !== undefined) {
      if (!/^\d+$/.test(opts.maxResults)) {
        throw new Error(
          `[invalid_arg] --max-results must be a positive integer, got ${JSON.stringify(opts.maxResults)}`,
        );
      }
      maxResults = Number(opts.maxResults);
    }
    const schema = opts.schema === undefined ? undefined : await loadSchemaModule(opts.schema);
    await usingKey(await databaseKey(opts.keyFile, ctx.env), (key) =>
      runStdioServer({
        path: db,
        write: opts.write,
        ...(schema === undefined ? {} : { schema }),
        ...(maxResults === undefined ? {} : { maxResults }),
        ...(key === undefined ? {} : { encryptionKey: key }),
      }).catch((err: unknown) => {
        throw keyError(err);
      }),
    );
  });
}
