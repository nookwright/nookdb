import { parseArgs } from 'node:util';
import { NookInvalidArgError } from 'nookdb';

/** Usage text of the `nookdb-mcp` binary. */
export const USAGE = `Usage: nookdb-mcp <db-path> [options]

Serves one nookdb database to an MCP client over stdio. Read-only unless
--write is given.

Options:
  --schema <module>    module exporting \`schema\` (the object passed to open);
                       enables typed queries, explain and schema details
  --write              also expose insert, update and delete (needs --schema)
  --max-results <n>    most documents one find call returns (default 100)
  --key-file <path>    file holding the key of an encrypted database (32 raw
                       bytes, 64 hex characters or base64); or set NOOKDB_KEY.
                       Keys are never taken as an argument value: those end
                       up in shell history and the process list
  -h, --help           show this help
`;

/** Parsed command line of the server binary. */
export type ServerArgs =
  | { kind: 'help' }
  | {
      kind: 'run';
      dbPath: string;
      schemaModule?: string;
      write: boolean;
      maxResults?: number;
      keyFile?: string;
    };

/**
 * Parses a positive integer option value.
 *
 * @throws {NookInvalidArgError} when `raw` is not an integer from 1 to `max`.
 */
export function parsePositiveInt(raw: string, name: string, max: number): number {
  if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > max) {
    throw new NookInvalidArgError(
      `${name} must be an integer from 1 to ${String(max)}, got ${JSON.stringify(raw)}`,
    );
  }
  return Number(raw);
}

/** Largest accepted `--max-results` / `maxResults`. */
export const MAX_RESULTS_LIMIT = 10_000;

/**
 * Parses the `nookdb-mcp` arguments (without the node and script paths).
 *
 * @throws {NookInvalidArgError} on unknown options, a missing or extra
 *   database path, the in-memory path `:memory:`, or a bad `--max-results`.
 */
export function parseServerArgs(argv: readonly string[]): ServerArgs {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: {
        schema: { type: 'string' },
        write: { type: 'boolean', default: false },
        'max-results': { type: 'string' },
        'key-file': { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (err) {
    throw new NookInvalidArgError(err instanceof Error ? err.message : String(err));
  }
  const { values, positionals } = parsed;
  if (values.help === true) return { kind: 'help' };
  const [dbPath, ...extra] = positionals;
  if (dbPath === undefined) {
    throw new NookInvalidArgError('missing the database path');
  }
  if (dbPath === ':memory:') {
    // The server runs in its own process: an in-memory database there would
    // be a new, empty one that no app can see or fill.
    throw new NookInvalidArgError(
      ':memory: is an in-memory database that would be new and empty in the server process; pass the path of a database file',
    );
  }
  if (extra.length > 0) {
    throw new NookInvalidArgError(
      `expected one database path, got ${String(positionals.length)}: ${positionals.join(' ')}`,
    );
  }
  const out: ServerArgs = { kind: 'run', dbPath, write: values.write === true };
  if (values.schema !== undefined) out.schemaModule = values.schema;
  if (values['key-file'] !== undefined) out.keyFile = values['key-file'];
  const maxRaw = values['max-results'];
  if (maxRaw !== undefined) {
    out.maxResults = parsePositiveInt(maxRaw, '--max-results', MAX_RESULTS_LIMIT);
  }
  return out;
}
