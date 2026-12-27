// @vitest-environment node
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import {
  NookInvalidArgError,
  NookSchemaError,
  NookTransactionError,
  open,
  s,
  type AttachmentMeta,
} from 'nookdb';
import { Host, type ServerTransport, type SenderInfo } from '../main/host.js';
import { parseRequest } from '../main/validate.js';
import { type Authorizer, type BridgeOp, PermissiveAuthorizer } from '../shared/authorizer.js';
import {
  connectNook,
  NookForbiddenError,
  type RemoteDatabase,
  type RemoteStoredAttachment,
} from '../renderer/index.js';
import type { Envelope, Transport } from '../shared/wire.js';

const sender: SenderInfo = { frameUrl: 'app://x/i.html', origin: null, webContentsId: 1 };
const MiB = 1024 * 1024;

const schema = {
  notes: s.collection({
    id: s.id(),
    title: s.string(),
    photo: s.attachment().accept(['image/*']).nullable().optional(),
    doc: s.attachment().optional().maxSize(64),
  }),
};

interface Wire {
  client: Transport;
  server: ServerTransport;
  /** Every envelope the renderer posted, with what it asked to transfer. */
  sent: { env: Envelope; transfer: ArrayBuffer[] | undefined }[];
}

/**
 * An in-memory port pair with MessagePort semantics: structured clone,
 * and buffers listed in `transfer` are moved (detached on the sender).
 */
function makePortPair(): Wire {
  let toClient: ((env: Envelope) => void) | null = null;
  let toServer: ((env: Envelope) => void) | null = null;
  const closeHandlers: (() => void)[] = [];
  const sent: Wire['sent'] = [];
  const close = (): void => {
    for (const h of closeHandlers.splice(0)) h();
  };
  const deliver = (
    h: ((env: Envelope) => void) | null,
    env: Envelope,
    transfer?: ArrayBuffer[],
  ): void => {
    const copy = structuredClone(env, transfer === undefined ? undefined : { transfer });
    queueMicrotask(() => h?.(copy));
  };
  return {
    sent,
    client: {
      postMessage: (env, transfer) => {
        sent.push({ env, transfer });
        deliver(toServer, env, transfer);
      },
      onmessage: (h) => {
        toClient = h;
      },
      onclose: (h) => {
        closeHandlers.push(h);
      },
      close,
    },
    server: {
      postMessage: (env) => deliver(toClient, env),
      onmessage: (h) => {
        toServer = h;
      },
      onclose: (h) => {
        closeHandlers.push(h);
      },
      close,
    },
  };
}

async function withBridge(
  fn: (remote: RemoteDatabase<typeof schema>, wire: Wire, seen: BridgeOp[]) => Promise<void>,
  authorize: (op: BridgeOp) => boolean = () => true,
  maxAttachmentSize?: number,
): Promise<void> {
  const db = await open(':memory:', {
    schema,
    ...(maxAttachmentSize === undefined ? {} : { maxAttachmentSize }),
  });
  const seen: BridgeOp[] = [];
  const authorizer: Authorizer = {
    authorize: (_s, op) => {
      seen.push(structuredClone(op));
      return authorize(op);
    },
  };
  const host = new Host(
    db,
    schema,
    authorizer,
    undefined,
    maxAttachmentSize === undefined ? {} : { maxAttachmentSize },
  );
  const wire = makePortPair();
  host.acceptClient(wire.server, sender);
  const remote = await connectNook({ schema, transport: wire.client });
  try {
    await db.notes.insert({ id: 'n', title: 't' });
    await fn(remote, wire, seen);
  } finally {
    remote.disconnect();
    await host.close();
    db.close();
  }
}

function bytes(n: number, seed = 0): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i % 251) ^ seed;
  return b;
}

const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

