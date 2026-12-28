import { describe, expect, it } from 'vitest';
import { NookInvalidArgError, open, s } from '../index.js';

const schema = {
  items: s.collection({
    id: s.id(),
    count: s.number(),
    tag: s.string().nullable(),
    at: s.date(),
  }),
};

const at = '2026-01-01T00:00:00.000Z';
const rows = [
  { id: 'a', count: 1, tag: null, at },
  { id: 'b', count: 2, tag: 'x', at },
];

const cycle: Record<string, unknown> = {};
cycle.id = cycle;

function shrinkingArray() {
  const ids = ['a', 'b'];
  return Object.defineProperty(ids, 0, {
    get() {
      ids.length = 1;
      return 'a';
    },
  });
}

const invalid: [string, unknown][] = [
  ['explicit undefined', undefined],
  ['null', null],
  ['cycle', cycle],
  [
    'shrinking array',
    {
      id: {
        get $nin() {
          return shrinkingArray();
        },
      },
    },
  ],
  ['bigint', { count: 1n }],
  ['invalid logical operator', { $or: [] }],
  ['invalid field operator', { count: { $bad: 0 } }],
  ['array', []],
  ['number', 0],
  ['string', ''],
  ['boolean', false],
  ['date as filter', new Date(at)],
  ['map', new Map([['id', 'a']])],
  ['undefined field', { id: undefined }],
  ['partially lost filter', { tag: null, id: undefined }],
  ['logical branch', { $or: [{ id: undefined }, { id: 'b' }] }],
  ['operator', { count: { $gt: 0, $lt: undefined } }],
  ['undefined in array', { id: { $nin: [undefined] } }],
  ['sparse array', { id: { $in: Array(1) } }],
  ['invalid date', { at: new Date(NaN) }],
  ['non-finite number', { count: NaN }],
  ['symbol key', { [Symbol('id')]: 'a' }],
  ['function', { id: () => 'a' }],
  ['custom serialization', { id: 'a', toJSON: () => ({}) }],
  ['hidden field', Object.defineProperty({}, 'id', { value: 'a' })],
];

describe('mutation filters', () => {
  it.each(invalid)('rejects %s before writing, including in a transaction', async (_, value) => {
    const db = await open(':memory:', { schema });
    try {
      await db.items.insertMany(rows);
      // Exercise callers without TypeScript's compile-time checks.
      const filter = value as { id: string };
      const check = async (items: Pick<typeof db.items, 'delete' | 'update' | 'find'>) => {
        await expect(items.delete(filter)).rejects.toBeInstanceOf(NookInvalidArgError);
        await expect(items.update(filter, { count: 9 })).rejects.toBeInstanceOf(
          NookInvalidArgError,
        );
        expect(await items.find()).toEqual(rows);
      };
      await check(db.items);
      await db.transaction(async (tx) => check(tx.items));
      expect(await db.items.find()).toEqual(rows);
    } finally {
      db.close();
    }
  });

  it('reads a condition once and keeps a transaction usable after rejection', async () => {
    const db = await open(':memory:', { schema });
    try {
      await db.items.insertMany(rows);
      let reads = 0;
      const filter = {
        get id() {
          return ++reads === 1 ? 'a' : undefined;
        },
      };
      await db.transaction(async (tx) => {
        await expect(tx.items.delete(filter as { id: string })).resolves.toBe(1);
        await expect(
          tx.items.update(filter as { id: string }, { count: 7 }),
        ).rejects.toBeInstanceOf(NookInvalidArgError);
        expect(await tx.items.update({ id: 'b' }, { count: 8 })).toBe(1);
      });
      expect(await db.items.find()).toEqual([{ ...rows[1], count: 8 }]);
    } finally {
      db.close();
    }
  });

  it('preserves dates, nulls, operators and deliberate full-collection writes', async () => {
    const db = await open(':memory:', { schema });
    try {
      await db.items.insertMany(rows);
      expect(await db.items.update({ at: new Date(at), tag: null }, { count: 3 })).toBe(1);
      await db.transaction(async (tx) => {
        expect(await tx.items.update({}, { $inc: { count: 1 } })).toBe(2);
        expect(await tx.items.delete({ $and: [{ id: { $in: ['b'] } }] })).toBe(1);
        expect(await tx.items.delete()).toBe(1);
      });
      await db.items.insertMany(rows);
      expect(await db.items.delete({})).toBe(2);
      await db.items.insertMany(rows);
      expect(await db.items.delete()).toBe(2);
    } finally {
      db.close();
    }
  });
});
