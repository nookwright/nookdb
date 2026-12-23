/**
 * Client-side validation of documents and field values against an `s.*`
 * schema, and the Standard Schema (`~standard`) implementation built on it.
 *
 * The rules are the ones the Rust core applies on every write
 * (`crates/nookdb-core/src/schema/validate.rs`), so a document this module
 * accepts is accepted by `insert`, and a document it rejects is rejected by
 * `insert`. The core stays the authority: this module exists so forms,
 * renderers and other Standard Schema consumers can check a value before it
 * is sent.
 *
 * A document is checked the way `insert` sees it:
 *
 * 1. the id field, when absent, gets a fresh UUID v7, and every absent field
 *    with a `.default(...)` gets its default (a function default is called);
 * 2. every `Date` (at any depth) becomes its ISO-8601 string, and keys whose
 *    value is `undefined` are treated as absent, as JSON serialisation does;
 * 3. the result is checked field by field.
 *
 * The validated output is that document, so `collection.insert(output)`
 * stores exactly the value that was validated.
 *
 * Two cases are rejected here although JSON serialisation would let them
 * through as `null`: non-finite numbers (`NaN`, `Infinity`) and `undefined`
 * array items (including holes). Silently turning them into `null` hides
 * bugs, so they are reported instead.
 *
 * A reference (`s.ref`) validates as its id type, a string: whether the
 * referenced document exists is checked by the database when the document
 * is written, never here.
 *
 * This module reads builder state structurally and imports nothing from
 * `s.ts` at runtime, so `s.ts` can import it without a cycle.
 */

import { uuidV7 } from './defaults.js';
import type { StandardSchemaV1 } from './standard-schema.js';

/** The builder state members read here (mirrors `FieldState` in `s.ts`). */
export interface FieldStateView {
  readonly type: string;
  readonly optional?: true;
  readonly nullable?: true;
  readonly min?: number;
  readonly max?: number;
  readonly int?: true;
  readonly email?: true;
  readonly regex?: string;
  readonly variants?: readonly string[];
  readonly defaultVal?: unknown;
  readonly itemBuilder?: FieldView;
  readonly maxSize?: number;
  readonly accept?: readonly string[];
}

/** A field builder, seen structurally. */
export interface FieldView {
  readonly _state: FieldStateView;
}

/** A collection builder, seen structurally. */
export interface CollectionView {
  readonly _fields: Readonly<Record<string, FieldView>>;
  /** Fields `.timestamps()` maintains; the core fills them when absent. */
  readonly _timestamps?:
    { readonly createdAt: string | null; readonly updatedAt: string | null } | undefined;
}

type Path = (string | number)[];

interface Issue {
  message: string;
  path: Path;
}

type Issues = Issue[];

/** The vendor name nookdb reports in `~standard`. */
export const VENDOR = 'nookdb';

// ── Value normalisation (what JSON serialisation does on the way to the core) ──

const INVALID = Symbol('invalid');

/**
 * Converts `Date` values (at any depth inside arrays) to ISO strings. An
 * invalid `Date` cannot be serialised; it is reported and `INVALID` returned.
 */
function normalize(value: unknown, path: Path, issues: Issues): unknown {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      issues.push({ message: 'Invalid date', path });
      return INVALID;
    }
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    const items = value as unknown[];
    const out: unknown[] = [];
    let changed = false;
    for (let i = 0; i < items.length; i++) {
      if (!Object.hasOwn(items, i)) {
        // Let checkSlot report the gap as undefined. The remaining length
        // can be huge, and this array can no longer produce a valid result.
        out.push(undefined);
        return out;
      }
      const item = items[i];
      const n = normalize(item, [...path, i], issues);
      if (n !== item) changed = true;
      out.push(n);
    }
    return changed ? out : value;
  }
  return value;
}

/** Produces a field's default: a function default is called. */
function produceDefault(state: FieldStateView): unknown {
  const def = state.defaultVal;
  return typeof def === 'function' ? (def as () => unknown)() : def;
}

