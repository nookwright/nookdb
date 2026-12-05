import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { SchemaShape } from 'nookdb';

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

/**
 * Imports a user module (an ES module or CommonJS file) and returns its
 * exports. When `key` is not a named export but the default export is an
 * object, the default export is returned instead, so a module may carry
 * its exports on `export default { … }`. Relative paths resolve against
 * the current directory. `label` names the module in errors.
 */
export async function importUserModule(
  file: string,
  label: string,
  key: string,
): Promise<Record<string, unknown>> {
  const url = pathToFileURL(resolve(file)).href;
  let mod: unknown;
  try {
    mod = await import(url);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`[invalid_arg] cannot load ${label} ${file}: ${reason}`);
  }
  const source: Record<string, unknown> = isRecord(mod) ? mod : {};
  if (source[key] === undefined && isRecord(source.default)) {
    return source.default;
  }
  return source;
}

/**
 * Loads the `schema` exported by a `--schema <module>` file: the same
 * module shape `migrate run --migrations` reads (a named `schema` export
 * or one on the default export), so an app's migrations module works too.
 */
export async function loadSchemaModule(file: string): Promise<SchemaShape> {
  const source = await importUserModule(file, 'schema module', 'schema');
  if (!isRecord(source.schema)) {
    throw new Error(
      `[invalid_arg] ${file} must export \`schema\` (an object of s.collection(...))`,
    );
  }
  return source.schema as SchemaShape;
}
