import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clientRoot, createClient, mutation, toEntityId, type Transport, view } from '@nkzw/fate';
import { createPersistence } from '@nkzw/fate/persistence';
import { open } from 'nookdb';
import { expect, test, vi } from 'vitest';
import { createNookStorage, fateSchema } from '../index.js';

interface Edit {
  id: string;
  title: string;
}
type Note = Edit & { __typename: 'Note' };
const noteView = view<Note>()({ id: true, title: true });
const noteId = toEntityId('Note', '1');
const roots = { note: clientRoot('Note') };
const mutations = { edit: mutation<Note, Edit, Note>('Note') };

test('restores the account cache and delivers an offline edit once across restarts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nook-fate-'));
  const path = join(directory, 'notes.db');
  let online = true;
  const fetchById = vi.fn(() =>
    Promise.resolve([{ __typename: 'Note', id: '1', title: 'Original' }]),
  );
  const mutateDurably = vi.fn((_name: string, input: Edit) =>
    Promise.resolve({
      __typename: 'Note' as const,
      ...input,
    }),
  );

  const transport: Transport<{ edit: { input: Edit; output: Note } }> = {
    fetchById,
    mutateDurably,
  };
  const start = (key: string, storage: ReturnType<typeof createNookStorage>) =>
    createClient<[typeof roots, typeof mutations]>({
      roots,
      mutations,
      types: [{ type: 'Note', fields: { title: 'scalar' } }],
      persistence: createPersistence({ key, storage, online: () => online }),
      transport,
    });

  async function withClient(key: string, run: (client: ReturnType<typeof start>) => Promise<void>) {
    const db = await open(path, { schema: fateSchema });
    try {
      const client = start(key, createNookStorage(db));
      const session = client.persistence!;
      try {
        await session.ready;
        await run(client);
        await session.flush();
      } finally {
        session.dispose();
      }
    } finally {
      db.close();
    }
  }

  const request = { note: { id: '1', view: noteView } };
  const input = { id: '1', title: 'Edited offline' };
  try {
    await withClient('alice', async (client) => {
      await client.request(request);
      expect(fetchById).toHaveBeenCalledOnce();
    });

    online = false;
    await withClient('alice', async (client) => {
      await client.request(request, { mode: 'cache-first' });
      expect(client.store.read(noteId)?.title).toBe('Original');
      expect(fetchById).toHaveBeenCalledOnce();
      const edit = client.mutations.edit({ input, optimistic: { title: input.title } });
      // Disposing the offline session rejects the pending server confirmation.
      void edit.catch(() => undefined);
      await edit.locallyPersisted;
    });

    online = true;
    await withClient('bob', async (client) => {
      fetchById.mockResolvedValueOnce([{ __typename: 'Note', id: '1', title: 'Bob' }]);
      await client.request(request, { mode: 'cache-first' });
      expect(client.store.read(noteId)?.title).toBe('Bob');
      fetchById.mockClear();
      expect(client.persistence!.getSnapshot().mutations).toEqual([]);
    });

    online = false;
    await withClient('alice', async (client) => {
      const session = client.persistence!;
      await client.request(request, { mode: 'cache-first' });
      expect(fetchById).not.toHaveBeenCalled();
      expect(client.store.read(noteId)?.title).toBe(input.title);
      expect(session.getSnapshot().mutations).toMatchObject([
        { name: 'edit', input, status: 'queued' },
      ]);
      expect(mutateDurably).not.toHaveBeenCalled();
      online = true;
      session.retry();
      await vi.waitFor(() => expect(session.getSnapshot().mutations).toEqual([]));
      expect(mutateDurably.mock.calls[0]?.slice(0, 2)).toEqual(['edit', input]);
    });

    await withClient('alice', async (client) => {
      expect(client.persistence!.getSnapshot().mutations).toEqual([]);
      await client.request(request, { mode: 'cache-first' });
      expect(fetchById).not.toHaveBeenCalled();
      expect(client.store.read(noteId)?.title).toBe(input.title);
      expect(mutateDurably).toHaveBeenCalledOnce();
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
