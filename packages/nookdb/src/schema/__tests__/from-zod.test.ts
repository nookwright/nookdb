import { describe, expect, expectTypeOf, it } from 'vitest';
import * as z from 'zod';
import * as zm from 'zod/mini';
import { z as z3 } from 'zod/v3';

import { NookSchemaError } from '../../errors.js';
import { s, toDescriptor } from '../s.js';
import type { DocOf } from '../s.js';
import type { StoredValue } from '../from.js';

/** The descriptor fields of one collection. */
function fieldsOf(coll: Parameters<typeof toDescriptor>[0][string]): unknown[] {
  const d = JSON.parse(toDescriptor({ c: coll })) as Record<string, { fields: unknown[] }>;
  return d['c']!.fields;
}

function docOf<C extends { readonly $type: unknown }>(_c: C): C['$type'] {
  return undefined as never;
}

/**
 * A schema output type as nookdb stores it: dates as ISO strings, and
 * optional keys without the explicit `| undefined` (a stored document
 * never holds `undefined`).
 */
type Stored<T> = {
  [K in keyof T as undefined extends T[K] ? never : K]: StoredValue<T[K]>;
} & {
  [K in keyof T as undefined extends T[K] ? K : never]?: StoredValue<Exclude<T[K], undefined>>;
} extends infer O
  ? { [K in keyof O]: O[K] }
  : never;

function expectThrows(fn: () => unknown, ...parts: string[]): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(NookSchemaError);
  for (const p of parts) expect((caught as Error).message).toContain(p);
}

// ── Zod 4 ─────────────────────────────────────────────────────────────────────

const User = z.object({
  id: z.string(),
  name: z.string().min(1).max(50),
  email: z.email(),
  handle: z.string().regex(/^[a-z0-9_]+$/),
  age: z.number().int().min(0).max(150).optional(),
  score: z.number().gte(0).lte(1),
  rank: z.int().gt(0).lt(11),
  active: z.boolean().default(true),
  role: z.enum(['admin', 'user']),
  plan: z.literal(['free', 'team']),
  status: z.union([z.literal('on'), z.literal('off')]),
  bio: z.string().nullable(),
  nick: z.string().nullish(),
  birthday: z.date().optional(),
  createdAt: z.iso.datetime(),
  tags: z.array(z.string().min(1)),
  scores: z.array(z.number().nullable()).default([]),
  grid: z.array(z.array(z.boolean())),
  label: z.string().or(z.null()),
});

const expectedUserFields = [
  { name: 'id', type: 'id' },
  { name: 'name', type: 'string', min: 1, max: 50 },
  { name: 'email', type: 'string', email: true },
  { name: 'handle', type: 'string', regex: '^[a-z0-9_]+$' },
  { name: 'age', type: 'number', optional: true, int: true, min: 0, max: 150 },
  { name: 'score', type: 'number', min: 0, max: 1 },
  { name: 'rank', type: 'number', int: true, min: 1, max: 10 },
  { name: 'active', type: 'boolean' },
  { name: 'role', type: 'enum', variants: ['admin', 'user'] },
  { name: 'plan', type: 'enum', variants: ['free', 'team'] },
  { name: 'status', type: 'enum', variants: ['on', 'off'] },
  { name: 'bio', type: 'string', nullable: true },
  { name: 'nick', type: 'string', optional: true, nullable: true },
  { name: 'birthday', type: 'date', optional: true },
  { name: 'createdAt', type: 'date' },
  { name: 'tags', type: 'array', items: { name: '__item__', type: 'string', min: 1 } },
  { name: 'scores', type: 'array', items: { name: '__item__', type: 'number', nullable: true } },
  {
    name: 'grid',
    type: 'array',
    items: { name: '__item__', type: 'array', items: { name: '__item__', type: 'boolean' } },
  },
  { name: 'label', type: 'string', nullable: true },
];

interface ExpectedUser {
  id: string;
  name: string;
  email: string;
  handle: string;
  score: number;
  rank: number;
  active: boolean;
  role: 'admin' | 'user';
  plan: 'free' | 'team';
  status: 'on' | 'off';
  bio: string | null;
  createdAt: string;
  tags: string[];
  scores: (number | null)[];
  grid: boolean[][];
  label: string | null;
  age?: number;
  nick?: string | null;
  birthday?: string;
}

