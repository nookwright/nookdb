import {
  NookClosedError,
  NookConflictError,
  NookCorruptionError,
  NookEncryptionError,
  NookError,
  NookInvalidArgError,
  NookMigrationError,
  NookReferenceError,
  NookSchemaError,
  NookStorageError,
  NookTransactionError,
} from 'nookdb';

/** The tool result shape the MCP SDK expects from a tool callback. */
export interface ToolResult {
  [key: string]: unknown;
  content: { type: 'text'; text: string }[];
  isError?: boolean;
}

const KINDS: readonly [new (msg: string) => NookError, string][] = [
  [NookStorageError, 'storage'],
  [NookCorruptionError, 'corruption'],
  [NookConflictError, 'conflict'],
  [NookTransactionError, 'transaction'],
  [NookInvalidArgError, 'invalid_arg'],
  [NookClosedError, 'closed'],
  [NookSchemaError, 'schema'],
  [NookMigrationError, 'migration'],
  [NookReferenceError, 'reference'],
  [NookEncryptionError, 'encryption'],
];

/**
 * The nookdb error kind of `err` (`invalid_arg`, `schema`, `conflict`, …),
 * the same names the core uses in its `[kind] message` errors. `error` for a
 * generic `NookError`, `internal` for anything else.
 */
export function errorKind(err: unknown): string {
  for (const [Cls, kind] of KINDS) {
    if (err instanceof Cls) return kind;
  }
  return err instanceof NookError ? 'error' : 'internal';
}

/** Formats `err` as `[kind] message`. */
export function formatError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return `[${errorKind(err)}] ${message}`;
}

/** An MCP tool error result carrying the nookdb error kind and message. */
export function toolError(err: unknown): ToolResult {
  return { content: [{ type: 'text', text: formatError(err) }], isError: true };
}

/** A successful tool result whose text is `value` as JSON. */
export function toolJson(value: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

/**
 * `true` when an open failed because another process holds the database
 * file's lock (redb allows one open handle per file).
 */
export function isLockedError(err: unknown): boolean {
  return err instanceof Error && /already open|cannot acquire lock/i.test(err.message);
}
