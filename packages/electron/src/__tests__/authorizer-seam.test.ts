// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open, s, toDescriptor, type SchemaDatabase } from 'nookdb';

// Import from the public @nookdb/electron/main path: the authorizer must be
// reachable through the package's exports, not only through ../shared/*.
import {
  Host,
  PermissiveAuthorizer,
  type Authorizer,
  type BridgeOp,
  type SenderInfo,
  type ServerTransport,
} from '@nookdb/electron/main';

// The wire types + canonical helper are test plumbing for driving a
// stubbed transport, so they come from the local shared path.
import type { Envelope } from '../shared/wire.js';
import { canonicalize } from '../shared/canonical.js';
import { eventually, waitForHelloAck, waitForResponse } from './helpers/wait.js';

const schema = {
  users: s
    .collection({
      id: s.id(),
      role: s.enum(['admin', 'user'] as const),
    })
    .index('role'),
};

interface MemoryServer extends ServerTransport {
  sent: Envelope[];
  inject(env: Envelope): void;
  triggerClose(): void;
}

function makeServer(): MemoryServer {
  const sent: Envelope[] = [];
  let onMsg: ((e: Envelope) => void) | null = null;
  let onClose: (() => void) | null = null;
  return {
    sent,
    postMessage: (e) => sent.push(e),
    onmessage: (h) => {
      onMsg = h;
    },
    onclose: (h) => {
      onClose = h;
    },
    close: () => onClose?.(),
    inject: (e) => onMsg?.(e),
    triggerClose: () => onClose?.(),
  };
}

const sender: SenderInfo = { frameUrl: null, origin: null, webContentsId: 1 };
const descriptor = canonicalize(JSON.parse(toDescriptor(schema as never)));

async function withDb<R>(
  fn: (db: SchemaDatabase<typeof schema>) => Promise<R>,
): Promise<R> {
  const dir = await mkdtemp(join(tmpdir(), 'seam-'));
  const db = await open(join(dir, 'app.db'), { schema });
  try {
    return await fn(db);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
}

describe('pluggable authorizer through the public exports', () => {
  it('a custom Authorizer attached through the public interface honors allow/deny', async () => {
    await withDb(async (db) => {
      let captured: { sender: SenderInfo; op: BridgeOp } | null = null;
      const custom: Authorizer = {
        authorize(s, op) {
          captured = { sender: s, op };
          // Deny insert on users; allow everything else.
          if (op.collection === 'users' && op.kind === 'insert') return false;
          return true;
        },
      };
      const host = new Host(db, schema, custom);
      const t = makeServer();
      host.acceptClient(t, sender);
      t.inject({ type: 'hello', clientId: 'c1', descriptor });
      await waitForHelloAck(t);

      // Deny path: insert on users.
      t.inject({
        type: 'query',
        id: 'q-insert',
        collection: 'users',
        op: 'insert',
        argsJson: JSON.stringify({ role: 'admin' }),
      });
      await waitForResponse(t, 'q-insert');
      const denyResp = t.sent.find(
        (e) => e.type === 'response' && (e as { id: string }).id === 'q-insert',
      ) as Extract<Envelope, { type: 'response'; ok: false }> | undefined;
      expect(denyResp).toBeDefined();
      expect(denyResp!.ok).toBe(false);
      expect(denyResp!.error.kind).toBe('forbidden');

      // The custom authorizer was invoked with the correct (sender, op).
      expect(captured).not.toBeNull();
      expect(captured!.sender.webContentsId).toBe(1);
      expect(captured!.op.collection).toBe('users');
      expect(captured!.op.kind).toBe('insert');
      // The host fills the generated id (and defaults) before authorizing.
      expect(captured!.op.doc).toEqual({ id: expect.any(String), role: 'admin' });

      // Allow path: find on users.
      t.inject({
        type: 'query',
        id: 'q-find',
        collection: 'users',
        op: 'find',
        argsJson: JSON.stringify({}),
      });
      await waitForResponse(t, 'q-find');
      const allowResp = t.sent.find(
        (e) => e.type === 'response' && (e as { id: string }).id === 'q-find',
      ) as Extract<Envelope, { type: 'response'; ok: true }> | undefined;
      expect(allowResp).toBeDefined();
      expect(allowResp!.ok).toBe(true);

      await host.close();
    });
  });

  it('PermissiveAuthorizer permits every op', async () => {
    await withDb(async (db) => {
      const host = new Host(db, schema, new PermissiveAuthorizer());
      const t = makeServer();
      host.acceptClient(t, sender);
      t.inject({ type: 'hello', clientId: 'c1', descriptor });
      await waitForHelloAck(t);

      // Insert (mutates state) then 4 read ops.
      t.inject({
        type: 'query',
        id: 'q-insert',
        collection: 'users',
        op: 'insert',
        argsJson: JSON.stringify({ role: 'admin' }),
      });
      for (const op of ['find', 'findOne', 'count', 'delete'] as const) {
        t.inject({
          type: 'query',
          id: `q-${op}`,
          collection: 'users',
          op,
          argsJson: JSON.stringify({}),
        });
      }
      // All 5 should have ok:true responses.
      for (const id of ['q-insert', 'q-find', 'q-findOne', 'q-count', 'q-delete']) {
        await eventually(() => {
          const resp = t.sent.find((e) => e.type === 'response' && (e as { id: string }).id === id);
          expect(resp).toBeDefined();
          expect((resp as { ok: boolean }).ok).toBe(true);
        });
      }
      await host.close();
    });
  });
});