describe('s.from(zod 4)', () => {
  const users = s.from(User).uniqueIndex('email').index(['role', 'createdAt']);

  it('maps every supported construct to the matching builder', () => {
    expect(fieldsOf(users)).toEqual(expectedUserFields);
  });

  it('chains indexes as usual', () => {
    const d = JSON.parse(toDescriptor({ users })) as Record<string, { indexes: unknown }>;
    expect(d['users']!.indexes).toEqual([
      { field: 'email', unique: true },
      { fields: ['role', 'createdAt'], unique: false },
    ]);
  });

  it('carries defaults (literal and function) into the collection', async () => {
    const r = await users['~standard'].validate({
      id: 'u1',
      name: 'Ada',
      email: 'ada@example.com',
      handle: 'ada',
      score: 0.5,
      rank: 3,
      role: 'admin',
      plan: 'free',
      status: 'on',
      bio: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      tags: [],
      grid: [],
      label: null,
    });
    expect(r.issues).toBeUndefined();
    expect(r).toMatchObject({ value: { active: true, scores: [] } });

    const stamped = s.from(z.object({ id: z.string(), at: z.date().default(() => new Date(0)) }));
    expect(await stamped['~standard'].validate({ id: 'x' })).toEqual({
      value: { id: 'x', at: '1970-01-01T00:00:00.000Z' },
    });
  });

  it('infers the document type from the schema output', () => {
    expectTypeOf(docOf(users)).toEqualTypeOf<ExpectedUser>();
    expectTypeOf(docOf(users)).toEqualTypeOf<Stored<z.infer<typeof User>>>();
    expectTypeOf<DocOf<(typeof users)['_fields']>>().toEqualTypeOf<ExpectedUser>();
  });

  it('accepts a strict object, readonly fields and an id under another key', () => {
    const c = s.from(z.strictObject({ key: z.uuid(), n: z.number().readonly() }), { id: 'key' });
    expect(fieldsOf(c)).toEqual([
      { name: 'key', type: 'id' },
      { name: 'n', type: 'number' },
    ]);
    expectTypeOf(docOf(c)).toEqualTypeOf<{ key: string; n: number }>();
  });

  it('a default outside .optional() makes the key required, as in Zod', () => {
    const c = s.from(z.object({ id: z.string(), a: z.string().optional().default('x') }));
    expect(fieldsOf(c)).toEqual([
      { name: 'id', type: 'id' },
      { name: 'a', type: 'string' },
    ]);
    expectTypeOf(docOf(c)).toEqualTypeOf<{ id: string; a: string }>();
  });

  it('maps integer formats and exclusive bounds on integers', () => {
    const c = s.from(
      z.object({
        id: z.string(),
        a: z.int32(),
        b: z.uint32(),
        c: z.number().int().positive(),
        d: z.number().multipleOf(1),
        e: z.number().int().gte(0.5).lte(9.5),
      }),
    );
    expect(fieldsOf(c)).toEqual([
      { name: 'id', type: 'id' },
      { name: 'a', type: 'number', int: true, min: -2147483648, max: 2147483647 },
      { name: 'b', type: 'number', int: true, min: 0, max: 4294967295 },
      { name: 'c', type: 'number', int: true, min: 1 },
      { name: 'd', type: 'number', int: true },
      { name: 'e', type: 'number', int: true, min: 1, max: 9 },
    ]);
  });

  it('maps string-valued TypeScript enums', () => {
    enum Color {
      Red = 'red',
      Blue = 'blue',
    }
    const c = s.from(z.object({ id: z.string(), color: z.enum(Color) }));
    expect(fieldsOf(c)[1]).toEqual({ name: 'color', type: 'enum', variants: ['red', 'blue'] });
  });

  it.each([
    [
      'a nested object',
      z.object({ id: z.string(), a: z.object({ b: z.string() }) }),
      'field "a"',
      'a nested object',
    ],
    [
      'a record',
      z.object({ id: z.string(), r: z.record(z.string(), z.string()) }),
      'field "r"',
      '"record"',
    ],
    [
      'a transform',
      z.object({ id: z.string(), t: z.string().transform((x) => x.length) }),
      'field "t"',
      'pipe or transform',
    ],
    [
      'a refinement',
      z.object({ id: z.string(), t: z.string().refine((x) => x !== '') }),
      'field "t"',
      'refinement',
    ],
    [
      '.trim()',
      z.object({ id: z.string(), t: z.string().trim() }),
      'field "t"',
      'transforming check',
    ],
    [
      'a union of non-literals',
      z.object({ id: z.string(), u: z.union([z.string(), z.number()]) }),
      'field "u"',
      'union of non-literal',
    ],
    [
      'a union of objects',
      z.object({
        id: z.string(),
        u: z.union([z.object({ a: z.string() }), z.object({ b: z.string() })]),
      }),
      'field "u"',
      'nested object',
    ],
    [
      'an exclusive bound on a float',
      z.object({ id: z.string(), n: z.number().gt(0) }),
      'field "n"',
      '.gt(0)',
    ],
    [
      'an array length check',
      z.object({ id: z.string(), a: z.array(z.string()).min(1) }),
      'field "a"',
      'array length',
    ],
    [
      'a regex flag',
      z.object({ id: z.string(), p: z.string().regex(/a/i) }),
      'field "p"',
      'flag "i"',
    ],
    [
      'a string format',
      z.object({ id: z.string(), u: z.uuid() }),
      'field "u"',
      'string format "uuid"',
    ],
    [
      'an optional array item',
      z.object({ id: z.string(), a: z.array(z.string().optional()) }),
      'field "a[]"',
      'optional array item',
    ],
    [
      'an object inside an array',
      z.object({ id: z.string(), a: z.array(z.object({})) }),
      'field "a[]"',
      'nested object',
    ],
    [
      'a number literal',
      z.object({ id: z.string(), l: z.literal(1) }),
      'field "l"',
      'non-string value 1',
    ],
    [
      'a numeric enum',
      z.object({ id: z.string(), e: z.enum({ A: 1 }) }),
      'field "e"',
      'non-string value 1',
    ],
    [
      'a date bound',
      z.object({ id: z.string(), d: z.date().min(new Date(0)) }),
      'field "d"',
      'check on a date',
    ],
    ['.catch()', z.object({ id: z.string(), c: z.string().catch('x') }), 'field "c"', '.catch()'],
    ['a tuple', z.object({ id: z.string(), t: z.tuple([z.string()]) }), 'field "t"', '"tuple"'],
    ['any', z.object({ id: z.string(), a: z.any() }), 'field "a"', '"any"'],
    [
      '.multipleOf(5)',
      z.object({ id: z.string(), m: z.number().multipleOf(5) }),
      'field "m"',
      '.multipleOf(5)',
    ],
    ['a loose object', z.looseObject({ id: z.string() }), 'the schema', 'unknown keys'],
    ['a missing id', z.object({ name: z.string() }), 'no "id" key'],
    ['a numeric id', z.object({ id: z.number() }), 'id field "id"', 'Zod type "number"'],
    ['a nullable id', z.object({ id: z.string().nullable() }), 'id field "id"', '"nullable"'],
    ['a non-object schema', z.string(), 'expected an object schema'],
  ] as [string, unknown, ...string[]][])('rejects %s', (_label, schema, ...parts) => {
    expectThrows(() => s.from(schema as never), ...parts);
  });

  it('rejects values that are not Zod or Valibot schemas', () => {
    expectThrows(
      () => s.from({ '~standard': { vendor: 'other' } }),
      'unsupported schema library "other"',
    );
    expectThrows(() => s.from(null as never), 'expected a Zod or Valibot object schema');
  });
});

