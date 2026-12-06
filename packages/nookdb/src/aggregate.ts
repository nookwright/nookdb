/**
 * Typed aggregation queries.
 *
 * `collection.aggregate(spec)` groups the documents matching `spec.filter`
 * by `spec.groupBy` and computes `count`, `sum`, `avg`, `min` and `max`
 * per group. Everything runs in the Rust core over the filtered documents
 * (no document crosses into JavaScript); only the result rows do.
 *
 * ```ts
 * const rows = await db.orders.aggregate({
 *   filter: { year: 2026 },
 *   groupBy: 'status',
 *   count: true,
 *   sum: 'total',
 *   max: 'createdAt',
 * });
 * // [{ status: 'paid', count: 12, sum: { total: 1234.5 }, max: { createdAt: '2026-…' } }, …]
 * ```
 *
 * The row type is inferred from the schema and the spec: group fields keep
 * their field type (plus `null` for an optional field), `count` and `sum`
 * are numbers, `avg` is `number | null`, `min` / `max` keep the field type
 * plus `null`.
 */

import { NookInvalidArgError } from './errors.js';
import type { Filter } from './filter.js';

/** String keys of `T`. */
type FieldsOf<T> = Extract<keyof T, string>;

/** Fields of `T` whose (non-null) value is a number: what `sum` and `avg` accept. */
export type NumberField<T> = {
  [K in FieldsOf<T>]-?: [NonNullable<T[K]>] extends [never]
    ? never
    : [NonNullable<T[K]>] extends [number]
      ? K
      : never;
}[FieldsOf<T>];

/**
 * Fields of `T` whose (non-null) value is a number or a string (dates are
 * ISO-8601 strings): what `min` and `max` accept.
 */
export type OrderableField<T> = {
  [K in FieldsOf<T>]-?: [NonNullable<T[K]>] extends [never]
    ? never
    : [NonNullable<T[K]>] extends [number | string]
      ? K
      : never;
}[FieldsOf<T>];

/** Fields of `T` that are not arrays: what `groupBy` accepts. */
export type GroupableField<T> = {
  [K in FieldsOf<T>]-?: [NonNullable<T[K]>] extends [readonly unknown[]] ? never : K;
}[FieldsOf<T>];

/** One field name or a list of them. */
type OneOrMany<K> = K | readonly K[];

/** What a row can be sorted by: a group field, `count`, or an output such as `sum.total`. */
export type AggregateSortField<T> =
  | GroupableField<T>
  | 'count'
  | `sum.${NumberField<T>}`
  | `avg.${NumberField<T>}`
  | `min.${OrderableField<T>}`
  | `max.${OrderableField<T>}`;

/** One `[key, direction]` sort key of an aggregation. */
export type AggregateSortKey<T> = readonly [key: AggregateSortField<T>, direction: 'asc' | 'desc'];

/**
 * An aggregation over documents of type `TDoc`. Every key is optional, but
 * at least one of `groupBy`, `count`, `sum`, `avg`, `min`, `max` is
 * required. Field lists take one field or an array of fields.
 */
export interface AggregateSpec<TDoc> {
  /** Which documents to aggregate (default: all), as for `find`. */
  filter?: Filter<TDoc>;
  /**
   * Group documents by these fields: one row per distinct combination of
   * values, ordered by those values ascending (`null` last). Documents
   * where a group field is missing or `null` form the `null` group.
   * Without `groupBy` the result is exactly one row.
   */
  groupBy?: OneOrMany<GroupableField<TDoc>>;
  /** Count the documents of each group (`row.count`). */
  count?: boolean;
  /** Sum number fields (`row.sum.<field>`; `0` when no value). */
  sum?: OneOrMany<NumberField<TDoc>>;
  /** Average number fields (`row.avg.<field>`; `null` when no value). */
  avg?: OneOrMany<NumberField<TDoc>>;
  /** Smallest value of number, string or date fields (`row.min.<field>`; `null` when no value). */
  min?: OneOrMany<OrderableField<TDoc>>;
  /** Largest value of number, string or date fields (`row.max.<field>`; `null` when no value). */
  max?: OneOrMany<OrderableField<TDoc>>;
  /**
   * Order rows by group fields or outputs, highest priority first:
   * `{ count: 'desc' }`, `{ 'sum.total': 'desc' }` or the array form
   * `[['sum.total', 'desc'], ['status', 'asc']]`. `null` outputs sort last.
   * Default: group key ascending.
   */
  sort?:
    Partial<Record<AggregateSortField<TDoc>, 'asc' | 'desc'>> | readonly AggregateSortKey<TDoc>[];
  /** Most rows to return, after sorting. */
  limit?: number;
}