describe('attachments over the bridge', () => {
  it('puts and gets a few MiB in transferred parts', async () => {
    await withBridge(async (remote, wire, seen) => {
      const data = bytes(3 * MiB + 123, 1);
      const meta = await remote.notes.putAttachment('n', 'photo', data, {
        name: 'big.png',
        mime: 'image/png',
      });
      expect(meta).toMatchObject({ name: 'big.png', mime: 'image/png', size: data.length });
      expect(meta.sha256).toBe(sha256(data));
      // The caller's bytes are untouched (parts are copies).
      expect(data.byteLength).toBe(3 * MiB + 123);

      const chunks = wire.sent.filter((s) => s.env.type === 'attachment-chunk');
      expect(chunks).toHaveLength(4);
      for (const c of chunks) {
        expect(c.transfer).toHaveLength(1);
        // Transferred: detached on the renderer side.
        expect(c.transfer?.[0]?.byteLength).toBe(0);
      }
      expect(JSON.stringify(wire.sent.map((s) => s.env.type))).not.toMatch(/base64/);

      const got = await remote.notes.getAttachment('n', 'photo');
      expectTypeOf(got).toEqualTypeOf<RemoteStoredAttachment | null>();
      expect(got?.meta).toEqual(meta);
      expect(got?.data).toBeInstanceOf(Uint8Array);
      expect(sha256(got!.data)).toBe(meta.sha256);
      expect((await remote.notes.findOne({ id: 'n' }))?.photo).toEqual(meta);

      expect(seen.map((o) => o.kind)).toEqual(['putAttachment', 'getAttachment', 'findOne']);
      const put = seen.find((o) => o.kind === 'putAttachment');
      expect(put).toEqual({
        collection: 'notes',
        kind: 'putAttachment',
        attachment: {
          docId: 'n',
          field: 'photo',
          size: data.length,
          mime: 'image/png',
          name: 'big.png',
        },
      });
      const get = seen.find((o) => o.kind === 'getAttachment');
      expect(get?.attachment).toEqual({
        docId: 'n',
        field: 'photo',
        size: data.length,
        mime: 'image/png',
        name: 'big.png',
      });

      expect(await remote.notes.removeAttachment('n', 'photo')).toBe(true);
      expect(await remote.notes.getAttachment('n', 'photo')).toBeNull();
      expect(seen.find((o) => o.kind === 'removeAttachment')?.attachment).toEqual({
        docId: 'n',
        field: 'photo',
      });
    });
  });

  it('takes name and type from a File and handles empty content', async () => {
    await withBridge(async (remote) => {
      const file = new File([bytes(10)], 'cat.webp', { type: 'image/webp' });
      const meta = await remote.notes.putAttachment('n', 'photo', file);
      expect(meta).toMatchObject({ name: 'cat.webp', mime: 'image/webp', size: 10 });
      const empty = await remote.notes.putAttachment('n', 'photo', new ArrayBuffer(0), {
        mime: 'image/png',
      });
      expect(empty.size).toBe(0);
      expect((await remote.notes.getAttachment('n', 'photo'))?.data.byteLength).toBe(0);
    });
  });

  it('a refused put sends no content; a refused get sends none back', async () => {
    await withBridge(
      async (remote, wire) => {
        await expect(
          remote.notes.putAttachment('n', 'photo', bytes(2 * MiB), { mime: 'image/png' }),
        ).rejects.toThrow(NookForbiddenError);
        expect(wire.sent.some((s) => s.env.type === 'attachment-chunk')).toBe(false);
        await expect(remote.notes.getAttachment('n', 'photo')).rejects.toThrow(NookForbiddenError);
        await expect(remote.notes.removeAttachment('n', 'photo')).rejects.toThrow(
          NookForbiddenError,
        );
      },
      (op) => !op.kind.endsWith('Attachment'),
    );
  });

  it('enforces size limits before sending content', async () => {
    await withBridge(
      async (remote, wire) => {
        await expect(
          remote.notes.putAttachment('n', 'photo', bytes(1025), { mime: 'image/png' }),
        ).rejects.toThrow(/attachment too large/);
        await expect(
          remote.notes.putAttachment('n', 'doc', bytes(65), { mime: 'text/plain' }),
        ).rejects.toThrow(/64-byte limit of notes\.doc/);
        expect(wire.sent.some((s) => s.env.type === 'attachment-chunk')).toBe(false);
        await expect(
          remote.notes.putAttachment('n', 'photo', bytes(10), { mime: 'text/plain' }),
        ).rejects.toThrow(NookInvalidArgError);
        await expect(
          remote.notes.putAttachment('n', 'title' as never, bytes(1), { mime: 'image/png' }),
        ).rejects.toThrow(NookInvalidArgError);
        await expect(
          remote.notes.putAttachment('ghost', 'photo', bytes(1), { mime: 'image/png' }),
        ).rejects.toThrow(NookInvalidArgError);
      },
      () => true,
      1024,
    );
  });

  it('a put or remove from a renderer emits on its live queries', async () => {
    await withBridge(async (remote) => {
      const lq = remote.notes.liveOne('n');
      await lq.ready();
      const meta = await remote.notes.putAttachment('n', 'photo', bytes(5), { mime: 'image/png' });
      await vi.waitFor(() => expect(lq.value?.photo).toEqual(meta));
      await remote.notes.removeAttachment('n', 'photo');
      await vi.waitFor(() => expect(lq.value?.photo).toBeNull());
      lq.dispose();
    });
  });

  it('types the renderer methods', () => {
    type R = RemoteDatabase<typeof schema>['notes'];
    expectTypeOf<Parameters<R['putAttachment']>[1]>().toEqualTypeOf<'photo' | 'doc'>();
    expectTypeOf<Awaited<ReturnType<R['putAttachment']>>>().toEqualTypeOf<AttachmentMeta>();
    expectTypeOf<R>().not.toHaveProperty('openAttachmentStream');
  });
});

