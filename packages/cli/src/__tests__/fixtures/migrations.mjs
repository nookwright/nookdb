// Fixture for the `migrate` CLI tests: a migrations module as an app would
// ship it, exporting its schema and migration list.
import { s } from 'nookdb';

export const schema = {
  notes: s.collection({ id: s.id(), title: s.string(), pinned: s.boolean().optional() }),
};

export const migrations = [
  {
    version: 1,
    name: 'welcome-note',
    up: async (tx) => {
      await tx.notes.insert({ id: 'welcome', title: 'Welcome' });
    },
  },
  {
    version: 2,
    name: 'pin-welcome',
    up: async (tx) => {
      await tx.notes.update({ id: 'welcome' }, { $set: { pinned: true } });
    },
  },
];
