import { describe, it, expect, expectTypeOf, vi } from 'vitest';
import {
  open,
  s,
  NookInvalidArgError,
  NookSchemaError,
  type AggregatePlan,
  type LiveQuery,
} from '../index.js';
import { serializeAggregate } from '../aggregate.js';

const schema = {
  orders: s
    .collection({
      id: s.id(),
      status: s.enum(['paid', 'open', 'void']),
      year: s.number().int(),
      total: s.number(),
      tax: s.number().optional(),
      customer: s.string().optional(),
      placedAt: s.date(),
      vip: s.boolean(),
      tags: s.array(s.string()).optional(),
    })
    .index('status')
    .index(['status', 'year', 'total']),
};

interface Order {
  id: string;
  status: 'paid' | 'open' | 'void';
  year: number;
  total: number;
  tax?: number;
  customer?: string;
  placedAt: string;
  vip: boolean;
  tags?: string[];
}

async function seeded() {
  const db = await open(':memory:', { schema });
  await db.orders.insertMany([
    {
      status: 'paid',
      year: 2025,
      total: 10,
      tax: 1,
      customer: 'ann',
      placedAt: '2025-01-02T00:00:00.000Z',
      vip: true,
    },
    {
      status: 'paid',
      year: 2026,
      total: 2.5,
      customer: 'bob',
      placedAt: '2026-03-01T00:00:00.000Z',
      vip: false,
    },
    {
      status: 'open',
      year: 2026,
      total: 4,
      tax: 0.5,
      customer: 'ann',
      placedAt: '2026-02-01T00:00:00.000Z',
      vip: false,
    },
    { status: 'paid', year: 2026, total: 7.5, placedAt: '2026-04-01T00:00:00.000Z', vip: true },
  ]);
  return db;
}

describe('collection.aggregate', () => {
  it('groups, counts and sums in key order', async () => {
    const db = await seeded();
    const rows = await db.orders.aggregate({ groupBy: 'status', count: true, sum: 'total' });
    expect(rows).toEqual([
      { status: 'open', count: 1, sum: { total: 4 } },
      { status: 'paid', count: 3, sum: { total: 20 } },
    ]);
    db.close();
  });

  it('computes every operator over a filtered set, skipping missing values', async () => {
    const db = await seeded();
    const [row] = await db.orders.aggregate({
      filter: { year: 2026 },
      count: true,
      sum: ['total', 'tax'],
      avg: 'tax',
      min: ['placedAt', 'customer'],
      max: 'total',
    });
    expect(row).toEqual({
      count: 3,
      sum: { total: 14, tax: 0.5 },
      avg: { tax: 0.5 },
      min: { placedAt: '2026-02-01T00:00:00.000Z', customer: 'ann' },
      max: { total: 7.5 },
    });
    db.close();
  });

  it('groups by several fields, with missing values in the null group', async () => {
    const db = await seeded();
    expect(await db.orders.aggregate({ groupBy: ['customer', 'year'], count: true })).toEqual([
      { customer: 'ann', year: 2025, count: 1 },
      { customer: 'ann', year: 2026, count: 1 },
      { customer: 'bob', year: 2026, count: 1 },
      { customer: null, year: 2026, count: 1 },
    ]);
    db.close();
  });

  it('returns one row without groupBy, also for no match', async () => {
    const db = await open(':memory:', { schema });
    expect(await db.orders.aggregate({ count: true, avg: 'total', max: 'placedAt' })).toEqual([
      { count: 0, avg: { total: null }, max: { placedAt: null } },
    ]);
    expect(await db.orders.aggregate({ groupBy: 'status', count: true })).toEqual([]);
    db.close();
  });

  it('sorts and limits rows', async () => {
    const db = await seeded();
    expect(
      await db.orders.aggregate({
        groupBy: 'year',
        sum: 'total',
        sort: { 'sum.total': 'desc' },
        limit: 1,
      }),
    ).toEqual([{ year: 2026, sum: { total: 14 } }]);
    expect(
      await db.orders.aggregate({ groupBy: 'status', count: true, sort: [['count', 'desc']] }),
    ).toEqual([
      { status: 'paid', count: 3 },
      { status: 'open', count: 1 },
    ]);
    db.close();
  });

  it('reads a covering index without documents (explainAggregate)', async () => {
    const db = await seeded();
    const plan = await db.orders.explainAggregate({ groupBy: ['status', 'year'], sum: 'total' });
    expectTypeOf(plan).toEqualTypeOf<AggregatePlan>();
    expect(plan).toMatchObject({
      index: ['status', 'year', 'total'],
      kind: 'ordered',
      indexOnly: true,
      residual: false,
      examined: 4,
      groups: 3,
      returned: 3,
    });
    const scan = await db.orders.explainAggregate({ groupBy: 'status', max: 'placedAt' });
    expect(scan).toMatchObject({ index: null, kind: 'scan', indexOnly: false });
    db.close();
  });

  it('rejects fields of the wrong type with NookSchemaError', async () => {
    const db = await seeded();
    // @ts-expect-error — sum takes number fields only.
    await expect(db.orders.aggregate({ sum: 'customer' })).rejects.toThrow(NookSchemaError);
    // @ts-expect-error — min takes number, string or date fields.
    await expect(db.orders.aggregate({ min: 'vip' })).rejects.toThrow(/boolean field/);
    // @ts-expect-error — arrays cannot be grouped.
    await expect(db.orders.aggregate({ groupBy: 'tags' })).rejects.toThrow(NookSchemaError);
    db.close();
  });

  it('rejects malformed specs with NookInvalidArgError', async () => {
    const db = await seeded();
    await expect(db.orders.aggregate({})).rejects.toThrow(NookInvalidArgError);
    // @ts-expect-error — unknown option.
    await expect(db.orders.aggregate({ grupBy: 'status' })).rejects.toThrow(/grupBy/);
    // @ts-expect-error — not an output of this aggregation.
    await expect(db.orders.aggregate({ count: true, sort: { 'sum.nope': 'asc' } })).rejects.toThrow(
      NookInvalidArgError,
    );
    await expect(
      db.orders.aggregate({ count: true, sort: { 'sum.total': 'asc' } }),
    ).rejects.toThrow(/cannot sort/);
    db.close();
  });

  it('infers the row type from the schema and the spec', async () => {
    const db = await seeded();
    const rows = await db.orders.aggregate({
      groupBy: ['status', 'customer'],
      count: true,
      sum: 'total',
      avg: ['total', 'tax'],
      min: 'placedAt',
      max: ['year'],
    });
    expectTypeOf(rows).toEqualTypeOf<
      {
        status: 'paid' | 'open' | 'void';
        customer: string | null;
        count: number;
        sum: { total: number };
        avg: { total: number | null; tax: number | null };
        min: { placedAt: string | null };
        max: { year: number | null };
      }[]
    >();
    const bare = await db.orders.aggregate({ count: true });
    expectTypeOf(bare).toEqualTypeOf<{ count: number }[]>();
    const live = db.orders.liveAggregate({ groupBy: 'vip', count: true });
    expectTypeOf(live).toEqualTypeOf<LiveQuery<Order, { vip: boolean; count: number }[]>>();
    live.dispose();
    db.close();
  });

  it('sees the transaction’s own writes', async () => {
    const db = await seeded();
    await db.transaction(async (tx) => {
      await tx.orders.insert({
        status: 'void',
        year: 2026,
        total: 1,
        placedAt: '2026-05-01T00:00:00.000Z',
        vip: false,
      });
      await tx.orders.delete({ status: 'open' });
      const rows = await tx.orders.aggregate({ groupBy: 'status', count: true });
      expect(rows).toEqual([
        { status: 'paid', count: 3 },
        { status: 'void', count: 1 },
      ]);
    });
    db.close();
  });
});