describe('attachments inside a renderer transaction', () => {
  it('puts and reads within the transaction; others see it only after the commit', async () => {
    await withBridge(async (remote, _wire, seen) => {
      const data = bytes(MiB + 7, 3);
      let txId: string | undefined;
      const meta = await remote.transaction(async (tx) => {
        const m = await tx.notes.putAttachment('n', 'photo', data, { mime: 'image/png' });
        // The transaction reads its own write, content included.
        const own = await tx.notes.getAttachment('n', 'photo');
        expect(own?.meta).toEqual(m);
        expect(own?.data).toBeInstanceOf(Uint8Array);
        expect(sha256(own!.data)).toBe(m.sha256);
        expect((await tx.notes.findOne({ id: 'n' }))?.photo).toEqual(m);
        // Outside the transaction nothing is visible yet.
        expect(await remote.notes.getAttachment('n', 'photo')).toBeNull();
        txId = seen.find((o) => o.kind === 'putAttachment')?.txId;
        return m;
      });
      expect(txId).toEqual(expect.any(String));
      const got = await remote.notes.getAttachment('n', 'photo');
      expect(got?.meta).toEqual(meta);
      expect(sha256(got!.data)).toBe(sha256(data));

      const inTx = seen.filter((o) => o.txId !== undefined);
      expect(inTx.map((o) => o.kind)).toEqual(['putAttachment', 'getAttachment', 'findOne']);
      expect(inTx.every((o) => o.txId === txId)).toBe(true);
      expect(inTx[0]).toEqual({
        collection: 'notes',
        kind: 'putAttachment',
        attachment: { docId: 'n', field: 'photo', size: data.length, mime: 'image/png' },
        txId,
      });
      expect(inTx[1]?.attachment).toEqual({
        docId: 'n',
        field: 'photo',
        size: data.length,
        mime: 'image/png',
        name: '',
      });
      // The plain read after the commit carries no txId.
      expect(seen.at(-1)).toMatchObject({ kind: 'getAttachment' });
      expect(seen.at(-1)?.txId).toBeUndefined();
    });
  });

  it('a rolled-back put stores nothing; a remove applies only on commit', async () => {
    await withBridge(async (remote) => {
      await expect(
        remote.transaction(async (tx) => {
          await tx.notes.putAttachment('n', 'photo', bytes(10), { mime: 'image/png' });
          throw new Error('changed my mind');
        }),
      ).rejects.toThrow('changed my mind');
      expect(await remote.notes.getAttachment('n', 'photo')).toBeNull();
      expect((await remote.notes.findOne({ id: 'n' }))?.photo).toBeUndefined();

      const meta = await remote.notes.putAttachment('n', 'photo', bytes(4), { mime: 'image/png' });
      await remote.transaction(async (tx) => {
        expect(await tx.notes.removeAttachment('n', 'photo')).toBe(true);
        expect(await tx.notes.getAttachment('n', 'photo')).toBeNull();
        expect((await remote.notes.getAttachment('n', 'photo'))?.meta).toEqual(meta);
      });
      expect(await remote.notes.getAttachment('n', 'photo')).toBeNull();
    });
  });

  it('a refused attachment call rejects that call only', async () => {
    await withBridge(
      async (remote, wire) => {
        await remote.transaction(async (tx) => {
          await expect(
            tx.notes.putAttachment('n', 'photo', bytes(10), { mime: 'image/png' }),
          ).rejects.toThrow(NookForbiddenError);
          await tx.notes.update({ id: 'n' }, { $set: { title: 'kept' } });
        });
        expect(wire.sent.some((s) => s.env.type === 'attachment-chunk')).toBe(false);
        expect((await remote.notes.findOne({ id: 'n' }))?.title).toBe('kept');
      },
      (op) => !(op.kind === 'putAttachment' && op.txId !== undefined),
    );
  });

  it('refuses attachment calls once the transaction ended', async () => {
    await withBridge(async (remote) => {
      let escaped: Parameters<Parameters<typeof remote.transaction>[0]>[0] | undefined;
      await remote.transaction(async (tx) => {
        escaped = tx;
        await Promise.resolve();
      });
      await expect(
        escaped!.notes.putAttachment('n', 'photo', bytes(1), { mime: 'image/png' }),
      ).rejects.toThrow(NookTransactionError);
    });
  });

  it('validates the txId of attachment envelopes', () => {
    const get = {
      type: 'attachment-get',
      id: 'g',
      collection: 'notes',
      docId: 'n',
      field: 'photo',
    };
    expect(parseRequest({ ...get, txId: 't1' })).toMatchObject({
      kind: 'attachment-get',
      txId: 't1',
    });
    expect(parseRequest({ ...get, txId: 5 })).toMatchObject({ kind: 'invalid', id: 'g' });
  });

  it('types tx attachment methods like the renderer collection', () => {
    type Tx = Parameters<Parameters<RemoteDatabase<typeof schema>['transaction']>[0]>[0];
    expectTypeOf<Parameters<Tx['notes']['putAttachment']>[1]>().toEqualTypeOf<'photo' | 'doc'>();
    expectTypeOf<
      Awaited<ReturnType<Tx['notes']['getAttachment']>>
    >().toEqualTypeOf<RemoteStoredAttachment | null>();
  });
});

