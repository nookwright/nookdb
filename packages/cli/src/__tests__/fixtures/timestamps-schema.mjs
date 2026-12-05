// Fixture for the CLI tests of collections with `.timestamps()`.
import { s } from 'nookdb';

export const schema = {
  posts: s.collection({ id: s.id(), title: s.string() }).timestamps().index('updatedAt'),
};
