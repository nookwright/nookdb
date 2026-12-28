import { describe, expect, expectTypeOf, it, vi } from 'vitest';

import { s } from '../s.js';
import type { DocOf } from '../s.js';
import type { StandardSchemaV1 } from '../standard-schema.js';

/**
 * A generic Standard Schema consumer, written against the spec only (as a
 * form library or a renderer-side validator would be). It knows nothing
 * about nookdb.
 */
async function validate<T extends StandardSchemaV1>(
  schema: T,
  value: unknown,
): Promise<
  | { ok: true; value: StandardSchemaV1.InferOutput<T> }
  | { ok: false; errors: Record<string, string> }
> {
  const result = await schema['~standard'].validate(value);
  if (result.issues === undefined) return { ok: true, value: result.value };
  const errors: Record<string, string> = {};
  for (const issue of result.issues) {
    const key = (issue.path ?? [])
      .map((p) => (typeof p === 'object' ? String(p.key) : String(p)))
      .join('.');
    errors[key] ??= issue.message;
  }
  return { ok: false, errors };
}

const todos = s
  .collection({
    id: s.id(),
    title: s.string().min(1).max(10),
    done: s.boolean().default(false),
    priority: s.enum(['low', 'high']).optional(),
    due: s.date().nullable().optional(),
    tags: s.array(s.string()).default(() => []),
  })
  .index('done');

type Todo = DocOf<(typeof todos)['_fields']>;

