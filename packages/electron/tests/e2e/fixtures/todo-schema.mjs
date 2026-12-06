/**
 * The todo schema of the transaction and utility-process E2E tests, shared
 * by the main process, the utility process (through db-host.mjs) and the
 * page. Like shared-schema.mjs it imports the browser-safe `nookdb/schema`
 * entry by relative path.
 */
import { s } from '../../../node_modules/nookdb/dist/schema-entry.js';

export const schema = {
  todos: s.collection({
    id: s.id(),
    title: s.string(),
    done: s.boolean().default(false),
    file: s.attachment().optional(),
  }),
};
