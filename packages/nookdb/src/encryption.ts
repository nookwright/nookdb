import { NookInvalidArgError } from './errors.js';

/** Length of an encryption key in bytes (AES-256). */
export const ENCRYPTION_KEY_BYTES = 32;

/**
 * Encryption at rest, for `open(path, { schema, encryption })`.
 *
 * Every document, index entry id and change log entry is encrypted on disk
 * with AES-256-GCM. Keep the key outside the database file, for example in
 * the OS keychain through Electron's `safeStorage`; a lost key means lost
 * data.
 */
export interface EncryptionOptions {
  /**
   * The 32-byte key, as a `Buffer` or `Uint8Array`. It is copied for the
   * open and the copy is zeroed afterwards; the caller's array is not
   * modified.
   */
  key: Uint8Array;
}

/**
 * Copies `key` into a new `Buffer` for the native binding, after checking
 * it is 32 bytes. The caller zeroes the copy once the native call settles.
 * The key's bytes never appear in an error message.
 *
 * @internal
 */
export function keyBuffer(key: unknown, what: string): Buffer {
  if (!(key instanceof Uint8Array)) {
    throw new NookInvalidArgError(`${what} must be a Buffer or Uint8Array of 32 bytes`);
  }
  if (key.byteLength !== ENCRYPTION_KEY_BYTES) {
    throw new NookInvalidArgError(
      `${what} must be exactly ${String(ENCRYPTION_KEY_BYTES)} bytes, got ${String(key.byteLength)}`,
    );
  }
  return Buffer.from(key);
}

/**
 * The key of `options.encryption` as a native-ready copy, or `undefined`
 * when no encryption is requested.
 *
 * @internal
 */
export function encryptionKeyBuffer(encryption: unknown): Buffer | undefined {
  if (encryption === undefined) return undefined;
  if (typeof encryption !== 'object' || encryption === null) {
    throw new NookInvalidArgError('encryption must be an object: { key }');
  }
  return keyBuffer((encryption as { key?: unknown }).key, 'encryption.key');
}

/**
 * Runs `call` with `key` (if any), then zeroes `key`, whether the call
 * succeeded or not.
 *
 * @internal
 */
export async function withKey<T>(key: Buffer | undefined, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } finally {
    key?.fill(0);
  }
}
