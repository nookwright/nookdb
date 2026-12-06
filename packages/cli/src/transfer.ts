/**
 * Shared pieces of `nookdb export` and `nookdb import`: file formats, the
 * schema view both commands read, CSV cell encoding and decoding, and
 * opening a database with a clear error when it is locked.
 */
import { extname } from 'node:path';
import {
  open,
  NookStorageError,
  type Database,
  type Migration,
  type SchemaDatabase,
  type SchemaShape,
} from 'nookdb';
import { encryptionOption, keyError } from './keys.js';

export const FORMATS = ['json', 'jsonl', 'csv'] as const;
export type DataFormat = (typeof FORMATS)[number];

const EXTENSIONS: Record<string, DataFormat> = {
  '.json': 'json',
  '.jsonl': 'jsonl',
  '.ndjson': 'jsonl',
  '.csv': 'csv',
};

/** The format a file extension stands for, or `undefined`. */
export function formatFromPath(path: string): DataFormat | undefined {
  return EXTENSIONS[extname(path).toLowerCase()];
}

// ── Schema view ──────────────────────────────────────────────────────────────

/** The parts of a field builder's state the commands read. */
interface FieldStateView {
  readonly type: string;
  readonly optional?: true;
  readonly nullable?: true;
  readonly variants?: readonly string[];
  readonly defaultVal?: unknown;
}

interface CollectionView {
  readonly _fields: Record<string, { readonly _state: FieldStateView }>;
  readonly _indexes?: readonly (
    | { field: string; unique: boolean }
    | { fields: string[]; unique: boolean }
  )[];
  /** Set by `.timestamps()`: the fields the database fills in. */
  readonly _timestamps?: { createdAt: string | null; updatedAt: string | null };
}

export interface FieldInfo {
  name: string;
  type: string;
  optional: boolean;
  nullable: boolean;
  /** Filled in when absent: a `.default()` or a `.timestamps()` field. */
  hasDefault: boolean;
  variants: readonly string[] | undefined;
}

export interface CollectionInfo {
  name: string;
  idField: string;
  /** Fields in declaration order. */
  fields: FieldInfo[];
  /** The field lists of the unique indexes. */
  uniqueIndexes: string[][];
}

/** Reads one collection of a schema module, or fails naming the module. */
export function collectionInfo(
  schema: SchemaShape,
  name: string,
  moduleFile: string,
): CollectionInfo {
  const builder = Object.prototype.hasOwnProperty.call(schema, name)
    ? (schema[name] as unknown as CollectionView | undefined)
    : undefined;
  if (builder?._fields === undefined) {
    throw new Error(`[invalid_arg] the schema in ${moduleFile} has no collection "${name}"`);
  }
  const stamped = [builder._timestamps?.createdAt, builder._timestamps?.updatedAt];
  const fields: FieldInfo[] = Object.entries(builder._fields).map(([fieldName, b]) => ({
    name: fieldName,
    type: b._state.type,
    optional: b._state.optional === true,
    nullable: b._state.nullable === true,
    hasDefault: b._state.defaultVal !== undefined || stamped.includes(fieldName),
    variants: b._state.variants,
  }));
  const id = fields.find((f) => f.type === 'id');
  if (id === undefined) {
    throw new Error(`[invalid_arg] collection "${name}" in ${moduleFile} has no s.id() field`);
  }
  const uniqueIndexes = (builder._indexes ?? [])
    .filter((ix) => ix.unique)
    .map((ix) => ('field' in ix ? [ix.field] : [...ix.fields]));
  return { name, idField: id.name, fields, uniqueIndexes };
}

// ── CSV cells ────────────────────────────────────────────────────────────────

/**
 * A string a spreadsheet would run as a formula (or one that only looks
 * like an escaped one): it starts with `=`, `+`, `-`, `@`, a tab or a
 * carriage return, after any number of apostrophes.
 */
const FORMULA_RE = /^'*[=+\-@\t\r]/;

/**
 * Prefixes a string a spreadsheet would run as a formula with an
 * apostrophe (`=HYPERLINK(...)` becomes `'=HYPERLINK(...)`), so opening an
 * exported CSV file in Excel, LibreOffice or Google Sheets shows the text
 * instead of evaluating it. Strings that already start with apostrophes
 * before such a character get one more, so {@link unescapeFormula} gives
 * back every string exactly.
 */
export function escapeFormula(text: string): string {
  return FORMULA_RE.test(text) ? `'${text}` : text;
}

