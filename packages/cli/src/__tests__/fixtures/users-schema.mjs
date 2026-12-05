// Fixture for the `export` / `import` CLI tests: a schema module as an app
// would ship it, covering every field type, optional and nullable fields,
// a default, a unique index and a custom id field.
import { s } from 'nookdb';

export const schema = {
  users: s
    .collection({
      id: s.id(),
      name: s.string(),
      email: s.string().email(),
      age: s.number().int().optional(),
      score: s.number().nullable(),
      active: s.boolean(),
      role: s.enum(['admin', 'user']),
      joined: s.date(),
      lastSeen: s.date().optional(),
      nick: s.string().nullable(),
      tags: s.array(s.string()),
      ratings: s.array(s.number()),
    })
    .uniqueIndex('email'),
  notes: s.collection({
    key: s.id(),
    body: s.string(),
    done: s.boolean().default(false),
  }),
};
