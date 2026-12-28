import {
  NookClosedError,
  NookConflictError,
  NookCorruptionError,
  NookError,
  NookInvalidArgError,
  NookMigrationError,
  NookReferenceError,
  NookSchemaError,
  NookStorageError,
  NookTransactionError,
} from 'nookdb/schema';

/**
 * A write was refused because Studio runs read-only (wire kind
 * `forbidden`). Start it with `--write` (CLI) or `write: true`
 * (`openStudio`) to allow edits.
 */
export class StudioReadOnlyError extends NookError {
  override readonly name = 'StudioReadOnlyError';
  constructor(message = 'Studio is read-only; start it with --write to allow edits') {
    super(message);
  }
}

/** A failed call, as it travels between the Studio server and the UI. */
export interface WireError {
  kind: string;
  message: string;
}

/** Error class name → wire kind (names survive bundling; classes may be duplicated). */
const NAME_TO_KIND: Readonly<Record<string, string>> = {
  NookStorageError: 'storage',
  NookCorruptionError: 'corruption',
  NookConflictError: 'conflict',
  NookUndoConflictError: 'conflict',
  NookTransactionError: 'transaction',
  NookInvalidArgError: 'invalid_arg',
  NookClosedError: 'closed',
  NookSchemaError: 'schema',
  NookMigrationError: 'migration',
  NookReferenceError: 'reference',
  NookChangeLogTrimmedError: 'invalid_arg',
  NookForbiddenError: 'forbidden',
  NookTimeoutError: 'timeout',
  StudioReadOnlyError: 'forbidden',
};

const KIND_TO_CLASS: Readonly<Record<string, new (message: string) => NookError>> = {
  storage: NookStorageError,
  corruption: NookCorruptionError,
  conflict: NookConflictError,
  transaction: NookTransactionError,
  invalid_arg: NookInvalidArgError,
  closed: NookClosedError,
  schema: NookSchemaError,
  migration: NookMigrationError,
  reference: NookReferenceError,
  forbidden: StudioReadOnlyError,
};

/** The nookdb error kind of `err` (`invalid_arg`, `schema`, `forbidden`, ...). */
export function errorKind(err: unknown): string {
  if (err instanceof Error && Object.hasOwn(NAME_TO_KIND, err.name)) return NAME_TO_KIND[err.name]!;
  return err instanceof NookError ? 'error' : 'internal';
}

/** Serializes `err` for the wire. */
export function toWireError(err: unknown): WireError {
  const kind = errorKind(err);
  if (kind === 'internal' || !(err instanceof Error)) {
    return { kind: 'internal', message: 'Internal error' };
  }
  return { kind, message: err.message };
}

/** Rebuilds a typed error from its wire form. */
export function fromWireError(wire: WireError): NookError {
  const Cls = Object.hasOwn(KIND_TO_CLASS, wire.kind) ? KIND_TO_CLASS[wire.kind] : undefined;
  const err = Cls === undefined ? new NookError(wire.message) : new Cls(wire.message);
  return err;
}

/** `[kind] message`, for display. */
export function describeError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return `[${errorKind(err)}] ${message}`;
}
