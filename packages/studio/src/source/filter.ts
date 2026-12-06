import type { CollectionInfo, Doc } from './types.js';

/** Field operators a filter accepts. */
export const FIELD_OPERATORS = [
  '$ne',
  '$in',
  '$nin',
  '$exists',
  '$gt',
  '$gte',
  '$lt',
  '$lte',
  '$startsWith',
  '$contains',
  '$all',
] as const;

const OPERATORS: ReadonlySet<string> = new Set(FIELD_OPERATORS);
const ARRAY_OPERATORS: ReadonlySet<string> = new Set(['$in', '$nin', '$all']);
const RANGE_OPERATORS: ReadonlySet<string> = new Set(['$gt', '$gte', '$lt', '$lte']);

/** The result of {@link parseFilter}. */
export type FilterResult = { ok: true; filter: Doc } | { ok: false; error: string };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function checkFilter(
  filter: unknown,
  coll: CollectionInfo | undefined,
  path: string,
): string | null {
  if (!isPlainObject(filter)) return `${path || 'the filter'} must be an object`;
  const fields = coll === undefined ? undefined : new Map(coll.fields.map((f) => [f.name, f]));
  for (const [key, value] of Object.entries(filter)) {
    const at = path === '' ? key : `${path}.${key}`;
    if (key === '$or' || key === '$and') {
      if (!Array.isArray(value) || value.length === 0) {
        return `${at} takes a non-empty array of filters`;
      }
      for (const [i, sub] of value.entries()) {
        const err = checkFilter(sub, coll, `${at}[${String(i)}]`);
        if (err !== null) return err;
      }
      continue;
    }
    if (key.startsWith('$')) {
      return `unknown operator ${key} at the top level (only $or and $and combine filters)`;
    }
    const field = fields?.get(key);
    if (fields !== undefined && field === undefined) {
      return `unknown field '${key}'; fields: ${[...fields.keys()].join(', ')}`;
    }
    if (!isPlainObject(value)) continue; // equality with a value (or null)
    const keys = Object.keys(value);
    if (keys.length === 0 || !keys.every((k) => k.startsWith('$'))) {
      return `${at}: an object value must hold operators (${FIELD_OPERATORS.join(', ')}); nested fields are not supported`;
    }
    for (const op of keys) {
      const operand = value[op];
      if (!OPERATORS.has(op)) {
        return `${at}: unknown operator ${op}; use one of ${FIELD_OPERATORS.join(', ')}`;
      }
      if (ARRAY_OPERATORS.has(op) && !Array.isArray(operand)) {
        return `${at}.${op} takes an array`;
      }
      if (op === '$exists' && typeof operand !== 'boolean') {
        return `${at}.$exists takes true or false`;
      }
      if (op === '$startsWith' && typeof operand !== 'string') {
        return `${at}.$startsWith takes a string`;
      }
      if (RANGE_OPERATORS.has(op) && typeof operand !== 'number' && typeof operand !== 'string') {
        return `${at}.${op} takes a number or a string (dates are ISO-8601 strings)`;
      }
      if ((op === '$contains' || op === '$all') && field !== undefined && field.type !== 'array') {
        return `${at}.${op} works on array fields; '${key}' is a ${field.type}`;
      }
    }
  }
  return null;
}

/**
 * Parses the filter box text: JSON of a nookdb filter, checked against the
 * collection's fields. Blank text is the empty filter (every document).
 * The core still validates types; this catches typos before a round trip.
 */
export function parseFilter(text: string, coll?: CollectionInfo): FilterResult {
  const trimmed = text.trim();
  if (trimmed === '') return { ok: true, filter: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `not valid JSON: ${why}` };
  }
  const error = checkFilter(parsed, coll, '');
  return error === null ? { ok: true, filter: parsed as Doc } : { ok: false, error };
}

/**
 * Checks an aggregation spec typed in the explain panel: JSON of an object
 * whose keys are those `aggregate` takes.
 */
export function parseAggregateSpec(text: string, coll?: CollectionInfo): FilterResult {
  const keys = new Set(['filter', 'groupBy', 'count', 'sum', 'avg', 'min', 'max', 'sort', 'limit']);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.trim() === '' ? '{}' : text);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `not valid JSON: ${why}` };
  }
  if (!isPlainObject(parsed)) return { ok: false, error: 'the aggregation must be an object' };
  for (const key of Object.keys(parsed)) {
    if (!keys.has(key)) {
      return { ok: false, error: `unknown key '${key}'; use ${[...keys].join(', ')}` };
    }
  }
  if (parsed.filter !== undefined) {
    const err = checkFilter(parsed.filter, coll, 'filter');
    if (err !== null) return { ok: false, error: err };
  }
  return { ok: true, filter: parsed };
}
