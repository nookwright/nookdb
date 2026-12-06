import { s } from 'nookdb';

/** A schema covering every field type, refs, search, timestamps and indexes. */
export const schema = {
  users: s
    .collection({
      id: s.id(),
      name: s.string().min(1),
      email: s.string().email(),
      role: s.enum(['admin', 'user']),
      age: s.number().int().min(0).optional(),
      bio: s.string().searchable().optional(),
      tags: s.array(s.string()),
      code: s
        .string()
        .regex(/^[a-z]+\/\d+$/)
        .nullable(),
    })
    .uniqueIndex('email')
    .index('role')
    .timestamps(),
  posts: s
    .collection({
      id: s.id(),
      authorId: s.ref('users', { onDelete: 'cascade' }),
      title: s.string().searchable(),
      body: s.string().searchable(),
      published: s.boolean(),
      score: s.number().nullable(),
      at: s.date().optional(),
    })
    .index(['authorId', 'published']),
};

export type Schema = typeof schema;

export function user(n: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: `u${String(n).padStart(2, '0')}`,
    name: `User ${String(n)}`,
    email: `user${String(n)}@example.com`,
    role: n % 3 === 0 ? 'admin' : 'user',
    age: 20 + n,
    tags: ['t'],
    code: null,
    ...over,
  };
}

export function post(
  n: number,
  authorId: string,
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: `p${String(n).padStart(2, '0')}`,
    authorId,
    title: n % 2 === 0 ? `Local first notes ${String(n)}` : `Cloud sync ${String(n)}`,
    body: 'A body about databases',
    published: n % 2 === 0,
    score: n,
    ...over,
  };
}

/** Resolves once `check` passes, polling every 10 ms (fails after `ms`). */
export async function eventually(check: () => void | Promise<void>, ms = 3000): Promise<void> {
  const start = Date.now();
  for (;;) {
    try {
      await check();
      return;
    } catch (err) {
      if (Date.now() - start > ms) throw err;
      await new Promise((r) => setTimeout(r, 10));
    }
  }
}