function hasDefault(state: FieldStateView): boolean {
  return Object.prototype.hasOwnProperty.call(state, 'defaultVal');
}

// ── Rule checks (mirror of the core's `check_value`) ──────────────────────────

/** Matches a lone UTF-16 surrogate (paired ones form one code point under `u`). */
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;

const regexCache = new Map<string, RegExp | null>();

/**
 * Compiles a pattern source the way it is most likely to behave like the
 * core's Rust regex: with the `u` flag (Rust patterns are Unicode-aware),
 * falling back to no flags for sources that are only valid without it.
 * Returns `null` when neither compiles.
 */
function compilePattern(source: string): RegExp | null {
  let re = regexCache.get(source);
  if (re !== undefined) return re;
  try {
    re = new RegExp(source, 'u');
  } catch {
    try {
      re = new RegExp(source);
    } catch {
      re = null;
    }
  }
  regexCache.set(source, re);
  return re;
}

/** Length in Unicode code points, the unit the core counts in. */
function codePointLength(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    // A high surrogate followed by a low one is a single code point.
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
    n++;
  }
  return n;
}

function lengthMessage(min: number | undefined, max: number | undefined): string {
  if (min !== undefined && max !== undefined) {
    return min === max
      ? `Must be exactly ${String(min)} characters long`
      : `Must be between ${String(min)} and ${String(max)} characters long`;
  }
  if (min !== undefined) return `Must be at least ${String(min)} characters long`;
  return `Must be at most ${String(max)} characters long`;
}

function rangeMessage(min: number | undefined, max: number | undefined): string {
  if (min !== undefined && max !== undefined) {
    return `Must be between ${String(min)} and ${String(max)}`;
  }
  if (min !== undefined) return `Must be at least ${String(min)}`;
  return `Must be at most ${String(max)}`;
}

function checkString(st: FieldStateView, v: unknown, path: Path, issues: Issues): void {
  if (typeof v !== 'string') {
    issues.push({ message: 'Expected a string', path });
    return;
  }
  if (LONE_SURROGATE.test(v)) {
    issues.push({ message: 'Must be well-formed Unicode text', path });
    return;
  }
  if (st.type === 'id' && v.includes('\0')) {
    issues.push({ message: 'Must not contain a NUL character', path });
  }
  if (st.min !== undefined || st.max !== undefined) {
    const len = codePointLength(v);
    if ((st.min !== undefined && len < st.min) || (st.max !== undefined && len > st.max)) {
      issues.push({ message: lengthMessage(st.min, st.max), path });
    }
  }
  if (st.email === true && !v.includes('@')) {
    issues.push({ message: 'Must be an email address', path });
  }
  if (st.regex !== undefined) {
    const re = compilePattern(st.regex);
    if (re === null) {
      issues.push({ message: `Invalid pattern /${st.regex}/ in the schema`, path });
    } else if (!re.test(v)) {
      issues.push({ message: `Must match the pattern /${st.regex}/`, path });
    }
  }
}

function checkNumber(st: FieldStateView, v: unknown, path: Path, issues: Issues): void {
  if (typeof v !== 'number') {
    issues.push({ message: 'Expected a number', path });
    return;
  }
  if (!Number.isFinite(v)) {
    issues.push({ message: 'Must be a finite number', path });
    return;
  }
  if (st.int === true && !Number.isInteger(v)) {
    issues.push({ message: 'Expected an integer', path });
  }
  if ((st.min !== undefined && v < st.min) || (st.max !== undefined && v > st.max)) {
    issues.push({ message: rangeMessage(st.min, st.max), path });
  }
}

const ATTACHMENT_KEYS = ['id', 'mime', 'name', 'sha256', 'size'];

