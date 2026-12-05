import { schema } from './migrations.mjs';

export { schema };
export const migrations = [
  {
    version: 1,
    up: async () => {
      throw new Error('nope');
    },
  },
];
