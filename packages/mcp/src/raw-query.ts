/**
 * Filter and sort evaluation for databases opened without a schema.
 *
 * Without a schema the core cannot run typed queries, so the server reads
 * the stored documents and evaluates filters here. The rules mirror the
 * core's filter engine: equality compares numbers by value and arrays and
 * objects element-wise; range operators compare a number with a number or
 * a string with a string (by Unicode code point) and never match across
 * types; a missing field matches only `$ne`, `$nin` and `$exists: false`.
 * Sorting puts null and missing values last in both directions.
 */
import { NookInvalidArgError } from 'nookdb';

/** A stored document, as parsed from JSON. */
export type RawDocument = Record<string, unknown>;

/** One `[field, direction]` sort key. */
export type RawSortKey = readonly [field: string, direction: 'asc' | 'desc'];

const FIELD_OPERATORS = [
  '$ne',
  '$in',
  '$nin',
  '$gt',
  '$gte',
  '$lt',
  '$lte',
  '$exists',
  '$startsWith',
  '$contains',
  '$all',
] as const;
const LOGICAL_OPERATORS = ['$or', '$and'] as const;

function supported(): string {
  return `field operators: ${FIELD_OPERATORS.join(' ')}; logical: ${LOGICAL_OPERATORS.join(' ')}`;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isOperatorObject(cond: unknown): cond is Record<string, unknown> {
  return isPlainObject(cond) && Object.keys(cond).some((k) => k.startsWith('$'));
}

function show(v: unknown): string {
  return JSON.stringify(v) ?? String(v);
}

/**
 * Rejects filters that would otherwise silently match nothing: unknown
 * `$` operators, operator objects mixed with plain keys, and operands of
 * the wrong shape.
 *
 * @throws {NookInvalidArgError} naming the offending operator or key.
 */
export function validateFilter(filter: unknown): void {
  if (!isPlainObject(filter)) {
    throw new NookInvalidArgError(`a filter must be an object, got ${show(filter)}`);
  }
  validateObject(filter);
}

function validateObject(obj: Record<string, unknown>): void {
  for (const [key, cond] of Object.entries(obj)) {
    if ((LOGICAL_OPERATORS as readonly string[]).includes(key)) {
      validateLogical(key, cond);
    } else if (key.startsWith('$')) {
      throw new NookInvalidArgError(
        `unsupported top-level filter operator ${show(key)}; field operators apply to a field, ` +
          `e.g. { field: { "$ne": value } } (${supported()})`,
      );
    } else {
      validateCondition(key, cond);
    }
  }
}

function validateLogical(op: string, operand: unknown): void {
  if (!Array.isArray(operand) || operand.length === 0 || !operand.every(isPlainObject)) {
    throw new NookInvalidArgError(
      `filter operator ${show(op)} expects a non-empty array of filter objects, got ${show(operand)}`,
    );
  }
  for (const sub of operand) validateObject(sub);
}

function validateCondition(field: string, cond: unknown): void {
  if (!isOperatorObject(cond)) return;
  for (const [op, want] of Object.entries(cond)) {
    let expected: string | undefined;
    switch (op) {
      case '$ne':
        break;
      case '$in':
      case '$nin':
        if (!Array.isArray(want)) expected = 'an array';
        break;
      case '$exists':
        if (typeof want !== 'boolean') expected = 'a boolean';
        break;
      case '$gt':
      case '$gte':
      case '$lt':
      case '$lte':
        if (typeof want !== 'number' && typeof want !== 'string') expected = 'a number or a string';
        break;
      case '$startsWith':
        if (typeof want !== 'string') expected = 'a string';
        break;
      case '$contains':
        if (isPlainObject(want)) expected = 'a value that is not an object';
        break;
      case '$all':
        if (!Array.isArray(want) || want.length === 0) expected = 'a non-empty array';
        break;
      default:
        if (op.startsWith('$')) {
          throw new NookInvalidArgError(
            `unsupported filter operator ${show(op)} on field ${show(field)} (${supported()})`,
          );
        }
        throw new NookInvalidArgError(
          `filter condition on field ${show(field)} mixes operators with the plain key ${show(op)}; ` +
            `use only operators (${supported()})`,
        );
    }
    if (expected !== undefined) {
      throw new NookInvalidArgError(
        `filter operator ${show(op)} on field ${show(field)} expects ${expected}, got ${show(want)}`,
      );
    }
  }
}

/** Equality used by every operator: arrays and objects compare element-wise. */
function valuesEqual(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => valuesEqual(v, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((k) => Object.hasOwn(b, k) && valuesEqual(a[k], b[k]))
    );
  }
  return a === b;
}