/** `true` when `mime` matches one of `accept` (mirror of the core rule). */
function mimeAccepted(accept: readonly string[], mime: string): boolean {
  if (accept.length === 0) return true;
  const essence = (mime.split(';')[0] ?? '').trim().toLowerCase();
  return accept.some((raw) => {
    const p = raw.toLowerCase();
    return p === '*/*' || p === essence || (p.endsWith('/*') && essence.startsWith(p.slice(0, -1)));
  });
}

/**
 * Checks attachment metadata. Whether its content is stored can only be
 * checked by the database, on write.
 */
function checkAttachment(st: FieldStateView, v: unknown, path: Path, issues: Issues): void {
  const o = v as Record<string, unknown>;
  const ok =
    typeof v === 'object' &&
    v !== null &&
    !Array.isArray(v) &&
    Object.keys(o).sort().join(',') === ATTACHMENT_KEYS.join(',') &&
    typeof o.id === 'string' &&
    typeof o.name === 'string' &&
    typeof o.mime === 'string' &&
    typeof o.size === 'number' &&
    Number.isSafeInteger(o.size) &&
    o.size >= 0 &&
    typeof o.sha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(o.sha256);
  if (!ok) {
    issues.push({
      message:
        'Expected attachment metadata { id, name, mime, size, sha256 }; use putAttachment to store a file',
      path,
    });
    return;
  }
  const size = o.size as number;
  const mime = o.mime as string;
  if (st.maxSize !== undefined && size > st.maxSize) {
    issues.push({
      message: `Attachment of ${String(size)} bytes exceeds the maxSize of ${String(st.maxSize)} bytes`,
      path,
    });
  }
  if (!mimeAccepted(st.accept ?? [], mime)) {
    issues.push({
      message: `MIME type ${JSON.stringify(mime)} is not accepted (accepts ${(st.accept ?? []).join(', ')})`,
      path,
    });
  }
}

/** Checks a non-null value against a field (or array item) descriptor. */
function checkValue(st: FieldStateView, v: unknown, path: Path, issues: Issues): void {
  switch (st.type) {
    case 'id':
    case 'string':
    // A reference holds the target document's id. Whether that document
    // exists can only be checked by the database, on write.
    case 'ref':
      checkString(st, v, path, issues);
      return;
    case 'number':
      checkNumber(st, v, path, issues);
      return;
    case 'boolean':
      if (typeof v !== 'boolean') issues.push({ message: 'Expected a boolean', path });
      return;
    case 'enum': {
      const variants = st.variants ?? [];
      if (typeof v !== 'string' || !variants.includes(v)) {
        issues.push({
          message: `Expected one of ${variants.map((x) => JSON.stringify(x)).join(', ')}`,
          path,
        });
      }
      return;
    }
    case 'date':
      if (typeof v !== 'string') {
        issues.push({ message: 'Expected an ISO-8601 date string or a Date', path });
      }
      return;
    case 'array': {
      if (!Array.isArray(v)) {
        issues.push({ message: 'Expected an array', path });
        return;
      }
      const item = st.itemBuilder?._state;
      if (item === undefined) return;
      for (let i = 0; i < v.length; i++) {
        checkSlot(item, v[i], [...path, i], issues, false);
      }
      return;
    }
    case 'attachment':
      checkAttachment(st, v, path, issues);
      return;
    default:
      issues.push({ message: `Unknown field type "${st.type}" in the schema`, path });
  }
}

/**
 * Checks one slot: a document field (`isField`) or an array item. `null`
 * needs `nullable`; `undefined` means "absent" for a field and is an error
 * for an array item.
 */
function checkSlot(
  st: FieldStateView,
  v: unknown,
  path: Path,
  issues: Issues,
  isField: boolean,
): void {
  if (v === undefined) {
    if (!isField) issues.push({ message: 'Array items must not be undefined', path });
    else if (st.optional !== true) issues.push({ message: 'Required', path });
    return;
  }
  if (v === null) {
    if (st.nullable !== true) issues.push({ message: 'Must not be null', path });
    return;
  }
  checkValue(st, v, path, issues);
}

