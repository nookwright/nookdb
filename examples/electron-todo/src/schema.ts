import { s } from 'nookdb/schema';

export const schema = {
  todos: s
    .collection({
      id: s.id(),
      title: s.string().min(1).max(200),
      done: s.boolean().default(false),
      createdAt: s.date().default(() => new Date()),
    })
    .index('done'),
};
