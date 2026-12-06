// Demo schema for trying nookdb Studio: `node demo/seed.mjs` writes demo/demo.db.
import { s } from 'nookdb';

export const schema = {
  users: s
    .collection({
      id: s.id(),
      name: s.string().min(1),
      email: s.string().email(),
      role: s.enum(['admin', 'editor', 'viewer']),
      age: s.number().int().min(0).optional(),
      bio: s.string().searchable().optional(),
    })
    .uniqueIndex('email')
    .index('role')
    .timestamps(),
  notes: s
    .collection({
      id: s.id(),
      authorId: s.ref('users', { onDelete: 'cascade' }),
      title: s.string().searchable(),
      body: s.string().searchable(),
      tags: s.array(s.string()),
      pinned: s.boolean(),
      stars: s.number().int().min(0),
    })
    .index(['authorId', 'pinned'])
    .index('stars')
    .timestamps(),
  todos: s
    .collection({
      id: s.id(),
      text: s.string().min(1),
      done: s.boolean(),
      due: s.date().optional(),
    })
    .index('done')
    .timestamps(),
};
