import {
  NookError,
  NookClosedError,
  NookConflictError,
  NookCorruptionError,
  NookEncryptionError,
  NookInvalidArgError,
  NookMigrationError,
  NookReferenceError,
  NookSchemaError,
  NookStorageError,
  NookTransactionError,
  NookUndoConflictError,
} from 'nookdb/schema';
import type { SerializedError } from './wire.js';

/**
 * Thrown in the renderer when the host's authorizer refused an operation
 * (wire kind `'forbidden'`).
 */
export class NookForbiddenError extends NookError {
  override readonly name = 'NookForbiddenError';
}

/**
 * Thrown in the renderer when the host did not answer a call within the
 * `timeoutMs` given to `connectNook` (wire kind `'timeout'`, renderer-local).
 */
export class NookTimeoutError extends NookError {
  override readonly name = 'NookTimeoutError';
}

const KIND_TO_CLASS: Readonly<Record<string, new (message: string) => NookError>> = Object.freeze({
  forbidden: NookForbiddenError,
  timeout: NookTimeoutError,
  storage: NookStorageError,
  corruption: NookCorruptionError,
  conflict: NookConflictError,
  undo_conflict: NookUndoConflictError,
  transaction: NookTransactionError,
  invalid_arg: NookInvalidArgError,
  closed: NookClosedError,
  schema: NookSchemaError,
  migration: NookMigrationError,
  reference: NookReferenceError,
  encryption: NookEncryptionError,
});

/**
 * Maps a wire `SerializedError` to a typed `NookError` by its explicit
 * `kind`. `'internal'` (an error the host could not classify) and any
 * unknown kind become a plain `NookError` with the original message.
 */
export function mapBridgeError(ser: SerializedError): NookError {
  const Cls = Object.hasOwn(KIND_TO_CLASS, ser.kind) ? KIND_TO_CLASS[ser.kind] : undefined;
  return Cls === undefined ? new NookError(ser.message) : new Cls(ser.message);
}
