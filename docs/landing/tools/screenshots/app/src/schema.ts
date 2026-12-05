import { s } from 'nookdb/schema';

export const schema = {
  todos: s
    .collection({
      id: s.id(),
      title: s.string(),
      done: s.boolean().default(false),
      createdAt: s.date().default(() => new Date()),
    })
    .index('done'),
};
