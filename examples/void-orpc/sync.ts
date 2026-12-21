import { clientRoot, createClient, toEntityId, view } from '@nkzw/fate';
import { createPersistence } from '@nkzw/fate/persistence';
import { createNookStorage, fateSchema } from '@nookdb/fate';
import { createORPCClient } from '@orpc/client';
import { RPCLink } from '@orpc/client/fetch';
import type { RouterClient } from '@orpc/server';
import { open } from 'nookdb';
import type { Router } from './rpc.js';

const roots = { note: clientRoot('Note') };
const noteView = view<{ __typename: 'Note'; id: string; title: string }>()({
  id: true,
  title: true,
});

export async function readNote(path: string, online: boolean, origin = 'http://127.0.0.1:5173') {
  const rpc: RouterClient<Router> = createORPCClient(new RPCLink({ origin, url: '/api' }));
  const db = await open(path, { schema: fateSchema });
  try {
    const client = createClient<[typeof roots, {}]>({
      roots,
      mutations: {},
      types: [{ type: 'Note', fields: { title: 'scalar' } }],
      persistence: createPersistence({
        key: 'demo:traveller',
        storage: createNookStorage(db),
        online: () => online,
      }),
      transport: {
        async fetchById(_, ids) {
          if (!online) throw new Error('Offline cache miss. Run the online client first.');
          return Promise.all(
            ids.map(async (id) => {
              if (id !== '1') throw new Error('Unknown note');
              return { __typename: 'Note', ...(await rpc.note(id)) };
            }),
          );
        },
      },
    });
    const session = client.persistence!;
    try {
      await session.ready;
      await client.request(
        { note: { id: '1', view: noteView } },
        {
          mode: online ? 'network-only' : 'cache-first',
        },
      );
      await session.flush();
      return client.store.read(toEntityId('Note', '1'))?.title;
    } finally {
      session.dispose();
    }
  } finally {
    db.close();
  }
}