describe('host upload checks', () => {
  /** A raw renderer: talks envelopes to the host directly. */
  async function rawHost(): Promise<{
    post: (env: unknown) => void;
    next: (id: string) => Promise<Envelope>;
    close: () => Promise<void>;
  }> {
    const db = await open(':memory:', { schema });
    await db.notes.insert({ id: 'n', title: 't' });
    const host = new Host(db, schema, new PermissiveAuthorizer());
    let toServer: ((env: Envelope) => void) | null = null;
    const inbox: Envelope[] = [];
    const waiters: (() => void)[] = [];
    host.acceptClient(
      {
        postMessage: (env) => {
          inbox.push(structuredClone(env));
          for (const w of waiters.splice(0)) w();
        },
        onmessage: (h) => {
          toServer = h;
        },
        onclose: () => undefined,
        close: () => undefined,
      },
      sender,
    );
    const post = (env: unknown): void => toServer?.(env as Envelope);
    const next = async (id: string): Promise<Envelope> => {
      for (;;) {
        const i = inbox.findIndex((e) => e.type === 'response' && e.id === id);
        if (i >= 0) return inbox.splice(i, 1)[0]!;
        await new Promise<void>((r) => waiters.push(r));
      }
    };
    const { toDescriptor } = await import('nookdb');
    const { canonicalize } = await import('../shared/canonical.js');
    post({
      type: 'hello',
      clientId: 'c',
      descriptor: canonicalize(JSON.parse(toDescriptor(schema))),
    });
    await vi.waitFor(() => expect(inbox.some((e) => e.type === 'hello-ack')).toBe(true));
    return {
      post,
      next,
      close: async () => {
        await host.close();
        db.close();
      },
    };
  }

  const begin = (id: string, size: number) => ({
    type: 'attachment-put',
    id,
    collection: 'notes',
    docId: 'n',
    field: 'photo',
    size,
    mime: 'image/png',
  });

  it('refuses more bytes than declared, and fewer', async () => {
    const h = await rawHost();
    try {
      h.post(begin('a', 4));
      const a = await h.next('a');
      const { uploadId } = (a as { value: { uploadId: string } }).value;
      expect(uploadId).toMatch(/^u-[a-f0-9]{32}$/);
      h.post({ type: 'attachment-chunk', uploadId, data: new ArrayBuffer(3) });
      h.post({ type: 'attachment-chunk', uploadId, data: new ArrayBuffer(3) });
      h.post({ type: 'attachment-put-end', id: 'a2', uploadId });
      const end = await h.next('a2');
      expect(end).toMatchObject({ ok: false, error: { kind: 'invalid_arg' } });
      expect(JSON.stringify(end)).toMatch(/more than the 4 bytes/);

      h.post(begin('b', 4));
      const b = (await h.next('b')) as { value: { uploadId: string } };
      h.post({ type: 'attachment-chunk', uploadId: b.value.uploadId, data: new ArrayBuffer(2) });
      h.post({ type: 'attachment-put-end', id: 'b2', uploadId: b.value.uploadId });
      expect(JSON.stringify(await h.next('b2'))).toMatch(/after 2 of the 4 bytes/);

      // An aborted or unknown upload cannot be ended.
      h.post(begin('c', 1));
      const c = (await h.next('c')) as { value: { uploadId: string } };
      h.post({ type: 'attachment-put-abort', uploadId: c.value.uploadId });
      h.post({ type: 'attachment-put-end', id: 'c2', uploadId: c.value.uploadId });
      expect(JSON.stringify(await h.next('c2'))).toMatch(/no attachment upload/);
    } finally {
      await h.close();
    }
  });

  it('refuses an upload in a transaction that is not open, or ended before the upload did', async () => {
    const h = await rawHost();
    try {
      h.post({ ...begin('x', 1), txId: 't-unknown' });
      expect(await h.next('x')).toMatchObject({ ok: false, error: { kind: 'transaction' } });

      h.post({ type: 'tx', id: 'b', action: 'begin' });
      const { txId } = ((await h.next('b')) as { value: { txId: string } }).value;
      h.post({ ...begin('p', 2), txId });
      const { uploadId } = ((await h.next('p')) as { value: { uploadId: string } }).value;
      h.post({ type: 'attachment-chunk', uploadId, data: new ArrayBuffer(2) });
      h.post({ type: 'tx', id: 'c', action: 'commit', txId });
      expect(await h.next('c')).toMatchObject({ ok: true });
      h.post({ type: 'attachment-put-end', id: 'e', uploadId });
      const end = await h.next('e');
      expect(end).toMatchObject({ ok: false, error: { kind: 'transaction' } });
      expect(JSON.stringify(end)).toMatch(/already been committed/);
    } finally {
      await h.close();
    }
  });

  it('limits concurrent uploads per port', async () => {
    const h = await rawHost();
    try {
      for (const id of ['1', '2', '3', '4']) {
        h.post(begin(id, 1));
        expect((await h.next(id)) as { ok: boolean }).toMatchObject({ ok: true });
      }
      h.post(begin('5', 1));
      expect(JSON.stringify(await h.next('5'))).toMatch(/too many attachment uploads/);
    } finally {
      await h.close();
    }
  });

  it('validates attachment envelopes', () => {
    expect(parseRequest({ ...begin('x', -1) })).toMatchObject({ kind: 'invalid', id: 'x' });
    expect(parseRequest({ ...begin('x', 1), name: 5 })).toMatchObject({ kind: 'invalid' });
    expect(parseRequest({ type: 'attachment-chunk', uploadId: 'u', data: 'abc' })).toMatchObject({
      kind: 'invalid',
    });
    expect(
      parseRequest({ type: 'attachment-chunk', uploadId: 'u', data: new Uint8Array(2) }),
    ).toMatchObject({ kind: 'attachment-chunk' });
    expect(parseRequest({ type: 'attachment-data', id: 'x', data: new ArrayBuffer(1) })).toEqual({
      kind: 'ignore',
    });
    expect(
      parseRequest({ type: 'attachment-get', id: 'g', collection: 'notes', docId: 1, field: 'f' }),
    ).toMatchObject({ kind: 'invalid', id: 'g' });
  });

  it('rejects a schema whose attachment field is required', async () => {
    const bad = { c: s.collection({ id: s.id(), f: s.attachment() }) };
    await expect(open(':memory:', { schema: bad })).rejects.toThrow(NookSchemaError);
  });
});
