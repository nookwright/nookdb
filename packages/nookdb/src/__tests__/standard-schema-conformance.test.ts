/**
 * The `~standard` validator must accept exactly what the core accepts.
 *
 * Every document of the corpus goes through `collection['~standard']`
 * and through a real `insert`; both must agree on accept / reject, and for
 * an accepted document the stored document must equal the validator's
 * output.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { open } from '../index.js';
import type { SchemaDatabase } from '../database.js';
import { s } from '../schema/s.js';

const schema = {
  items: s.collection({
    id: s.id(),
    name: s.string().min(2).max(5),
    email: s.string().email().optional(),
    code: s
      .string()
      .regex(/^[A-Z]{3}-\d+$/)
      .optional(),
    note: s.string().nullable().optional(),
    count: s.number().int().min(0).max(100),
    ratio: s.number().min(-1).max(1).optional(),
    done: s.boolean().default(false),
    role: s.enum(['admin', 'user']),
    at: s.date().optional(),
    tags: s.array(s.string().min(1)).optional(),
    scores: s.array(s.number().int().nullable()).optional(),
    matrix: s.array(s.array(s.enum(['x', 'o']))).optional(),
    level: s.number().default(() => 3),
  }),
};

const base = { name: 'abc', count: 1, role: 'user' };

/** [label, document]; ids are added per case so inserts never collide. */
const corpus: [string, Record<string, unknown>][] = [
  // accepted
  ['minimal', { ...base }],
  [
    'every field',
    {
      ...base,
      email: 'a@b.c',
      code: 'ABC-12',
      note: 'n',
      ratio: 0.5,
      done: true,
      at: '2026-01-01T00:00:00.000Z',
      tags: ['a'],
      scores: [1, null],
      matrix: [['x', 'o'], []],
      level: 7,
    },
  ],
  ['name at min length', { ...base, name: 'ab' }],
  ['name at max length', { ...base, name: 'abcde' }],
  ['astral chars count as one', { ...base, name: '😀😀😀😀😀' }],
  ['combining marks count per code point', { ...base, name: 'éé' }],
  ['count at bounds 0', { ...base, count: 0 }],
  ['count at bounds 100', { ...base, count: 100 }],
  ['integral float is an integer', { ...base, count: 5.0 }],
  ['ratio negative bound', { ...base, ratio: -1 }],
  ['note null', { ...base, note: null }],
  ['email minimal', { ...base, email: '@' }],
  ['regex matches anywhere-anchored', { ...base, code: 'XYZ-0' }],
  ['Date for a date field', { ...base, at: new Date('2026-02-03T04:05:06.000Z') }],
  ['Date for a string field', { ...base, name: new Date(0) }],
  ['date field any string', { ...base, at: 'not a date' }],
  ['undefined optional key', { ...base, email: undefined }],
  ['empty arrays', { ...base, tags: [], scores: [], matrix: [] }],
  ['nullable array item', { ...base, scores: [null, null] }],
  ['explicit id', { ...base, id: 'my-own-id' }],
  ['explicit default value', { ...base, done: false, level: 0 }],
  // rejected
  ['missing required name', { count: 1, role: 'user' }],
  ['missing required role', { name: 'abc', count: 1 }],
  ['name too short', { ...base, name: 'a' }],
  ['name too long', { ...base, name: 'abcdef' }],
  ['astral name too long', { ...base, name: '😀😀😀😀😀😀' }],
  ['name not a string', { ...base, name: 12 }],
  ['name null', { ...base, name: null }],
  ['count not an integer', { ...base, count: 1.5 }],
  ['count below min', { ...base, count: -1 }],
  ['count above max', { ...base, count: 101 }],
  ['count as string', { ...base, count: '1' }],
  ['ratio above max', { ...base, ratio: 1.01 }],
  ['done not boolean', { ...base, done: 'yes' }],
  ['done null', { ...base, done: null }],
  ['role not a variant', { ...base, role: 'root' }],
  ['role wrong case', { ...base, role: 'Admin' }],
  ['email without @', { ...base, email: 'nope' }],
  ['email null (not nullable)', { ...base, email: null }],
  ['regex mismatch', { ...base, code: 'abc-12' }],
  ['regex partial', { ...base, code: 'ABC-' }],
  ['at not a string', { ...base, at: 5 }],
  ['tags not an array', { ...base, tags: 'a' }],
  ['tags item too short', { ...base, tags: ['ok', ''] }],
  ['tags item null (not nullable)', { ...base, tags: [null] }],
  ['tags array hole', { ...base, tags: new Array<string>(1) }],
  ['scores item not an integer', { ...base, scores: [1.5] }],
  ['matrix inner not an array', { ...base, matrix: ['x'] }],
  ['matrix inner bad variant', { ...base, matrix: [['x', 'q']] }],
  ['matrix inner array hole', { ...base, matrix: [['x'], new Array<string>(1)] }],
  ['unknown field', { ...base, extra: 1 }],
  ['nested object for a string', { ...base, name: { a: 1 } }],
  ['array for a number', { ...base, count: [1] }],
  ['id not a string', { ...base, id: 42 }],
  ['id null', { ...base, id: null }],
  ['id with a NUL byte', { ...base, id: 'a\u0000b' }],
  ['undefined required key', { ...base, name: undefined }],
  ['undefined key with a default is not filled', { ...base, level: undefined }],
  ['lone surrogate in a string', { ...base, name: 'ab\uD800' }],
];

