import { call, createProcedureClient, os, ValidationError } from '@orpc/server';
import { open } from 'nookdb';
import { expect, expectTypeOf, onTestFinished, test } from 'vitest';
import { createUserProcedure, users } from './procedure.js';

test('the caller may omit visits and receives the saved default', async () => {
  const db = await open(':memory:', { schema: { users } });
  onTestFinished(() => db.close());
  const createUser = createProcedureClient(createUserProcedure(db));
  type Input = Parameters<typeof createUser>[0];
  const input = { id: 'u1', email: 'ali@example.com' } satisfies Input;
  // @ts-expect-error visits must be numeric
  const badInput: Input = { ...input, visits: '0' };
  const result = await createUser(input);
  expectTypeOf(result.visits).toEqualTypeOf<number>();
  // @ts-expect-error the validated output always includes visits
  const incomplete: typeof result = input;
  expect(result).toEqual({ ...input, visits: 0 });
  expect(await db.users.findOne({ id: input.id })).toEqual(result);
});

test('an omitted ID is generated before the readback', async () => {
  const db = await open(':memory:', { schema: { users } });
  onTestFinished(() => db.close());
  const saved = await call(createUserProcedure(db), { email: 'ali@example.com', visits: 3 });
  expect(saved.id).toMatch(/.+/);
  expect(saved.visits).toBe(3);
  expect(await db.users.findOne({ id: saved.id })).toEqual(saved);
});

test.each([{ id: 'u1', email: 'bad' }, { id: 'u2' }])(
  'oRPC rejects %o before any write',
  async (input) => {
    const db = await open(':memory:', { schema: { users } });
    onTestFinished(() => db.close());
    const createUser = createUserProcedure(db);
    await expect(call(createUser, input)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      cause: expect.any(ValidationError),
    });
    expect(await db.users.count({})).toBe(0);
  },
);

test('oRPC validates handler output against the same collection', async () => {
  const broken = os.output(users).handler(() => ({ id: 'u1', email: 'bad', visits: 0 }));
  await expect(call(broken, undefined)).rejects.toMatchObject({
    code: 'INTERNAL_SERVER_ERROR',
    cause: expect.any(ValidationError),
  });
});