describe('collection.liveAggregate', () => {
  it('emits the rows, and again only when they change', async () => {
    const db = await seeded();
    const lq = db.orders.liveAggregate({
      filter: { status: 'paid' },
      groupBy: 'year',
      sum: 'total',
    });
    expect(lq.value).toEqual([]);
    expect(lq.kind).toBe('aggregate');
    const seen: unknown[] = [];
    lq.subscribe((rows) => seen.push(rows));
    await lq.ready();
    expect(lq.value).toEqual([
      { year: 2025, sum: { total: 10 } },
      { year: 2026, sum: { total: 10 } },
    ]);
    // Outside the filter: no emission. Then one that changes a sum.
    await db.orders.insert({
      status: 'open',
      year: 2026,
      total: 99,
      placedAt: '2026-06-01T00:00:00.000Z',
      vip: false,
    });
    await db.orders.insert({
      status: 'paid',
      year: 2025,
      total: 5,
      placedAt: '2025-07-01T00:00:00.000Z',
      vip: false,
    });
    await vi.waitFor(() => {
      expect(seen).toHaveLength(2);
    });
    expect(seen[1]).toEqual([
      { year: 2025, sum: { total: 15 } },
      { year: 2026, sum: { total: 10 } },
    ]);
    lq.dispose();
    db.close();
  });

  it('fails the query with the typed error of an invalid spec', async () => {
    const db = await seeded();
    // @ts-expect-error — avg takes number fields only.
    const lq = db.orders.liveAggregate({ avg: 'status' });
    await expect(lq.ready()).rejects.toThrow(NookSchemaError);
    db.close();
  });
});

describe('serializeAggregate', () => {
  it('splits the filter off and sends field lists and sort as arrays', () => {
    expect(
      serializeAggregate({
        filter: { a: 1 },
        groupBy: 'g',
        sum: ['x'],
        count: true,
        sort: { count: 'desc' },
        limit: 3,
      }),
    ).toEqual({
      filterJson: '{"a":1}',
      specJson: '{"groupBy":["g"],"sum":["x"],"count":true,"limit":3,"sort":[["count","desc"]]}',
    });
  });

  it('rejects non-objects and unknown keys', () => {
    expect(() => serializeAggregate(null)).toThrow(NookInvalidArgError);
    expect(() => serializeAggregate([])).toThrow(NookInvalidArgError);
    expect(() => serializeAggregate({ bogus: 1 })).toThrow(/unknown aggregate option 'bogus'/);
  });
});