describe('collection ~standard', () => {
  it('reports version 1 and the nookdb vendor', () => {
    const std = todos['~standard'];
    expect(std.version).toBe(1);
    expect(std.vendor).toBe('nookdb');
    expect(typeof std.validate).toBe('function');
    expect('~standard' in todos).toBe(true);
    expect(todos['~standard']).toBe(std);
  });

  it('returns the document insert would store', async () => {
    const result = await todos['~standard'].validate({
      title: 'Write',
      due: new Date('2026-03-04T05:06:07.000Z'),
    });
    expect(result.issues).toBeUndefined();
    const value = (result as StandardSchemaV1.SuccessResult<Todo>).value;
    expect(value).toMatchObject({
      title: 'Write',
      done: false,
      tags: [],
      due: '2026-03-04T05:06:07.000Z',
    });
    expect(value.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('keeps a supplied id and does not mutate the input', async () => {
    const input = { id: 't1', title: 'x' };
    const result = await todos['~standard'].validate(input);
    expect(result).toEqual({ value: { id: 't1', title: 'x', done: false, tags: [] } });
    expect(input).toEqual({ id: 't1', title: 'x' });
  });

  it('reports every issue with its path', async () => {
    const result = await todos['~standard'].validate({
      title: '',
      done: 'no',
      priority: 'urgent',
      tags: ['ok', 3],
      color: 'red',
    });
    expect(result.issues).toEqual([
      { message: 'Unknown field "color"', path: ['color'] },
      { message: 'Must be between 1 and 10 characters long', path: ['title'] },
      { message: 'Expected a boolean', path: ['done'] },
      { message: 'Expected one of "low", "high"', path: ['priority'] },
      { message: 'Expected a string', path: ['tags', 1] },
    ]);
  });

  it('reports a missing required field and a non-nullable null', async () => {
    const result = await todos['~standard'].validate({ done: null });
    expect(result.issues).toEqual([
      { message: 'Required', path: ['title'] },
      { message: 'Must not be null', path: ['done'] },
    ]);
  });

  it('rejects values that are not documents', async () => {
    for (const value of [null, undefined, 'x', 1, [], [{}]]) {
      const result = await todos['~standard'].validate(value);
      expect(result.issues).toEqual([{ message: 'Expected a document object', path: [] }]);
    }
  });

  it('reports an invalid Date instead of throwing', async () => {
    const result = await todos['~standard'].validate({ title: 'x', due: new Date(Number.NaN) });
    expect(result.issues).toEqual([{ message: 'Invalid date', path: ['due'] }]);
  });

  it('messages cover the other rules', async () => {
    const c = s.collection({
      id: s.id(),
      n: s.number().int().min(1).optional(),
      m: s.number().max(5).optional(),
      r: s.number().min(1).max(2).optional(),
      e: s.string().email().optional(),
      p: s.string().regex(/^a+$/).optional(),
      x: s.string().min(3).max(3).optional(),
      lo: s.string().min(3).optional(),
      hi: s.string().max(1).optional(),
      d: s.date().optional(),
      a: s.array(s.number()).optional(),
    });
    const result = await c['~standard'].validate({
      id: 'a\u0000',
      n: 0.5,
      m: 6,
      r: 3,
      e: 'x',
      p: 'b',
      x: 'ab',
      lo: 'a',
      hi: 'ab',
      d: 1,
      a: {},
    });
    expect(result.issues?.map((i) => [i.path?.[0], i.message])).toEqual([
      ['id', 'Must not contain a NUL character'],
      ['n', 'Expected an integer'],
      ['n', 'Must be at least 1'],
      ['m', 'Must be at most 5'],
      ['r', 'Must be between 1 and 2'],
      ['e', 'Must be an email address'],
      ['p', 'Must match the pattern /^a+$/'],
      ['x', 'Must be exactly 3 characters long'],
      ['lo', 'Must be at least 3 characters long'],
      ['hi', 'Must be at most 1 characters long'],
      ['d', 'Expected an ISO-8601 date string or a Date'],
      ['a', 'Expected an array'],
    ]);
  });

  it('carries the input and output types', () => {
    type Std = (typeof todos)['~standard'];
    expectTypeOf<StandardSchemaV1.InferOutput<{ '~standard': Std }>>().toEqualTypeOf<Todo>();
    expectTypeOf<StandardSchemaV1.InferInput<{ '~standard': Std }>>().toEqualTypeOf<
      Partial<Todo>
    >();
    expectTypeOf<Todo>().toEqualTypeOf<{
      id: string;
      title: string;
      done: boolean;
      tags: string[];
      priority?: 'low' | 'high';
      due?: string | null;
    }>();
  });
});

describe('field ~standard', () => {
  it('validates one value with the same rules', async () => {
    const title = s.string().min(2);
    expect(await title['~standard'].validate('ok')).toEqual({ value: 'ok' });
    expect(await title['~standard'].validate('o')).toEqual({
      issues: [{ message: 'Must be at least 2 characters long', path: [] }],
    });
    expect(await title['~standard'].validate(undefined)).toEqual({
      issues: [{ message: 'Required', path: [] }],
    });
  });

  it('fills defaults, accepts absent optionals, converts dates', async () => {
    expect(await s.boolean().default(true)['~standard'].validate(undefined)).toEqual({
      value: true,
    });
    expect(await s.number().optional()['~standard'].validate(undefined)).toEqual({
      value: undefined,
    });
    expect(await s.date()['~standard'].validate(new Date(0))).toEqual({
      value: '1970-01-01T00:00:00.000Z',
    });
    expect(await s.array(s.date())['~standard'].validate([new Date(0)])).toEqual({
      value: ['1970-01-01T00:00:00.000Z'],
    });
    const id = await s.id()['~standard'].validate(undefined);
    expect(typeof (id as { value: unknown }).value).toBe('string');
  });

  it('reports gaps at their nested index even when other items need date conversion', async () => {
    const dates = [new Date(0)];
    dates.length = 2;
    const field = s.array(s.array(s.date().nullable()));
    const result = await field['~standard'].validate([[], dates]);
    expect(result.issues).toEqual([{ path: [1, 1], message: 'Array items must not be undefined' }]);
    expect(Object.hasOwn(dates, 1)).toBe(false);
    expect(await field['~standard'].validate([[new Date(0), null]])).toEqual({
      value: [[new Date(0).toISOString(), null]],
    });
  });

  it('does not read inherited entries or visit items beyond a gap', async () => {
    const dates = [new Date(0)];
    Object.setPrototypeOf(dates, [new Date(0), new Date(1)]);
    const read = vi.fn(() => new Date(2));
    Object.defineProperty(dates, 2, { get: read });

    const result = await s.array(s.date())['~standard'].validate(dates);
    expect(result.issues?.[0]?.path).toEqual([1]);
    expect(read).not.toHaveBeenCalled();
  });

  it('checks missing slots in array defaults', async () => {
    const tags = s.array(s.string()).default(() => new Array<string>(2));
    const result = await s.collection({ id: s.id(), tags })['~standard'].validate({});
    expect(result.issues?.[0]?.path).toEqual(['tags', 0]);
  });

  it('paths inside arrays are relative to the field', async () => {
    const r = await s.array(s.array(s.enum(['a'])))['~standard'].validate([['a'], ['b']]);
    expect(r.issues?.[0]?.path).toEqual([1, 0]);
  });

  it('types follow optional / nullable', () => {
    expectTypeOf<
      StandardSchemaV1.InferOutput<ReturnType<typeof s.string>>
    >().toEqualTypeOf<string>();
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- used only in type assertions
    const f = s.number().nullable().optional();
    expectTypeOf<StandardSchemaV1.InferOutput<typeof f>>().toEqualTypeOf<
      number | null | undefined
    >();
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- used only in type assertions
    const e = s.enum(['a', 'b']);
    expectTypeOf<StandardSchemaV1.InferOutput<typeof e>>().toEqualTypeOf<'a' | 'b'>();
  });
});

describe('passing nookdb schemas to a Standard Schema consumer', () => {
  it('validates a form value against a collection', async () => {
    const ok = await validate(todos, { title: 'Ship', priority: 'high' });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expectTypeOf(ok.value).toEqualTypeOf<Todo>();
      expect(ok.value.priority).toBe('high');
    }

    const bad = await validate(todos, { title: 'A title that is too long', priority: 'x' });
    expect(bad).toEqual({
      ok: false,
      errors: {
        title: 'Must be between 1 and 10 characters long',
        priority: 'Expected one of "low", "high"',
      },
    });
  });

  it('validates a single input against a field', async () => {
    expect(await validate(todos._fields.title, '')).toEqual({
      ok: false,
      errors: { '': 'Must be between 1 and 10 characters long' },
    });
  });
});
