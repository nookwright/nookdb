import { NookInvalidArgError } from 'nookdb';
import { parseServerArgs, USAGE } from './args.js';
import { formatError } from './errors.js';
import { KEY_ENV, loadEncryptionKey, withKeyHint } from './key.js';
import { loadSchemaModule } from './schema-module.js';
import { runStdioServer } from './stdio.js';

/**
 * Entry point of the `nookdb-mcp` binary. Returns the exit code: `0` after
 * the client disconnects, `1` on a runtime failure, `2` on a usage error.
 * Messages go to stderr, since stdout carries the protocol.
 */
export async function main(
  argv: readonly string[],
  stderr: NodeJS.WritableStream = process.stderr,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  let args;
  try {
    args = parseServerArgs(argv);
  } catch (err) {
    stderr.write(`nookdb-mcp: ${formatError(err)}\n\n${USAGE}`);
    return 2;
  }
  if (args.kind === 'help') {
    stderr.write(USAGE);
    return 0;
  }
  let key: Buffer | undefined;
  try {
    const schema =
      args.schemaModule === undefined ? undefined : await loadSchemaModule(args.schemaModule);
    if (args.write && schema === undefined) {
      throw new NookInvalidArgError('--write needs --schema <module>');
    }
    key = await loadEncryptionKey(args.keyFile, env);
    await runStdioServer({
      path: args.dbPath,
      write: args.write,
      ...(schema === undefined ? {} : { schema }),
      ...(args.maxResults === undefined ? {} : { maxResults: args.maxResults }),
      ...(key === undefined ? {} : { encryptionKey: key }),
    });
    return 0;
  } catch (err) {
    const hinted = withKeyHint(err, `Pass --key-file <path> or set ${KEY_ENV}.`);
    stderr.write(`nookdb-mcp: ${formatError(hinted)}\n`);
    return 1;
  } finally {
    key?.fill(0);
  }
}
