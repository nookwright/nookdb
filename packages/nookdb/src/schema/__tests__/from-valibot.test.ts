import { describe, expect, expectTypeOf, it } from 'vitest';
import * as v from 'valibot';

import { NookSchemaError } from '../../errors.js';
import { s, toDescriptor } from '../s.js';
import type { StoredValue } from '../from.js';

function fieldsOf(coll: Parameters<typeof toDescriptor>[0][string]): unknown[] {
  const d = JSON.parse(toDescriptor({ c: coll })) as Record<string, { fields: unknown[] }>;
  return d['c']!.fields;
}

function docOf<C extends { readonly $type: unknown }>(_c: C): C['$type'] {
  return undefined as never;
}

/** Output type as stored: dates as strings, optional keys without `| undefined`. */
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

const User = v.object({
  id: v.string(),
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(50), v.title('Name')),
  email: v.pipe(v.string(), v.email()),
  handle: v.pipe(v.string(), v.regex(/^[a-z0-9_]+$/)),
  age: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(150))),
  score: v.pipe(v.number(), v.minValue(0), v.maxValue(1)),
  rank: v.pipe(v.number(), v.integer(), v.gtValue(0), v.ltValue(11)),
  active: v.optional(v.boolean(), true),
  role: v.picklist(['admin', 'user']),
  plan: v.union([v.literal('free'), v.literal('team')]),
  status: v.enum({ On: 'on', Off: 'off' } as const),
  bio: v.nullable(v.string()),
  nick: v.nullish(v.string()),
  birthday: v.optional(v.date()),
  createdAt: v.pipe(v.string(), v.isoTimestamp()),
  tags: v.array(v.pipe(v.string(), v.nonEmpty())),
  scores: v.optional(v.array(v.nullable(v.number())), () => []),
  grid: v.array(v.array(v.boolean())),
  label: v.union([v.string(), v.null()]),
  code: v.pipe(v.pipe(v.string(), v.length(3)), v.brand('Code')),
});

describe('s.from(valibot)', () => {
  const users = s.from(User).uniqueIndex('email');

  it('maps every supported construct to the matching builder', () => {
    expect(fieldsOf(users)).toEqual([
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
      {
        name: 'scores',
        type: 'array',
        items: { name: '__item__', type: 'number', nullable: true },
      },
      {
        name: 'grid',
        type: 'array',
        items: { name: '__item__', type: 'array', items: { name: '__item__', type: 'boolean' } },
      },
      { name: 'label', type: 'string', nullable: true },
      { name: 'code', type: 'string', min: 3, max: 3 },
    ]);
  });

  it('carries defaults (literal and function)', async () => {
    const c = s.from(
      v.object({
        id: v.string(),
        on: v.optional(v.boolean(), false),
        at: v.optional(v.date(), () => new Date(0)),
      }),
    );
    expect(await c['~standard'].validate({ id: 'x' })).toEqual({
      value: { id: 'x', on: false, at: '1970-01-01T00:00:00.000Z' },
    });
    expectTypeOf(docOf(c)).toEqualTypeOf<{ id: string; on: boolean; at: string }>();
  });

  it('infers the document type from the schema output', () => {
    expectTypeOf(docOf(users)).toEqualTypeOf<Stored<v.InferOutput<typeof User>>>();
    expectTypeOf(docOf(users)).toMatchTypeOf<{
      id: string;
      role: 'admin' | 'user';
      plan: 'free' | 'team';
      bio: string | null;
      createdAt: string;
      scores: (number | null)[];
      active: boolean;
      nick?: string | null;
      birthday?: string;
    }>();
  });

  it('accepts a strict object and an optional id under another key', () => {
    const c = s.from(v.strictObject({ key: v.optional(v.pipe(v.string(), v.uuid())) }), {
      id: 'key',
    });
    expect(fieldsOf(c)).toEqual([{ name: 'key', type: 'id' }]);
    expectTypeOf(docOf(c)).toEqualTypeOf<{ key?: string }>();
  });

  it.each([
    [
      'a nested object',
      v.object({ id: v.string(), a: v.object({}) }),
      'field "a"',
      'nested object',
    ],
    [
      'a record',
      v.object({ id: v.string(), a: v.record(v.string(), v.string()) }),
      'field "a"',
      'Valibot type "record"',
    ],
    [
      'a transformation',
      v.object({ id: v.string(), a: v.pipe(v.string(), v.trim()) }),
      'field "a"',
      'transformation "trim"',
    ],
    [
      'v.transform',
      v.object({
        id: v.string(),
        a: v.pipe(
          v.string(),
          v.transform((x) => x.length),
        ),
      }),
      'field "a"',
      'transformation "transform"',
    ],
    [
      'a custom check',
      v.object({
        id: v.string(),
        a: v.pipe(
          v.string(),
          v.check((x) => x !== ''),
        ),
      }),
      'field "a"',
      'custom check',
    ],
    [
      'an unsupported action',
      v.object({ id: v.string(), a: v.pipe(v.string(), v.url()) }),
      'field "a"',
      'action "url"',
    ],
    [
      'a union of non-literals',
      v.object({ id: v.string(), a: v.union([v.string(), v.number()]) }),
      'field "a"',
      'union of non-literal',
    ],
    [
      'an exclusive bound on a float',
      v.object({ id: v.string(), a: v.pipe(v.number(), v.gtValue(0)) }),
      'field "a"',
      'v.gtValue(0)',
    ],
    [
      'an array length check',
      v.object({ id: v.string(), a: v.pipe(v.array(v.string()), v.minLength(1)) }),
      'field "a"',
      'array length',
    ],
    [
      'a default on nullable',
      v.object({ id: v.string(), a: v.nullable(v.string(), 'x') }),
      'field "a"',
      'default on v.nullable()',
    ],
    [
      'a number literal',
      v.object({ id: v.string(), a: v.literal(1) }),
      'field "a"',
      'non-string value 1',
    ],
    [
      'an optional array item',
      v.object({ id: v.string(), a: v.array(v.optional(v.string())) }),
      'field "a[]"',
      'optional array item',
    ],
    [
      'a regex flag',
      v.object({ id: v.string(), a: v.pipe(v.string(), v.regex(/a/m)) }),
      'field "a"',
      'flag "m"',
    ],
    [
      'a date check',
      v.object({ id: v.string(), a: v.pipe(v.date(), v.minValue(new Date(0))) }),
      'field "a"',
      'action "min_value"',
    ],
    ['a loose object', v.looseObject({ id: v.string() }), 'unknown keys'],
    ['an object with rest', v.objectWithRest({ id: v.string() }, v.string()), 'unknown keys'],
    ['a missing id', v.object({ name: v.string() }), 'no "id" key'],
    ['a numeric id', v.object({ id: v.number() }), 'id field "id"', 'Valibot type "number"'],
    ['a non-object schema', v.string(), 'expected an object schema'],
  ] as [string, unknown, ...string[]][])('rejects %s', (_label, schema, ...parts) => {
    expectThrows(() => s.from(schema as never), ...parts);
  });
});
