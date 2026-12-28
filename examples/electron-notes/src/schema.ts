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
  // One record per start, so an update that lost data would show.
  launches: s
    .collection({
      id: s.id(),
      version: s.string(),
      openedAt: s.date().default(() => new Date()),
    })
    .index('openedAt'),
};