/** The field names of a `OneOrMany` spec entry. */
type Listed<F> = F extends readonly (infer K)[] ? K : F;

/** Keys of `T` declared optional. */
type OptionalKeys<T> = {
  [K in keyof T]-?: Record<never, never> extends Pick<T, K> ? K : never;
}[keyof T];

/** The value a group field takes in a row: its type, `null` when missing. */
type GroupValue<TDoc, K extends keyof TDoc> =
  Exclude<TDoc[K], undefined> | (K extends OptionalKeys<TDoc> ? null : never);

type Simplify<T> = T extends infer O ? { [K in keyof O]: O[K] } : never;

/** The group fields of a row. */
type GroupPart<TDoc, S> = S extends { groupBy: infer G }
  ? { [K in Listed<G> & keyof TDoc]: GroupValue<TDoc, K> }
  : unknown;

/** `count`, when requested. */
type CountPart<S> = S extends { count: true }
  ? { count: number }
  : S extends { count: boolean }
    ? { count?: number }
    : unknown;

/** A `sum` or `avg` output object: one number per field. */
type NumbersPart<Op extends string, S, V> =
  S extends Record<Op, infer F>
    ? [Listed<F>] extends [never]
      ? unknown
      : Record<Op, Record<Listed<F> & string, V>>
    : unknown;

/** A `min` or `max` output object: one value of the field's type per field. */
type ExtremesPart<Op extends string, TDoc, S> =
  S extends Record<Op, infer F>
    ? [Listed<F>] extends [never]
      ? unknown
      : Record<Op, { [K in Listed<F> & keyof TDoc]: NonNullable<TDoc[K]> | null }>
    : unknown;

/**
 * One result row of the aggregation `S` over documents of type `TDoc`:
 * the group fields, then `count`, `sum`, `avg`, `min` and `max` for what
 * `S` requests.
 */
export type AggregateRow<TDoc, S> = Simplify<
  GroupPart<TDoc, S> &
    CountPart<S> &
    NumbersPart<'sum', S, number> &
    NumbersPart<'avg', S, number | null> &
    ExtremesPart<'min', TDoc, S> &
    ExtremesPart<'max', TDoc, S>
>;

/** Keys an aggregation spec may have. */
type SpecKey = keyof AggregateSpec<unknown>;

/**
 * Rejects keys an {@link AggregateSpec} does not have (a typo such as
 * `grupBy` would otherwise be ignored by inference).
 */
export type ExactAggregateSpec<S> = S & Record<Exclude<keyof S, SpecKey>, never>;

/**
 * How an aggregation was executed, returned by `explainAggregate()`.
 *
 * - `index` / `kind` / `residual` — as in {@link QueryPlan}; `kind` is
 *   `'ordered'` when a whole index was walked.
 * - `indexOnly` — every value was read from index keys; no document was
 *   read.
 * - `examined` — documents read, or index entries when `indexOnly`.
 * - `groups` — groups computed, before `limit`.
 * - `returned` — rows returned.
 */