describe('s.from(zod/mini)', () => {
  it('reads the same definitions as zod 4 classic', () => {
    const Mini = zm.object({
      id: zm.string(),
      name: zm.string().check(zm.minLength(2), zm.maxLength(8)),
      email: zm.optional(zm.email()),
      n: zm.int().check(zm.gte(1)),
      tags: zm._default(zm.array(zm.string()), []),
    });
    const c = s.from(Mini);
    expect(fieldsOf(c)).toEqual([
      { name: 'id', type: 'id' },
      { name: 'name', type: 'string', min: 2, max: 8 },
      { name: 'email', type: 'string', optional: true, email: true },
      { name: 'n', type: 'number', int: true, min: 1 },
      { name: 'tags', type: 'array', items: { name: '__item__', type: 'string' } },
    ]);
    expectTypeOf(docOf(c)).toEqualTypeOf<Stored<zm.infer<typeof Mini>>>();
    expectTypeOf(docOf(c)).toEqualTypeOf<{
      id: string;
      name: string;
      n: number;
      tags: string[];
      email?: string;
    }>();
  });
});

// ── Zod 3 ─────────────────────────────────────────────────────────────────────

const User3 = z3.object({
  id: z3.string(),
  name: z3.string().min(1).max(50),
  email: z3.string().email(),
  handle: z3.string().regex(/^[a-z0-9_]+$/),
  age: z3.number().int().min(0).max(150).optional(),
  score: z3.number().gte(0).lte(1),
  rank: z3.number().int().gt(0).lt(11),
  active: z3.boolean().default(true),
  role: z3.enum(['admin', 'user']),
  plan: z3.union([z3.literal('free'), z3.literal('team')]),
  status: z3.nativeEnum({ On: 'on', Off: 'off' } as const),
  bio: z3.string().nullable(),
  nick: z3.string().nullish(),
  birthday: z3.date().optional(),
  createdAt: z3.string().datetime(),
  tags: z3.array(z3.string().min(1)),
  scores: z3.array(z3.number().nullable()).default([]),
  grid: z3.array(z3.array(z3.boolean())),
  label: z3.union([z3.string(), z3.null()]),
});

