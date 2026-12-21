import { os } from '@orpc/server';
import type { SchemaDatabase } from 'nookdb';
import { s } from 'nookdb/schema';

export const users = s.collection({
  id: s.id(),
  email: s.string().email(),
  visits: s.number().int().default(0),
});

export function createUserProcedure(db: SchemaDatabase<{ users: typeof users }>) {
  return os
    .input(users)
    .output(users)
    .handler(async ({ input }) => {
      await db.users.insert(input);
      const saved = await db.users.findOne({ id: input.id });
      if (!saved) throw new Error('Could not read back the inserted user');
      return saved;
    });
}
