import { NookError, NookPlatformError } from './error-base.js';

export { NookError, NookPlatformError };

export class NookStorageError extends NookError {
  override readonly name = 'NookStorageError';
}

export class NookCorruptionError extends NookError {
  override readonly name = 'NookCorruptionError';
}

export class NookConflictError extends NookError {
  override readonly name = 'NookConflictError';
}

export class NookTransactionError extends NookError {
  override readonly name = 'NookTransactionError';
}

export class NookInvalidArgError extends NookError {
  override readonly name = 'NookInvalidArgError';
}

export class NookClosedError extends NookError {
  override readonly name = 'NookClosedError';
}

export class NookSchemaError extends NookError {
  override readonly name = 'NookSchemaError';
}

export class NookMigrationError extends NookError {
  override readonly name = 'NookMigrationError';
}

/**
 * A write would leave a reference (`s.ref`) pointing at no document, or a
 * delete is refused because documents still reference the deleted one
 * (`onDelete: 'restrict'`).
 */
export class NookReferenceError extends NookError {
  override readonly name = 'NookReferenceError';
}

/**
 * An encryption key problem: a wrong key for an encrypted database or
 * backup, a missing key, a key given for a database that is not encrypted,
 * or a refused conversion. The message never contains key material.
 */
export class NookEncryptionError extends NookError {
  override readonly name = 'NookEncryptionError';
}

const PREFIX_RE = /^\[([a-z_]+)\] (.*)$/s;

/** The `document {index}: ` marker the core puts on a failed batch insert. */
const DOCUMENT_INDEX_RE = /\bdocument (\d+): /;

/**
 * Sets {@link NookError.index} on an error from `insertMany`, read from the
 * `document {index}: ` marker in its message. Returns `err` unchanged when
 * the message has no marker.
 *
 * @internal Shared with the transaction proxy and the Electron renderer.
 */
export function withDocumentIndex<E extends NookError>(err: E): E {
  const m = DOCUMENT_INDEX_RE.exec(err.message);
  if (m?.[1] !== undefined) err.index = Number(m[1]);
  return err;
}

/**
 * Parses the JSON array of documents a native read returns. Stored
 * documents are passed through without being re-encoded, so text that is
 * not valid JSON means a stored document is damaged:
 * {@link NookCorruptionError}.
 *
 * @internal Shared with the transaction proxy.
 */
export function parseDocuments<T>(json: string): T[] {
  return parseStored(json) as T[];
}

/** {@link parseDocuments} for a single document (`null` passes through). */
export function parseDocument<T>(json: string | null): T | null {
  return json === null ? null : (parseStored(json) as T);
}

function parseStored(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch (err) {
    throw new NookCorruptionError(
      `stored document is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

const KIND_TO_CLASS: Readonly<Record<string, new (msg: string) => NookError>> = Object.freeze({
  storage: NookStorageError,
  corruption: NookCorruptionError,
  conflict: NookConflictError,
  transaction: NookTransactionError,
  invalid_arg: NookInvalidArgError,
  closed: NookClosedError,
  schema: NookSchemaError,
  migration: NookMigrationError,
  reference: NookReferenceError,
  encryption: NookEncryptionError,
});

/**
 * Converts an error thrown by the native NAPI binding into one of the
 * typed `NookError` subclasses based on the `[kind]` prefix the Rust
 * side emits. Falls back to a generic `NookError` for unknown prefixes
 * or non-Error inputs. An error that already is a `NookError` (thrown by a
 * non-NAPI native implementation, such as the Tauri client) is returned
 * unchanged.
 */
export function mapNativeError(err: unknown): NookError {
  if (err instanceof NookError) return err;
  if (!(err instanceof Error)) {
    return new NookError(String(err));
  }
  const match = PREFIX_RE.exec(err.message);
  if (match === null) {
    return new NookError(err.message);
  }
  const [, kind, body] = match;
  if (kind === undefined || body === undefined) {
    return new NookError(err.message);
  }
  const Cls = KIND_TO_CLASS[kind];
  if (Cls === undefined) {
    return new NookError(err.message);
  }
  return new Cls(body);
}
