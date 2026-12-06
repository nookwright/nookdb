// Fixture for the export/import tests with an attachment field.
import { s } from 'nookdb';

export const schema = {
  docs: s.collection({
    id: s.id(),
    title: s.string(),
    file: s.attachment().nullable().optional(),
  }),
};
