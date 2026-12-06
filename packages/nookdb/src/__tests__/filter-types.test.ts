import { describe, expectTypeOf, it } from 'vitest';

import { s } from '../index.js';
import type { FieldOperators, Filter, QueryPlan } from '../index.js';

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- used only in type assertions
const schema = {
  users: s.collection({
    id: s.id(),
    name: s.string(),
    age: s.number().optional(),
    role: s.enum(['admin', 'user']),
    active: s.boolean(),
    joined: s.date(),
    tags: s.array(s.string()),
    scores: s.array(s.number()),
    nick: s.string().nullable(),
  }),
};

type User = (typeof schema)['users']['$type'];

describe('Filter<T>', () => {
  it('types plain values per field', () => {
    expectTypeOf<{ role: 'admin' }>().toMatchTypeOf<Filter<User>>();
    expectTypeOf<{ role: 'root' }>().not.toMatchTypeOf<Filter<User>>();
    expectTypeOf<{ age: string }>().not.toMatchTypeOf<Filter<User>>();
    expectTypeOf<{ nick: null }>().toMatchTypeOf<Filter<User>>();
    expectTypeOf<{ joined: Date }>().toMatchTypeOf<Filter<User>>();
  });

  it('offers $startsWith and string ranges only on strings', () => {
    expectTypeOf<FieldOperators<string>>().toHaveProperty('$startsWith');
    expectTypeOf<FieldOperators<string>>().toHaveProperty('$gt');
    expectTypeOf<FieldOperators<number>>().not.toHaveProperty('$startsWith');
    expectTypeOf<FieldOperators<boolean>>().not.toHaveProperty('$gt');
    expectTypeOf<{ name: { $startsWith: string; $lt: string } }>().toMatchTypeOf<Filter<User>>();
    expectTypeOf<{ joined: { $gte: Date; $lt: string } }>().toMatchTypeOf<Filter<User>>();
    expectTypeOf<{ age: { $startsWith: string } }>().not.toMatchTypeOf<Filter<User>>();
    expectTypeOf<{ age: { $gt: string } }>().not.toMatchTypeOf<Filter<User>>();
  });

  it('offers $contains / $all only on arrays, typed by the element', () => {
    expectTypeOf<FieldOperators<string[]>['$contains']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<FieldOperators<number[]>['$all']>().toEqualTypeOf<readonly number[] | undefined>();
    expectTypeOf<FieldOperators<string>>().not.toHaveProperty('$contains');
    expectTypeOf<{ tags: { $contains: string } }>().toMatchTypeOf<Filter<User>>();
    expectTypeOf<{ scores: { $all: number[] } }>().toMatchTypeOf<Filter<User>>();
    expectTypeOf<{ tags: { $contains: number } }>().not.toMatchTypeOf<Filter<User>>();
    expectTypeOf<{ name: { $contains: string } }>().not.toMatchTypeOf<Filter<User>>();
  });

  it('nests $or / $and recursively', () => {
    expectTypeOf<Filter<User>['$or']>().toEqualTypeOf<readonly Filter<User>[] | undefined>();
    expectTypeOf<{
      $or: [
        { role: 'admin' },
        { $and: [{ age: { $gte: number } }, { tags: { $contains: string } }] },
      ];
    }>().toMatchTypeOf<Filter<User>>();
    expectTypeOf<{ $or: [{ age: { $startsWith: string } }] }>().not.toMatchTypeOf<Filter<User>>();
  });

  it('types the explain() result', () => {
    expectTypeOf<QueryPlan['index']>().toEqualTypeOf<string | readonly string[] | null>();
    expectTypeOf<QueryPlan['kind']>().toEqualTypeOf<
      'id' | 'eq' | 'in' | 'range' | 'prefix' | 'ordered' | 'scan'
    >();
  });
});
