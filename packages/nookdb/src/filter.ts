/**
 * Typed query filters and the `explain()` result.
 *
 * `Filter<TDoc>` types a filter object against a collection's document
 * type: each field takes a plain value (equality) or an operator object
 * whose operators fit the field's type, and `$or` / `$and` take arrays of
 * nested filters. The Rust core validates every filter again at runtime.
 */

/** Strips `undefined` (optional keys) from a field's value type. */
type Defined<V> = Exclude<V, undefined>;

/**
 * An operand that compares with a string field. A plain `string` field
 * (which is also how `s.date()` fields are typed) also accepts a `Date`:
 * it is sent as its `toISOString()` form.
 */
type StringOperand<V> = string extends V ? string | Date : V;

/** The value a field is compared with for equality (`field: value`, `$ne`, `$in`, `$nin`). */
type EqOperand<V> = [V] extends [string] ? StringOperand<V> : V;

/** Operators every field accepts. */
interface CommonOperators<V> {
  /** Not equal to the value (a missing field matches). */
  $ne?: EqOperand<V>;
  /** Equal to one of the values. */
  $in?: readonly EqOperand<V>[];
  /** Equal to none of the values (a missing field matches). */
  $nin?: readonly EqOperand<V>[];
  /** Present (`true`) or absent (`false`). */
  $exists?: boolean;
}

/** Range operators on a number field. */
interface NumberOperators {
  $gt?: number;
  $gte?: number;
  $lt?: number;
  $lte?: number;
}

/**
 * Range operators on a string field, compared by Unicode code point. ISO
 * 8601 dates written by `toISOString()` compare in time order.
 */
interface StringOperators {
  $gt?: string | Date;
  $gte?: string | Date;
  $lt?: string | Date;
  $lte?: string | Date;
  /** The field is a string that starts with this prefix. */
  $startsWith?: string;
}

/** Item operators on an array field with items of type `E`. */
interface ArrayOperators<E> {
  /** The array holds an item equal to this value. */
  $contains?: E;
  /** The array holds an item equal to each of these values (non-empty). */
  $all?: readonly E[];
}

/**
 * The operators accepted for a field whose value type is `V` (`null`
 * included when the field is nullable): {@link CommonOperators} on every
 * field, plus range operators on numbers, range and `$startsWith` on
 * strings, and `$contains` / `$all` on arrays.
 */
export type FieldOperators<V> = [NonNullable<V>] extends [readonly (infer E)[]]
  ? CommonOperators<V> & ArrayOperators<E>
  : [NonNullable<V>] extends [number]
    ? CommonOperators<V> & NumberOperators
    : [NonNullable<V>] extends [string]
      ? CommonOperators<V> & StringOperators
      : CommonOperators<V>;

/** What a filter key may hold for a field of value type `V`. */
export type FieldCondition<V> = EqOperand<Defined<V>> | FieldOperators<Defined<V>>;

/**
 * A query filter for documents of type `TDoc`.
 *
 * - `{ field: value }` matches documents whose field equals `value`;
 *   several keys narrow with AND.
 * - `{ field: { $op: operand } }` uses operators; see {@link FieldOperators}.
 * - `$or` matches when any sub-filter matches, `$and` when all do. Both
 *   take a non-empty array and nest.
 */
export type Filter<TDoc> = {
  [K in keyof TDoc]?: FieldCondition<TDoc[K]>;
} & {
  /** Matches when at least one sub-filter matches (non-empty array). */
  $or?: readonly Filter<TDoc>[];
  /** Matches when every sub-filter matches (non-empty array). */
  $and?: readonly Filter<TDoc>[];
};

/**
 * How a query was executed, returned by `explain()`.
 *
 * - `index` — the index read: its field name, the field names of a
 *   composite index, or `null` when no index was read.
 * - `kind` — how candidates were read: `'id'` (one document by id),
 *   `'eq'` (index entries equal to one value), `'in'` (several values),
 *   `'range'` (`$gt` / `$gte` / `$lt` / `$lte`), `'prefix'`
 *   (`$startsWith`), `'ordered'` (the whole index, walked in sort order),
 *   or `'scan'` (every document).
 * - `sortedByIndex` — documents were read in the requested sort order, so
 *   no sort ran and reading stopped once `offset + limit` matched.
 * - `residual` — some of the filter was checked per document because the
 *   index could not apply it.
 * - `examined` — documents read and checked.
 * - `returned` — documents returned.
 */
export interface QueryPlan {
  readonly index: string | readonly string[] | null;
  readonly kind: 'id' | 'eq' | 'in' | 'range' | 'prefix' | 'ordered' | 'scan';
  readonly sortedByIndex: boolean;
  readonly residual: boolean;
  readonly examined: number;
  readonly returned: number;
}

// ── Compile-time guards (zero runtime) ───────────────────────────────────────
//
// Type-only checks in a file `tsc --noEmit` covers, so a regression in the
// operator typing fails the typecheck gate. The `expectTypeOf` mirror lives
// in `__tests__/filter-types.test.ts`.

interface _Doc {
  id: string;
  name: string;
  age?: number;
  role: 'admin' | 'user';
  active: boolean;
  tags: string[];
  scores: number[];
  note: string | null;
}

const _ok: Filter<_Doc>[] = [
  { name: 'ali', age: { $gte: 18, $lt: 65 } },
  { name: { $startsWith: 'al', $gt: 'a' }, role: { $in: ['admin'] } },
  { name: { $gte: new Date(0), $lt: '2027' } },
  { tags: { $contains: 'x', $all: ['x', 'y'] }, scores: { $contains: 1 } },
  { note: null, age: { $exists: false } },
  { $or: [{ role: 'admin' }, { $and: [{ active: true }, { age: { $gt: 1 } }] }] },
];
void _ok;

// @ts-expect-error — `$startsWith` is for string fields only.
const _noStartsWithOnNumber: Filter<_Doc> = { age: { $startsWith: '1' } };
// @ts-expect-error — `$contains` is for array fields only.
const _noContainsOnString: Filter<_Doc> = { name: { $contains: 'a' } };
// @ts-expect-error — `$contains` takes an item of the array's element type.
const _containsItemType: Filter<_Doc> = { tags: { $contains: 1 } };
// @ts-expect-error — range operands on a number field are numbers.
const _numberRange: Filter<_Doc> = { age: { $gt: '1' } };
// @ts-expect-error — booleans have no range operators.
const _noBooleanRange: Filter<_Doc> = { active: { $gt: true } };
// @ts-expect-error — enum values are checked.
const _enumValue: Filter<_Doc> = { role: 'root' };
// @ts-expect-error — a plain value must have the field's type.
const _valueType: Filter<_Doc> = { age: 'x' };
// @ts-expect-error — `$in` items are checked against the field type.
const _inItems: Filter<_Doc> = { role: { $in: ['root'] } };
// @ts-expect-error — unknown fields are rejected.
const _unknownField: Filter<_Doc> = { nope: 1 };
// @ts-expect-error — `$or` takes nested filters, also type-checked.
const _nestedOr: Filter<_Doc> = { $or: [{ age: { $startsWith: 'x' } }] };
void [
  _noStartsWithOnNumber,
  _noContainsOnString,
  _containsItemType,
  _numberRange,
  _noBooleanRange,
  _enumValue,
  _valueType,
  _inItems,
  _unknownField,
  _nestedOr,
];
