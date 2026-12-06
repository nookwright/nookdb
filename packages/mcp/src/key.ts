import { readFile } from 'node:fs/promises';
import { NookEncryptionError, NookInvalidArgError } from 'nookdb';

/**
 * Environment variable holding the encryption key (64 hex characters or
 * base64 of 32 bytes) when no key file is given.
 */
export const KEY_ENV = 'NOOKDB_KEY';

const KEY_BYTES = 32;
const HEX_RE = /^[0-9a-fA-F]{64}$/;
const BASE64_RE = /^[A-Za-z0-9+/_-]{43}=?$/;

/**
 * Decodes key text: 64 hex characters, or base64 (standard or URL-safe) of
 * exactly 32 bytes. Surrounding whitespace is ignored. The error names
 * `source`, never the text itself.
 *
 * @throws {NookInvalidArgError} for anything else.
 */
export function decodeKeyText(text: string, source: string): Buffer {
  const t = text.trim();
  let key: Buffer | undefined;
  if (HEX_RE.test(t)) key = Buffer.from(t, 'hex');
  else if (BASE64_RE.test(t))
    key = Buffer.from(t, t.includes('-') || t.includes('_') ? 'base64url' : 'base64');
  if (key?.length !== KEY_BYTES) {
    key?.fill(0);
    throw new NookInvalidArgError(
      `${source} must hold a 32-byte encryption key: 64 hex characters or base64 of 32 bytes` +
        (source.startsWith('$') ? '' : ', or the 32 raw bytes'),
    );
  }
  return key;
}

/**
 * Reads an encryption key file: exactly 32 raw bytes, or key text (see
 * {@link decodeKeyText}).
 *
 * @throws {NookInvalidArgError} when the file cannot be read or holds no
 *   valid key. The message never contains the file's content.
 */
export async function readKeyFile(path: string): Promise<Buffer> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (err) {
    throw new NookInvalidArgError(
      `cannot read key file ${path}: ${(err as NodeJS.ErrnoException).code ?? 'error'}`,
    );
  }
  if (bytes.length === KEY_BYTES) return bytes;
  try {
    return decodeKeyText(bytes.toString('latin1'), `key file ${path}`);
  } finally {
    bytes.fill(0);
  }
}

/**
 * The encryption key from `keyFile` if given, else from the environment
 * variable `envName`, else `undefined` (the database is opened without a
 * key).
 *
 * Keys are deliberately not accepted as a command-line value: arguments end
 * up in shell history and are visible to other users through the process
 * list.
 */
export async function loadEncryptionKey(
  keyFile: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  envName: string = KEY_ENV,
): Promise<Buffer | undefined> {
  if (keyFile !== undefined) return readKeyFile(keyFile);
  const text = env[envName];
  if (text === undefined || text === '') return undefined;
  return decodeKeyText(text, `$${envName}`);
}

/**
 * Adds how to pass a key to a "the database is encrypted" error; returns
 * any other error unchanged.
 */
export function withKeyHint(err: unknown, how: string): unknown {
  if (err instanceof NookEncryptionError && err.message.includes('is encrypted')) {
    return new NookEncryptionError(`${err.message}. ${how}`);
  }
  return err;
}