let dir: string;
let db: SchemaDatabase<typeof schema>;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'nookdb-std-conf-'));
  db = await open(join(dir, 'app.db'), { schema });
});

afterAll(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('~standard validation matches the core', () => {
  it('has a corpus with both outcomes', () => {
    expect(corpus.length).toBeGreaterThanOrEqual(50);
  });

  it.each(corpus.map(([label, doc], i) => [label, doc, i] as const))(
    '%s',
    async (_label, doc, i) => {
      const input = 'id' in doc ? doc : { id: `doc-${String(i)}`, ...doc };
      const result = await schema.items['~standard'].validate(input);

      let stored: unknown;
      let insertError: unknown;
      try {
        await db.items.insert(input);
        stored = await db.items.findOne({ id: (input as { id: string }).id });
      } catch (err) {
        insertError = err;
      }

      if (result.issues === undefined) {
        expect(insertError, 'validator accepted, insert rejected').toBeUndefined();
        expect(stored).toEqual(result.value);
      } else {
        expect(
          insertError,
          `validator rejected (${result.issues[0]?.message ?? ''}), insert accepted`,
        ).toBeDefined();
        expect(result.issues.length).toBeGreaterThan(0);
      }
    },
  );

  it('a generated id passes through: the stored document equals the output', async () => {
    const result = await schema.items['~standard'].validate({ ...base });
    if (result.issues) throw new Error('unexpected issues');
    await db.items.insert(result.value);
    expect(await db.items.findOne({ id: result.value.id })).toEqual(result.value);
  });
});

describe('inputs JSON would silently turn into null', () => {
  // The validator is deliberately stricter than the wire here: these are
  // the only inputs `insert` accepts that the validator rejects.
  it('rejects NaN and Infinity, which insert stores as null in a nullable slot', async () => {
    const doc = { id: 'nan', ...base, scores: [Number.NaN] };
    const result = await schema.items['~standard'].validate(doc);
    expect(result.issues?.[0]).toMatchObject({
      message: 'Must be a finite number',
      path: ['scores', 0],
    });
    await db.items.insert(doc as never);
    expect((await db.items.findOne({ id: 'nan' }))?.scores).toEqual([null]);
  });

  it.each([
    { id: 'undefined-item', scores: [undefined] },
    { id: 'array-hole', scores: new Array<number>(1) },
  ])('rejects $id, which insert stores as null', async ({ id, scores }) => {
    const doc = { id, ...base, scores };
    const result = await schema.items['~standard'].validate(doc);
    await db.items.insert(doc as never);
    expect((await db.items.findOne({ id }))?.scores).toEqual([null]);
    expect(result.issues?.[0]?.path).toEqual(['scores', 0]);
  });
});

describe('collections with .timestamps()', () => {
  const stamped = {
    posts: s.collection({ id: s.id(), title: s.string() }).timestamps(),
    notes: s.collection({ id: s.id() }).timestamps({ createdAt: 'created', updatedAt: false }),
  };
  let sdir: string;
  let sdb: SchemaDatabase<typeof stamped>;

  beforeAll(async () => {
    sdir = mkdtempSync(join(tmpdir(), 'nookdb-std-ts-'));
    sdb = await open(join(sdir, 'app.db'), { schema: stamped });
  });

  afterAll(() => {
    sdb.close();
    rmSync(sdir, { recursive: true, force: true });
  });

  it('fills absent timestamp fields with one shared time, as insert does', async () => {
    const result = await stamped.posts['~standard'].validate({ id: 'p1', title: 'hi' });
    if (result.issues) throw new Error(JSON.stringify(result.issues));
    expect(result.value.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(result.value.updatedAt).toBe(result.value.createdAt);
    await sdb.posts.insert({ id: 'p1', title: 'hi' });
    const stored = await sdb.posts.findOne({ id: 'p1' });
    expect(Object.keys(stored ?? {}).sort()).toEqual(Object.keys(result.value).sort());
  });

  it('keeps supplied values and treats an undefined key as absent', async () => {
    const at = '2020-01-02T03:04:05.000Z';
    const kept = await stamped.posts['~standard'].validate({
      id: 'p2',
      title: 'x',
      createdAt: at,
      updatedAt: undefined,
    });
    if (kept.issues) throw new Error(JSON.stringify(kept.issues));
    expect(kept.value.createdAt).toBe(at);
    expect(kept.value.updatedAt).not.toBe(at);
    await sdb.posts.insert({ id: 'p2', title: 'x', createdAt: at });
    expect((await sdb.posts.findOne({ id: 'p2' }))?.createdAt).toBe(at);
  });

  it('rejects a supplied timestamp that is not a date, as insert does', async () => {
    const result = await stamped.posts['~standard'].validate({ title: 'x', createdAt: 5 });
    expect(result.issues?.[0]?.path).toEqual(['createdAt']);
    await expect(sdb.posts.insert({ title: 'x', createdAt: 5 } as never)).rejects.toThrow();
  });

  it('honours renamed and disabled fields', async () => {
    const result = await stamped.notes['~standard'].validate({ id: 'n1' });
    if (result.issues) throw new Error(JSON.stringify(result.issues));
    expect(Object.keys(result.value).sort()).toEqual(['created', 'id']);
    await sdb.notes.insert({ id: 'n1' });
    expect(Object.keys((await sdb.notes.findOne({ id: 'n1' })) ?? {}).sort()).toEqual([
      'created',
      'id',
    ]);
  });
});