/** Undoes {@link escapeFormula}: drops the apostrophe it added. */
export function unescapeFormula(text: string): string {
  return text.startsWith("'") && FORMULA_RE.test(text) ? text.slice(1) : text;
}

/**
 * The CSV cell for a document value: `null` (an empty unquoted cell) for
 * null or missing, the text itself for a string (escaped with
 * {@link escapeFormula} unless `escapeFormulas` is `false`), plain text for
 * numbers and booleans, and JSON for arrays and objects.
 */
export function cellFor(value: unknown, escapeFormulas = true): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return escapeFormulas ? escapeFormula(value) : value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

/** `{ value }` to set the field, `{ omit }` to leave it out, or `{ error }`. */
export type CellResult = { value: unknown } | { omit: true } | { error: string };

const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * Converts one CSV cell to the value of `field`.
 *
 * An empty unquoted cell has no value: the field gets `null` if it is
 * nullable and is left out otherwise (so a default or a generated id
 * applies, and a required field is reported missing). A quoted empty cell
 * (`""`) is the empty string. Strings, ids and dates are taken verbatim,
 * except that the apostrophe export adds before a formula character is
 * dropped (see {@link unescapeFormula}; not when `unescapeFormulas` is
 * `false`); numbers and booleans may be surrounded by spaces.
 */
export function valueForCell(
  field: FieldInfo,
  cell: { value: string; quoted: boolean },
  unescapeFormulas = true,
): CellResult {
  const raw = cell.value;
  const text = unescapeFormulas ? unescapeFormula(raw) : raw;
  if (raw === '' && !cell.quoted) {
    return field.nullable ? { value: null } : { omit: true };
  }
  const what = `field "${field.name}"`;
  switch (field.type) {
    case 'number': {
      const t = raw.trim();
      const n = Number(t);
      if (!NUMBER_RE.test(t) || !Number.isFinite(n)) {
        return { error: `${what}: expected a number, got ${JSON.stringify(raw)}` };
      }
      return { value: n };
    }
    case 'boolean': {
      const t = raw.trim().toLowerCase();
      if (t === 'true') return { value: true };
      if (t === 'false') return { value: false };
      return { error: `${what}: expected true or false, got ${JSON.stringify(raw)}` };
    }
    case 'enum': {
      const variants = field.variants ?? [];
      if (!variants.includes(text)) {
        const list = variants.map((v) => JSON.stringify(v)).join(', ');
        return { error: `${what}: expected one of ${list}, got ${JSON.stringify(raw)}` };
      }
      return { value: text };
    }
    case 'attachment': {
      // Metadata as exported: a JSON object. Its content must already be
      // stored in the target database.
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = undefined;
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return { error: `${what}: expected attachment metadata as a JSON object` };
      }
      return { value: parsed };
    }
    case 'array': {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = undefined;
      }
      if (!Array.isArray(parsed)) {
        return {
          error: `${what}: expected a JSON array such as ["a","b"], got ${JSON.stringify(raw)}`,
        };
      }
      return { value: parsed };
    }
    default:
      return { value: text };
  }
}

// ── Opening ──────────────────────────────────────────────────────────────────

function lockError(path: string, err: unknown): unknown {
  if (err instanceof NookStorageError && /lock|already open/i.test(err.message)) {
    return new Error(
      `[storage] cannot open ${path}: it is locked by another process (close the app using it and try again)`,
      { cause: err },
    );
  }
  return err;
}

/**
 * `open(path)` (bytes-level), with `key` for an encrypted database, and
 * clear errors for a locked file or a missing or wrong key.
 */
export async function openRaw(path: string, key?: Buffer): Promise<Database> {
  try {
    return await open(path, encryptionOption(key));
  } catch (err) {
    throw keyError(lockError(path, err));
  }
}

/**
 * `open(path, { schema, migrations })`, with `key` for an encrypted
 * database, and clear errors for a locked file or a missing or wrong key.
 */
export async function openWithSchema(
  path: string,
  schema: SchemaShape,
  key?: Buffer,
  migrations?: readonly Migration<SchemaShape>[],
): Promise<SchemaDatabase<SchemaShape>> {
  try {
    return await open(path, {
      schema,
      ...encryptionOption(key),
      ...(migrations === undefined ? {} : { migrations }),
    });
  } catch (err) {
    throw keyError(lockError(path, err));
  }
}
