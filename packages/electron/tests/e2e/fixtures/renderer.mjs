/**
 * Page script for the @nookdb/electron E2E harness. Runs in the page's main
 * world (no Node.js) and talks to the database only through connectNook,
 * which picks up the port relayed by the preload's exposeNookBridge.
 */
import { connectNook } from '../../../dist/renderer/index.js';
import { schema, alternateSchema } from './shared-schema.mjs';

const mode = new URLSearchParams(location.search).get('mode') ?? 'happy';
const usedSchema = mode === 'mismatch' ? alternateSchema : schema;

let db = null;
let lq = null;
let off = null;
let snaps = [];
let liveErrors = [];
let countLq = null;
let counts = [];

function describe(err) {
  return { ok: false, name: err?.name ?? 'Error', message: err?.message ?? String(err) };
}

window.__nook = {
  async connect() {
    try {
      db = await connectNook({ schema: usedSchema });
      return { ok: true };
    } catch (err) {
      return describe(err);
    }
  },
  async insertAdmin(id) {
    try {
      await db.users.insert({ id, role: 'admin' });
      return { ok: true };
    } catch (err) {
      return describe(err);
    }
  },
  async updateAndUpsert() {
    try {
      await db.users.insert({ id: 'p1', role: 'user' });
      const updated = await db.users.update({ id: 'p1' }, { $set: { role: 'admin' } });
      const first = await db.users.upsert({ id: 'p2', role: 'admin' });
      const second = await db.users.upsert({ id: 'p2', role: 'user' });
      const rows = await db.users.find({}, { sort: { id: 'asc' } });
      return { ok: true, updated, first, second, rows };
    } catch (err) {
      return describe(err);
    }
  },
  async findAdmins() {
    return db.users.find({ role: 'admin' });
  },
  async findResult() {
    try {
      return { ok: true, value: await db.users.find({ role: 'admin' }) };
    } catch (err) {
      return describe(err);
    }
  },
  liveStart() {
    snaps = [];
    liveErrors = [];
    lq = db.users.live({ role: 'admin' });
    off = lq.subscribe(
      (v) => snaps.push(v.length),
      (e) => liveErrors.push(e.name),
    );
  },
  liveSnaps() {
    return [...snaps];
  },
  countStart() {
    counts = [];
    countLq = db.users.liveCount({ role: 'admin' });
    countLq.subscribe((n) => counts.push(n));
  },
  countSnaps() {
    return [...counts];
  },
  liveErrors() {
    return [...liveErrors];
  },
  liveDispose() {
    off?.();
    off = null;
    lq?.dispose();
    lq = null;
    countLq?.dispose();
    countLq = null;
  },
  disconnect() {
    db?.disconnect();
    db = null;
  },
};