export interface AggregatePlan {
  readonly index: string | readonly string[] | null;
  readonly kind: 'id' | 'eq' | 'in' | 'range' | 'prefix' | 'ordered' | 'scan';
  readonly residual: boolean;
  readonly indexOnly: boolean;
  readonly examined: number;
  readonly groups: number;
  readonly returned: number;
}

const SPEC_KEYS: ReadonlySet<string> = new Set<SpecKey>([
  'filter',
  'groupBy',
  'count',
  'sum',
  'avg',
  'min',
  'max',
  'sort',
  'limit',
]);

/**
 * Splits an aggregation into the wire `filterJson` and `specJson` (field
 * lists as arrays, sort as `[key, direction]` pairs). Values are sent as
 * given; the Rust core validates them.
 *
 * @internal Shared with the transaction proxy and the Electron renderer.
 *
 * @throws {NookInvalidArgError} when `spec` is not an object, has an
 *   unknown key, or gives `sort` in object form with several keys of which
 *   one is integer-like (JavaScript would reorder them).
 */
export function serializeAggregate(spec: unknown): { filterJson: string; specJson: string } {
  if (typeof spec !== 'object' || spec === null || Array.isArray(spec)) {
    throw new NookInvalidArgError('aggregate expects a spec object');
  }
  const { filter, sort, ...rest } = spec as Record<string, unknown>;
  for (const key of Object.keys(spec)) {
    if (!SPEC_KEYS.has(key)) {
      throw new NookInvalidArgError(
        `unknown aggregate option '${key}' (expected one of: ${[...SPEC_KEYS].join(', ')})`,
      );
    }
  }
  const wire: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rest)) {
    if (value === undefined) continue;
    wire[key] = typeof value === 'string' ? [value] : value;
  }
  if (sort !== undefined) {
    if (Array.isArray(sort)) {
      wire.sort = sort;
    } else if (typeof sort === 'object' && sort !== null) {
      const pairs = Object.entries(sort);
      if (pairs.length > 1 && pairs.some(([k]) => /^\d+$/.test(k))) {
        throw new NookInvalidArgError(
          'sort priority is unreliable for integer-like field names in object form ' +
            '(JS reorders integer-like keys); pass sort as an array of ' +
            '[key, direction] pairs instead',
        );
      }
      wire.sort = pairs;
    } else {
      wire.sort = sort;
    }
  }
  return { filterJson: JSON.stringify(filter ?? {}), specJson: JSON.stringify(wire) };
}

// ── Compile-time guards (zero runtime) ───────────────────────────────────────
//
// Type-only checks in a file `tsc --noEmit` covers, so a regression in the
// row inference fails the typecheck gate. The `expectTypeOf` mirror lives in
// `__tests__/aggregate.test.ts`.

type Equals<A, B> =
  (<G>() => G extends A ? 1 : 2) extends <G>() => G extends B ? 1 : 2 ? true : false;
type AssertTrue<T extends true> = T;

interface _Order {
  id: string;
  status: 'paid' | 'open';
  total: number;
  tax?: number;
  note: string | null;
  createdAt: string;
  paid: boolean;
  tags: string[];
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _NumberFields = AssertTrue<Equals<NumberField<_Order>, 'total' | 'tax'>>;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _OrderableFields = AssertTrue<
  Equals<OrderableField<_Order>, 'id' | 'status' | 'total' | 'tax' | 'note' | 'createdAt'>
>;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _GroupRow = AssertTrue<
  Equals<
    AggregateRow<_Order, { groupBy: readonly ['status', 'tax']; count: true; sum: 'total' }>,
    { status: 'paid' | 'open'; tax: number | null; count: number; sum: { total: number } }
  >
>;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _ExtremesRow = AssertTrue<
  Equals<
    AggregateRow<_Order, { avg: 'tax'; min: readonly ['createdAt', 'note'] }>,
    { avg: { tax: number | null }; min: { createdAt: string | null; note: string | null } }
  >
>;
