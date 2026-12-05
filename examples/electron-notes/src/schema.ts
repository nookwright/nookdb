import { s } from 'nookdb/schema';

export const schema = {
  notes: s
    .collection({
      id: s.id(),
      title: s.string().searchable(),
      body: s.string().searchable().default(''),
      tags: s
        .array(s.string())
        .searchable()
        .default(() => []),
      updatedAt: s.date().default(() => new Date()),
    })
    .index('updatedAt'),
};
