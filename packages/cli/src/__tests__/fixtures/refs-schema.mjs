// Fixture for the import tests with references: posts reference users.
import { s } from 'nookdb';

export const schema = {
  users: s.collection({ id: s.id(), name: s.string() }),
  posts: s.collection({
    id: s.id(),
    title: s.string(),
    authorId: s.ref('users'),
  }),
};