/** Compares two strings by Unicode code point (not UTF-16 code unit). */
function compareCodePoints(a: string, b: string): number {
  const x = [...a];
  const y = [...b];
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    const d = (x[i]!.codePointAt(0) ?? 0) - (y[i]!.codePointAt(0) ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return x.length === y.length ? 0 : x.length < y.length ? -1 : 1;
}

/** Orders two numbers or two strings; `undefined` for any other pair. */
function compareSameType(a: unknown, b: unknown): number | undefined {
  if (typeof a === 'number' && typeof b === 'number') return a === b ? 0 : a < b ? -1 : 1;
  if (typeof a === 'string' && typeof b === 'string') return compareCodePoints(a, b);
  return undefined;
}

/** `true` when `doc` satisfies `filter` (already checked by {@link validateFilter}). */
export function matchesFilter(doc: RawDocument, filter: Record<string, unknown>): boolean {
  return Object.entries(filter).every(([key, cond]) => {
    if (key === '$or') {
      return Array.isArray(cond) && cond.some((f) => isPlainObject(f) && matchesFilter(doc, f));
    }
    if (key === '$and') {
      return Array.isArray(cond) && cond.every((f) => isPlainObject(f) && matchesFilter(doc, f));
    }
    const present = Object.hasOwn(doc, key);
    return matchesCondition(present ? doc[key] : undefined, present, cond);
  });
}

function matchesCondition(actual: unknown, present: boolean, cond: unknown): boolean {
  if (!isOperatorObject(cond)) return present && valuesEqual(actual, cond);
  return Object.entries(cond).every(([op, want]) => matchesOperator(actual, present, op, want));
}

function matchesOperator(actual: unknown, present: boolean, op: string, want: unknown): boolean {
  const inList = (list: unknown): boolean =>
    Array.isArray(list) && list.some((w) => valuesEqual(actual, w));
  switch (op) {
    case '$ne':
      return !(present && valuesEqual(actual, want));
    case '$exists':
      return (want !== false) === present;
    case '$in':
      return present && inList(want);
    case '$nin':
      return Array.isArray(want) && !(present && inList(want));
    case '$gt':
    case '$gte':
    case '$lt':
    case '$lte': {
      if (!present) return false;
      const ord = compareSameType(actual, want);
      if (ord === undefined) return false;
      if (op === '$gt') return ord > 0;
      if (op === '$gte') return ord >= 0;
      if (op === '$lt') return ord < 0;
      return ord <= 0;
    }
    case '$startsWith':
      return typeof actual === 'string' && typeof want === 'string' && actual.startsWith(want);
    case '$contains':
      return Array.isArray(actual) && actual.some((v) => valuesEqual(v, want));
    case '$all':
      return (
        Array.isArray(actual) &&
        Array.isArray(want) &&
        want.length > 0 &&
        want.every((w) => actual.some((v) => valuesEqual(v, w)))
      );
    default:
      return false;
  }
}

function isAbsent(v: unknown): boolean {
  return v === undefined || v === null;
}

function typeRank(v: unknown): number {
  if (typeof v === 'boolean') return 0;
  if (typeof v === 'number') return 1;
  if (typeof v === 'string') return 2;
  return 3;
}

function compareForSort(a: unknown, b: unknown): number {
  const absentA = isAbsent(a);
  const absentB = isAbsent(b);
  if (absentA || absentB) return absentA === absentB ? 0 : absentA ? 1 : -1;
  const same = compareSameType(a, b);
  if (same !== undefined) return same;
  if (typeof a === 'boolean' && typeof b === 'boolean') return a === b ? 0 : a ? 1 : -1;
  return typeRank(a) - typeRank(b);
}

/**
 * Returns `docs` ordered by `keys` (highest priority first). Null and
 * missing values sort last in both directions; ties keep storage order.
 */
export function sortDocuments<T extends RawDocument>(
  docs: readonly T[],
  keys: readonly RawSortKey[],
): T[] {
  const out = [...docs];
  if (keys.length === 0) return out;
  out.sort((a, b) => {
    for (const [field, dir] of keys) {
      const av = a[field];
      const bv = b[field];
      let ord = compareForSort(av, bv);
      if (dir === 'desc' && !isAbsent(av) && !isAbsent(bv)) ord = -ord;
      if (ord !== 0) return ord;
    }
    return 0;
  });
  return out;
}
