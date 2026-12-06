import { mapNativeError, NookError } from 'nookdb/schema';

/**
 * Thrown when the Tauri ACL refuses a command (the window's capability does
 * not grant the nookdb permission it needs), or when the operation reaches a
 * collection outside the window's `nookdb` scope (wire kind `forbidden`).
 */
export class NookForbiddenError extends NookError {
  override readonly name = 'NookForbiddenError';
}

const FORBIDDEN_RE = /^\[forbidden\] (.*)$/s;
const KIND_RE = /^\[[a-z_]+\] /;
/** What the Tauri ACL answers for a command no capability grants. */
const ACL_RE = /^nookdb\.[\w-]+ not allowed/;

/**
 * Maps a rejection from `invoke('plugin:nookdb|…')` to a typed `NookError`.
 *
 * The plugin rejects with `"[kind] message"` strings, the same convention as
 * the Node binding, so the classes are the ones `nookdb` throws. ACL denials
 * become {@link NookForbiddenError}; a missing plugin gets a hint.
 */
export function toNookError(err: unknown): NookError {
  if (err instanceof NookError) return err;
  const message =
    typeof err === 'string' ? err : err instanceof Error ? err.message : JSON.stringify(err);
  const forbidden = FORBIDDEN_RE.exec(message);
  if (forbidden?.[1] !== undefined) return new NookForbiddenError(forbidden[1]);
  if (KIND_RE.test(message)) return mapNativeError(new Error(message));
  if (ACL_RE.test(message)) {
    return new NookForbiddenError(
      `${message}\n\nAdd "nookdb:default" (or "nookdb:read-only") to the window's capability.`,
    );
  }
  if (/plugin not found|plugin nookdb not found/i.test(message)) {
    return new NookError(
      `the nookdb plugin is not registered: add .plugin(tauri_plugin_nookdb::init()) to the Tauri builder (${message})`,
    );
  }
  return new NookError(message);
}
