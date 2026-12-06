/**
 * Page script of the transaction and utility-process E2E tests. It only
 * connects; the tests drive `window.__app.db` with page.evaluate.
 */
import { connectNook } from '../../../dist/renderer/index.js';
import { schema } from './todo-schema.mjs';

window.__app = {
  db: null,
  /** Connects (again); resolves to `{ ok }` or the error's name and message. */
  async connect() {
    try {
      window.__app.db = await connectNook({ schema });
      return { ok: true };
    } catch (err) {
      return { ok: false, name: err?.name, message: err?.message };
    }
  },
};