describe('s.from(zod 3)', () => {
  const users = s.from(User3).uniqueIndex('email');

  it('maps every supported construct to the matching builder', () => {
    expect(fieldsOf(users)).toEqual(
      expectedUserFields.map((f) =>
        f.name === 'status' ? { name: 'status', type: 'enum', variants: ['on', 'off'] } : f,
      ),
    );
  });

  it('infers the document type from the schema output', () => {
    expectTypeOf(docOf(users)).toEqualTypeOf<ExpectedUser>();
    expectTypeOf(docOf(users)).toEqualTypeOf<Stored<z3.infer<typeof User3>>>();
  });

  it('carries defaults and brands', async () => {
    const c = s.from(
      z3.object({
        id: z3.string().brand<'Id'>(),
        n: z3
          .number()
          .default(() => 7)
          .readonly(),
      }),
    );
    expect(await c['~standard'].validate({ id: 'a' })).toEqual({ value: { id: 'a', n: 7 } });
  });

  it.each([
    [
      'a nested object',
      z3.object({ id: z3.string(), a: z3.object({}) }),
      'field "a"',
      'nested object',
    ],
    [
      'a refinement',
      z3.object({ id: z3.string(), a: z3.string().refine(() => true) }),
      'field "a"',
      'ZodEffects',
    ],
    [
      'a transform',
      z3.object({ id: z3.string(), a: z3.string().transform((x) => x) }),
      'field "a"',
      'ZodEffects',
    ],
    ['.trim()', z3.object({ id: z3.string(), a: z3.string().trim() }), 'field "a"', '.trim()'],
    ['.uuid()', z3.object({ id: z3.string(), a: z3.string().uuid() }), 'field "a"', '.uuid()'],
    [
      'a pipe',
      z3.object({ id: z3.string(), a: z3.string().pipe(z3.string()) }),
      'field "a"',
      'a pipe',
    ],
    [
      'an exclusive float bound',
      z3.object({ id: z3.string(), a: z3.number().lt(1) }),
      'field "a"',
      '.lt(1)',
    ],
    [
      '.multipleOf(2)',
      z3.object({ id: z3.string(), a: z3.number().multipleOf(2) }),
      'field "a"',
      '.multipleOf(2)',
    ],
    [
      'an array length',
      z3.object({ id: z3.string(), a: z3.array(z3.string()).nonempty() }),
      'field "a"',
      'array length',
    ],
    [
      'a record',
      z3.object({ id: z3.string(), a: z3.record(z3.string()) }),
      'field "a"',
      '"ZodRecord"',
    ],
    [
      '.catch()',
      z3.object({ id: z3.string(), a: z3.string().catch('x') }),
      'field "a"',
      '.catch()',
    ],
    [
      'a date bound',
      z3.object({ id: z3.string(), a: z3.date().min(new Date(0)) }),
      'field "a"',
      'check on a date',
    ],
    [
      'a numeric native enum',
      z3.object({ id: z3.string(), a: z3.nativeEnum({ A: 0, '0': 'A' } as const) }),
      'field "a"',
      'non-string value 0',
    ],
    ['.passthrough()', z3.object({ id: z3.string() }).passthrough(), 'unknown keys'],
    ['.catchall()', z3.object({ id: z3.string() }).catchall(z3.string()), '.catchall()'],
    ['a numeric id', z3.object({ id: z3.number() }), 'id field "id"', 'ZodNumber'],
  ] as [string, unknown, ...string[]][])('rejects %s', (_label, schema, ...parts) => {
    expectThrows(() => s.from(schema as never), ...parts);
  });
});
