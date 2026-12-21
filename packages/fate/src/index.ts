import type { PersistenceStorage } from '@nkzw/fate/persistence';
import { s, type SchemaDatabase } from 'nookdb/schema';

type FateFields = Record<'id', ReturnType<typeof s.id>> &
  Record<'json', ReturnType<typeof s.string>>;
export const fateSchema: { fate: ReturnType<typeof s.collection<FateFields>> } = {
  fate: s.collection({ id: s.id(), json: s.string() }),
};

// Fixed-width UTF-16 code units preserve JS ordering and prefixes in UTF-8.
// The marker makes even the empty key a valid, nonempty document ID.
function encode(key: string): string {
  let id = 'k';
  for (let i = 0; i < key.length; i++) {
    id += key.charCodeAt(i).toString(16).padStart(4, '0');
  }
  return id;
}

function decode(id: string): string {
  let key = '';
  for (let i = 1; i < id.length; i += 4) {
    key += String.fromCharCode(Number.parseInt(id.slice(i, i + 4), 16));
  }
  return key;
}

// NookDB rejects overlapping transactions on one handle. Keep that queue
// independent of named locks, whose callbacks may themselves write batches.
const tails = new Map<string | object, Promise<void>>();

async function enqueue<T>(key: string | object, run: () => Promise<T>): Promise<T> {
  const result = (tails.get(key) ?? Promise.resolve()).then(run);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  tails.set(key, tail);
  try {
    return await result;
  } finally {
    if (tails.get(key) === tail) tails.delete(key);
  }
}

export function createNookStorage(
  db: Pick<SchemaDatabase<typeof fateSchema>, 'fate' | 'transaction'>,
): PersistenceStorage {
  return {
    async read(key) {
      const row = await db.fate.findOne({ id: encode(key) });
      return row === null ? undefined : (JSON.parse(row.json) as unknown);
    },
    async scan(prefix, after, limit = 64) {
      if (limit <= 0) return [];
      const id = {
        $startsWith: encode(prefix),
        ...(after === undefined ? {} : { $gt: encode(after) }),
      };
      const rows = await db.fate.find({ id }, { sort: { id: 'asc' }, limit });
      return rows.map((row) => ({ key: decode(row.id), value: JSON.parse(row.json) as unknown }));
    },
    async writeBatch(entries) {
      if (!entries.length) return;
      const batch = new Map(entries);
      await enqueue(db, () =>
        db.transaction(
          async (tx) => {
            for (const [key, value] of batch) {
              const id = encode(key);
              if (value === undefined) {
                await tx.fate.delete({ id });
              } else {
                const json = JSON.stringify(value);
                if (json === undefined) throw new TypeError('Expected a JSON value');
                await tx.fate.upsert({ id, json });
              }
            }
          },
          { undoable: false },
        ),
      );
    },
    async exclusive<T>(key: string, run: () => Promise<T>): Promise<T> {
      const locks = globalThis.navigator?.locks;
      return locks ? locks.request('nookdb:fate:' + key, run) : enqueue(key, run);
    },
  };
}
