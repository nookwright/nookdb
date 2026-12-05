import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { NookInvalidArgError, type SchemaShape } from 'nookdb';

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

/**
 * Imports a schema module: an ES module (or CommonJS file) that exports
 * `schema`, the object passed to `open(path, { schema })` in the app, as a
 * named export or on its default export. The same file a
 * `nookdb migrate run --migrations` module uses works here. Relative paths
 * resolve against the current directory.
 *
 * @throws {NookInvalidArgError} when the module cannot be loaded or has no
 *   `schema` object.
 */
export async function loadSchemaModule(file: string): Promise<SchemaShape> {
  const url = pathToFileURL(resolve(file)).href;
  let mod: unknown;
  try {
    mod = await import(url);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new NookInvalidArgError(`cannot load schema module ${file}: ${reason}`);
  }
  let source: Record<string, unknown> = isRecord(mod) ? mod : {};
  if (source.schema === undefined && isRecord(source.default)) {
    source = source.default;
  }
  if (!isRecord(source.schema)) {
    throw new NookInvalidArgError(`${file} must export \`schema\` (the object passed to open)`);
  }
  return source.schema as SchemaShape;
}
