/**
 * Shared schema definitions for the E2E harness, loaded by both the main
 * process and the page. It imports the browser-safe `nookdb/schema` entry
 * by relative path (the page has no package resolution, only the import map
 * in renderer.html, which points at the same file).
 */
import { s } from '../../../node_modules/nookdb/dist/schema-entry.js';

export const schema = {
  users: s
    .collection({
      id: s.id(),
      role: s.enum(['admin', 'user']),
    })
    .index('role'),
};

/** Constraint-only diff: dropped 'user' from the enum — same shape_hash, different constraint. */
export const alternateSchema = {
  users: s
    .collection({
      id: s.id(),
      role: s.enum(['admin']),
    })
    .index('role'),
};

export function deniedAuthorizer() {
  return {
    authorize(_sender, op) {
      // Deny insert on users collection; allow everything else
      return !(op.collection === 'users' && op.kind === 'insert');
    },
  };
}