// ── Entry points ──────────────────────────────────────────────────────────────

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function result<T>(value: unknown, issues: Issues): StandardSchemaV1.Result<T> {
  return issues.length > 0 ? { issues } : { value: value as T };
}

/**
 * Validates a whole document against a collection, as `insert` would.
 * Returns the document `insert` would store (id and defaults filled, dates
 * as ISO strings) or every issue found.
 */
export function validateDocument<T>(
  collection: CollectionView,
  value: unknown,
): StandardSchemaV1.Result<T> {
  if (!isPlainObject(value)) {
    return { issues: [{ message: 'Expected a document object', path: [] }] };
  }
  const issues: Issues = [];
  const fields = collection._fields;
  const doc: Record<string, unknown> = {};

  // Caller-supplied keys first (an unknown key is an error, as in the core).
  for (const [key, raw] of Object.entries(value)) {
    if (!Object.prototype.hasOwnProperty.call(fields, key)) {
      issues.push({ message: `Unknown field "${key}"`, path: [key] });
      continue;
    }
    if (raw === undefined) continue; // dropped by JSON; a default does NOT fill it
    const n = normalize(raw, [key], issues);
    if (n !== INVALID) doc[key] = n;
  }

  // `.timestamps()` fields the caller left out get one shared "now", as on insert.
  const stamps = collection._timestamps;
  const stampNames = new Set(
    stamps === undefined ? [] : [stamps.createdAt, stamps.updatedAt].filter((n) => n !== null),
  );
  const now = new Date().toISOString();

  for (const [name, builder] of Object.entries(fields)) {
    const st = builder._state;
    const supplied = Object.prototype.hasOwnProperty.call(value, name);
    if (!supplied || (value[name] === undefined && stampNames.has(name))) {
      if (st.type === 'id') {
        doc[name] = uuidV7();
      } else if (stampNames.has(name)) {
        doc[name] = now;
      } else if (hasDefault(st)) {
        const n = normalize(produceDefault(st), [name], issues);
        if (n !== INVALID && n !== undefined) doc[name] = n;
      }
    }
    // A supplied value that could not be normalised was already reported.
    if (supplied && value[name] !== undefined && !(name in doc)) continue;
    checkSlot(st, doc[name], [name], issues, true);
  }

  return result<T>(doc, issues);
}

/**
 * Validates a single field value: `undefined` is an absent field (filled
 * with the default, or a generated id for the id field, or accepted when
 * the field is optional).
 */
export function validateField<T>(field: FieldView, value: unknown): StandardSchemaV1.Result<T> {
  const st = field._state;
  const issues: Issues = [];
  let v = value;
  if (v === undefined) {
    if (st.type === 'id') v = uuidV7();
    else if (hasDefault(st)) v = produceDefault(st);
  }
  v = normalize(v, [], issues);
  if (v === INVALID) return { issues };
  checkSlot(st, v, [], issues, true);
  return result<T>(v, issues);
}

// ── `~standard` property objects ──────────────────────────────────────────────

const propsCache = new WeakMap<object, StandardSchemaV1.Props>();

/** The (cached) `~standard` object of a collection builder. */
export function collectionStandard<I, O>(collection: CollectionView): StandardSchemaV1.Props<I, O> {
  let props = propsCache.get(collection);
  if (props === undefined) {
    props = {
      version: 1,
      vendor: VENDOR,
      validate: (value: unknown) => validateDocument(collection, value),
    };
    propsCache.set(collection, props);
  }
  return props as StandardSchemaV1.Props<I, O>;
}

/** The (cached) `~standard` object of a field builder. */
export function fieldStandard<I, O>(field: FieldView): StandardSchemaV1.Props<I, O> {
  let props = propsCache.get(field);
  if (props === undefined) {
    props = {
      version: 1,
      vendor: VENDOR,
      validate: (value: unknown) => validateField(field, value),
    };
    propsCache.set(field, props);
  }
  return props as StandardSchemaV1.Props<I, O>;
}
