import { call } from '@orpc/server';
import { open } from 'nookdb';
import { createUserProcedure, users } from './procedure.js';

const db = await open(':memory:', { schema: { users } });
try {
  const createUser = createUserProcedure(db);
  const saved = await call(createUser, { id: 'u1', email: 'ali@example.com' });
  console.log(saved);
} finally {
  db.close();
}
