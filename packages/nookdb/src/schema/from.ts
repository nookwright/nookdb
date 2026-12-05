/**
 * `s.from(schema)`: derives a collection's fields from a Zod or Valibot
 * object schema.
 *
 * Introspection is structural: it reads each library's public schema
 * definition objects, so nookdb has no dependency on either library.
 * Supported:
 *
 * - Zod 4 (`zod`, `zod/v4`, `zod/mini`): reads `schema._zod.def`.
 * - Zod 3.24+ (`zod@3`, `zod/v3`): reads `schema._def`.
 * - Valibot 1.x: reads `type`, `pipe`, `wrapped`, `entries`, ... on the
 *   schema objects.
 *
 * Every construct is mapped to the `s.*` builder that stores and checks it
 * the same way, or rejected with a `NookSchemaError` that names the field
 * and the construct. Nothing is silently dropped, with two documented
 * exceptions: string format checks on the id field (nookdb generates and
 * checks ids itself) and metadata such as titles, descriptions and brands.
 */

import { NookSchemaError } from '../errors.js';
import type { AnyBuilder, FieldBuilder, s as sNamespace } from './s.js';

// ── Public types ──────────────────────────────────────────────────────────────

/** A schema `s.from` accepts: any Standard Schema with an output type. */
export interface FromSchemaInput {
  readonly '~standard': {
    readonly vendor: string;
    readonly types?: { readonly output: unknown } | undefined;
  };
}

/** Options of `s.from`. */
export interface FromOptions {
  /**
   * The key of the id field (default `'id'`). It must be a string in the
   * schema and becomes the collection's `s.id()` field.
   */
  readonly id?: string;
}

/** The output type of a Standard Schema. */
type OutputOf<T> = T extends {
  readonly '~standard': { readonly types?: infer X };
}
  ? NonNullable<X> extends { readonly output: infer O }
    ? O
    : never
  : never;

/** A value as nookdb stores it: `Date` becomes its ISO-8601 string. */
export type StoredValue<T> = T extends Date
  ? string
  : T extends readonly (infer U)[]
    ? StoredValue<U>[]
    : T;

/** `true` for an optional key, or one whose value may be `undefined`. */
type IsOptional<D, K extends keyof D> =
  Partial<Pick<D, K>> extends Pick<D, K> ? true : undefined extends D[K] ? true : false;

/**
 * The field-builder map whose `DocOf` is the schema's output type with
 * `Date` mapped to `string`. Optional keys stay optional, without the
 * explicit `| undefined` Zod adds: a stored document never holds
 * `undefined`.
 */
export type FromSchema<TSchema> = FromFields<OutputOf<TSchema>>;

type FromFields<D> = {
  -readonly [K in keyof D & string]-?: FieldBuilder<
    StoredValue<Exclude<D[K], null | undefined>>,
    IsOptional<D, K>,
    null extends D[K] ? true : false
  >;
};

// ── Normalised view of one field ──────────────────────────────────────────────

interface StringNode {
  kind: 'string';
  min?: number;
  max?: number;
  email?: true;
  regex?: RegExp;
  /** ISO date / datetime format: mapped to `s.date()`. */
  date?: true;
}

interface NumberNode {
  kind: 'number';
  int?: true;
  bounds: Bound[];
}

interface Bound {
  side: 'min' | 'max';
  value: number;
  inclusive: boolean;
  /** How the bound was written, for error messages. */
  label: string;
}

type Node =
  | StringNode
  | NumberNode
  | { kind: 'boolean' }
  | { kind: 'date' }
  | { kind: 'enum'; values: string[] }
  | { kind: 'array'; item: Slot }
  /** `null` / `undefined` members of a union. */
  | { kind: 'null' }
  | { kind: 'undefined' };

interface Slot {
  node: Node;
  optional: boolean;
  nullable: boolean;
  defaultFn?: () => unknown;
}

/** Reads one library's schema into a {@link Slot}. */
interface Reader {
  slot(schema: unknown, path: string): Slot;
  /** The entries of a top-level object schema. */
  entries(schema: unknown): [string, unknown][];
  /** Whether the id field's schema is a (non-nullable) string. */
  idCheck(schema: unknown, path: string): void;
}

// ── Errors and small helpers ──────────────────────────────────────────────────

function unsupported(path: string, construct: string, hint = ''): NookSchemaError {
  const where = path === '' ? 'the schema' : `field "${path}"`;
  return new NookSchemaError(
    `s.from: ${where}: ${construct} is not supported${hint === '' ? '' : ` (${hint})`}`,
  );
}

type Obj = Record<string, unknown>;

function isObj(x: unknown): x is Obj {
  return (typeof x === 'object' || typeof x === 'function') && x !== null;
}

function str(x: unknown): string {
  return typeof x === 'string' ? x : (JSON.stringify(x) ?? String(x));
}

function setMin(n: StringNode, v: number): void {
  n.min = n.min === undefined ? v : Math.max(n.min, v);
}

function setMax(n: StringNode, v: number): void {
  n.max = n.max === undefined ? v : Math.min(n.max, v);
}

const ALLOWED_REGEX_FLAGS = new Set(['g', 'u', 'd']);

function checkRegex(re: unknown, path: string): RegExp {
  if (!(re instanceof RegExp)) throw unsupported(path, 'a non-RegExp pattern');
  const bad = [...re.flags].filter((f) => !ALLOWED_REGEX_FLAGS.has(f));
  if (bad.length > 0) {
    throw unsupported(
      path,
      `the regex flag${bad.length > 1 ? 's' : ''} "${bad.join('')}"`,
      'nookdb matches patterns without flags',
    );
  }
  return re;
}

function addRegex(n: StringNode, re: unknown, path: string): void {
  if (n.regex !== undefined) {
    throw unsupported(path, 'more than one regex on a string', 'combine them into one pattern');
  }
  n.regex = checkRegex(re, path);
}

function enumValues(values: unknown[], path: string, what: string): string[] {
  if (values.length === 0) throw unsupported(path, `an empty ${what}`);
  for (const v of values) {
    if (typeof v !== 'string') {
      throw unsupported(
        path,
        `a ${what} with the non-string value ${str(v)}`,
        'enums store strings',
      );
    }
  }
  return values as string[];
}

/** Merges union members: string literals into one enum, or `T | null | undefined`. */
function unionSlot(members: Slot[], path: string): Slot {
  let optional = false;
  let nullable = false;
  const rest: Slot[] = [];
  for (const m of members) {
    if (m.node.kind === 'null') nullable = true;
    else if (m.node.kind === 'undefined') optional = true;
    else rest.push(m);
  }
  for (const m of rest) {
    optional ||= m.optional;
    nullable ||= m.nullable;
    if (m.defaultFn !== undefined) throw unsupported(path, 'a default inside a union');
  }
  const [first, ...others] = rest;
  if (first === undefined) throw unsupported(path, 'a union of only null / undefined');
  if (others.length === 0) return { node: first.node, optional, nullable };
  if (rest.every((m) => m.node.kind === 'enum')) {
    const values = [...new Set(rest.flatMap((m) => (m.node.kind === 'enum' ? m.node.values : [])))];
    return { node: { kind: 'enum', values }, optional, nullable };
  }
  throw unsupported(
    path,
    'a union of non-literal members',
    'only unions of string literals / enums, optionally with null, can be stored',
  );
}

/** Resolves collected number bounds into inclusive min / max. */
function resolveBounds(n: NumberNode, path: string): { min?: number; max?: number } {
  let min: number | undefined;
  let max: number | undefined;
  for (const b of n.bounds) {
    let v = b.value;
    if (!Number.isFinite(v)) throw unsupported(path, `the non-finite bound ${b.label}`);
    if (!b.inclusive) {
      if (n.int !== true) {
        throw unsupported(
          path,
          `the exclusive bound ${b.label} on a non-integer number`,
          'nookdb bounds are inclusive; use an inclusive bound or an integer number',
        );
      }
      v = b.side === 'min' ? Math.floor(v) + 1 : Math.ceil(v) - 1;
    } else if (n.int === true) {
      v = b.side === 'min' ? Math.ceil(v) : Math.floor(v);
    }
    if (b.side === 'min') min = min === undefined ? v : Math.max(min, v);
    else max = max === undefined ? v : Math.min(max, v);
  }
  const out: { min?: number; max?: number } = {};
  if (min !== undefined) out.min = min;
  if (max !== undefined) out.max = max;
  return out;
}

// ── Zod 4 ─────────────────────────────────────────────────────────────────────

function zod4Def(schema: unknown): Obj {
  const zod = isObj(schema) ? schema['_zod'] : undefined;
  const def = isObj(zod) ? zod['def'] : undefined;
  return isObj(def) ? def : {};
}

const zod4: Reader = {
  slot(schema, path) {
    let optional = false;
    let nullable = false;
    let defaultFn: (() => unknown) | undefined;
    let cur = schema;
    for (;;) {
      const def = zod4Def(cur);
      switch (def['type']) {
        case 'optional':
          // `.default()` outside `.optional()` makes the output defined.
          if (defaultFn === undefined) optional = true;
          cur = def['innerType'];
          continue;
        case 'nullable':
          nullable = true;
          cur = def['innerType'];
          continue;
        case 'default':
        case 'prefault':
          defaultFn ??= () => def['defaultValue'];
          cur = def['innerType'];
          continue;
        case 'readonly':
          cur = def['innerType'];
          continue;
        default:
      }
      if (def['type'] === 'union') {
        const options = Array.isArray(def['options']) ? (def['options'] as unknown[]) : [];
        return withWrappers(
          unionSlot(
            options.map((o) => zod4.slot(o, path)),
            path,
          ),
          optional,
          nullable,
          defaultFn,
        );
      }
      return withWrappers(
        { node: zod4Node(def, path), optional: false, nullable: false },
        optional,
        nullable,
        defaultFn,
      );
    }
  },

  entries(schema) {
    const def = zod4Def(schema);
    if (def['type'] !== 'object') throw notAnObject(def['type']);
    const catchall = def['catchall'];
    if (catchall !== undefined && zod4Def(catchall)['type'] !== 'never') {
      throw unsupported('', 'an object that accepts unknown keys (looseObject / catchall)');
    }
    const shape = def['shape'];
    return isObj(shape) ? Object.entries(shape) : [];
  },

  idCheck(schema, path) {
    let cur = schema;
    for (;;) {
      const def = zod4Def(cur);
      const t = def['type'];
      if (t === 'optional' || t === 'default' || t === 'prefault' || t === 'readonly') {
        cur = def['innerType'];
        continue;
      }
      if (t !== 'string') throw idNotString(path, `Zod type "${str(t)}"`);
      return;
    }
  },
};

/** Applies the wrappers read around a base schema to its slot. */
function withWrappers(
  slot: Slot,
  optional: boolean,
  nullable: boolean,
  defaultFn: (() => unknown) | undefined,
): Slot {
  const out: Slot = {
    node: slot.node,
    optional: optional || slot.optional,
    nullable: nullable || slot.nullable,
  };
  if (defaultFn !== undefined) out.defaultFn = defaultFn;
  return out;
}

function zod4Checks(def: Obj): Obj[] {
  const checks = Array.isArray(def['checks']) ? (def['checks'] as unknown[]) : [];
  return checks.map(zod4Def).filter((c) => c !== def);
}

function zod4Node(def: Obj, path: string): Node {
  const type = def['type'];
  switch (type) {
    case 'string': {
      const n: StringNode = { kind: 'string' };
      if (def['check'] === 'string_format') zod4StringFormat(n, def, path);
      for (const c of zod4Checks(def)) {
        switch (c['check']) {
          case 'min_length':
            setMin(n, Number(c['minimum']));
            break;
          case 'max_length':
            setMax(n, Number(c['maximum']));
            break;
          case 'length_equals':
            setMin(n, Number(c['length']));
            setMax(n, Number(c['length']));
            break;
          case 'string_format':
            zod4StringFormat(n, c, path);
            break;
          default:
            throw zod4Check(c, path);
        }
      }
      return n;
    }
    case 'number': {
      const n: NumberNode = { kind: 'number', bounds: [] };
      if (def['check'] === 'number_format') zod4NumberFormat(n, def, path);
      for (const c of zod4Checks(def)) {
        switch (c['check']) {
          case 'greater_than':
          case 'less_than': {
            const value = c['value'];
            if (typeof value !== 'number') throw unsupported(path, 'a non-numeric number bound');
            const inclusive = c['inclusive'] === true;
            const min = c['check'] === 'greater_than';
            n.bounds.push({
              side: min ? 'min' : 'max',
              value,
              inclusive,
              label: `${min ? (inclusive ? '.min' : '.gt') : inclusive ? '.max' : '.lt'}(${String(value)})`,
            });
            break;
          }
          case 'number_format':
            zod4NumberFormat(n, c, path);
            break;
          case 'multiple_of':
            if (c['value'] !== 1) {
              throw unsupported(path, `.multipleOf(${str(c['value'])})`);
            }
            n.int = true;
            break;
          default:
            throw zod4Check(c, path);
        }
      }
      return n;
    }
    case 'boolean':
      rejectZod4Checks(def, path, 'boolean');
      return { kind: 'boolean' };
    case 'date':
      rejectZod4Checks(def, path, 'date');
      return { kind: 'date' };
    case 'enum': {
      const entries = isObj(def['entries']) ? Object.values(def['entries']) : [];
      return { kind: 'enum', values: enumValues(entries, path, 'enum') };
    }
    case 'literal': {
      const values = Array.isArray(def['values']) ? (def['values'] as unknown[]) : [];
      return { kind: 'enum', values: enumValues(values, path, 'literal') };
    }
    case 'null':
      return { kind: 'null' };
    case 'undefined':
      return { kind: 'undefined' };
    case 'array': {
      if (zod4Checks(def).length > 0) {
        throw unsupported(path, 'an array length check', 'nookdb arrays have no length bounds');
      }
      return { kind: 'array', item: zod4.slot(def['element'], `${path}[]`) };
    }
    default:
      throw unsupported(path, zod4Construct(type));
  }
}

function zod4StringFormat(n: StringNode, c: Obj, path: string): void {
  const format = c['format'];
  switch (format) {
    case 'email':
      n.email = true;
      return;
    case 'regex':
      addRegex(n, c['pattern'], path);
      return;
    case 'datetime':
    case 'date':
      n.date = true;
      return;
    default:
      throw unsupported(
        path,
        `the string format "${str(format)}"`,
        'supported formats: email, regex, ISO date and datetime',
      );
  }
}

function zod4NumberFormat(n: NumberNode, c: Obj, path: string): void {
  switch (c['format']) {
    case 'safeint':
      n.int = true;
      return;
    case 'int32':
      n.int = true;
      n.bounds.push({ side: 'min', value: -2147483648, inclusive: true, label: 'int32' });
      n.bounds.push({ side: 'max', value: 2147483647, inclusive: true, label: 'int32' });
      return;
    case 'uint32':
      n.int = true;
      n.bounds.push({ side: 'min', value: 0, inclusive: true, label: 'uint32' });
      n.bounds.push({ side: 'max', value: 4294967295, inclusive: true, label: 'uint32' });
      return;
    case 'float64':
      return;
    default:
      throw unsupported(path, `the number format "${str(c['format'])}"`);
  }
}

function rejectZod4Checks(def: Obj, path: string, what: string): void {
  const [c] = zod4Checks(def);
  if (c !== undefined) throw unsupported(path, `a check on a ${what} (${str(c['check'])})`);
}

function zod4Check(c: Obj, path: string): NookSchemaError {
  switch (c['check']) {
    case 'custom':
      return unsupported(path, 'a refinement (.refine / .superRefine / .check)');
    case 'overwrite':
      return unsupported(path, 'a transforming check (.trim / .toLowerCase / .overwrite ...)');
    default:
      return unsupported(path, `the check "${str(c['check'])}"`);
  }
}

function zod4Construct(type: unknown): string {
  switch (type) {
    case 'object':
      return 'a nested object';
    case 'pipe':
      return 'a pipe or transform';
    case 'transform':
      return 'a transform';
    case 'catch':
      return '.catch()';
    default:
      return `the Zod type "${str(type)}"`;
  }
}

// ── Zod 3 ─────────────────────────────────────────────────────────────────────

function zod3Def(schema: unknown): Obj {
  const def = isObj(schema) ? schema['_def'] : undefined;
  return isObj(def) ? def : {};
}

const zod3: Reader = {
  slot(schema, path) {
    let optional = false;
    let nullable = false;
    let defaultFn: (() => unknown) | undefined;
    let cur = schema;
    for (;;) {
      const def = zod3Def(cur);
      switch (def['typeName']) {
        case 'ZodOptional':
          if (defaultFn === undefined) optional = true;
          cur = def['innerType'];
          continue;
        case 'ZodNullable':
          nullable = true;
          cur = def['innerType'];
          continue;
        case 'ZodDefault': {
          const fn = def['defaultValue'];
          defaultFn ??= typeof fn === 'function' ? () => (fn as () => unknown)() : () => fn;
          cur = def['innerType'];
          continue;
        }
        case 'ZodReadonly':
          cur = def['innerType'];
          continue;
        case 'ZodBranded':
          cur = def['type'];
          continue;
        default:
      }
      if (def['typeName'] === 'ZodUnion') {
        const options = Array.isArray(def['options']) ? (def['options'] as unknown[]) : [];
        return withWrappers(
          unionSlot(
            options.map((o) => zod3.slot(o, path)),
            path,
          ),
          optional,
          nullable,
          defaultFn,
        );
      }
      return withWrappers(
        { node: zod3Node(def, path), optional: false, nullable: false },
        optional,
        nullable,
        defaultFn,
      );
    }
  },

  entries(schema) {
    const def = zod3Def(schema);
    if (def['typeName'] !== 'ZodObject') throw notAnObject(def['typeName']);
    if (def['unknownKeys'] === 'passthrough') {
      throw unsupported('', 'an object that accepts unknown keys (.passthrough())');
    }
    if (zod3Def(def['catchall'])['typeName'] !== 'ZodNever') {
      throw unsupported('', 'an object with a .catchall()');
    }
    const shape = typeof def['shape'] === 'function' ? (def['shape'] as () => unknown)() : {};
    return isObj(shape) ? Object.entries(shape) : [];
  },

  idCheck(schema, path) {
    let cur = schema;
    for (;;) {
      const def = zod3Def(cur);
      const t = def['typeName'];
      if (t === 'ZodOptional' || t === 'ZodDefault' || t === 'ZodReadonly') {
        cur = def['innerType'];
        continue;
      }
      if (t === 'ZodBranded') {
        cur = def['type'];
        continue;
      }
      if (t !== 'ZodString') throw idNotString(path, `Zod type "${str(t)}"`);
      return;
    }
  },
};

function zod3Checks(def: Obj): Obj[] {
  const checks = Array.isArray(def['checks']) ? (def['checks'] as unknown[]) : [];
  return checks.filter(isObj);
}

function zod3Node(def: Obj, path: string): Node {
  const typeName = def['typeName'];
  switch (typeName) {
    case 'ZodString': {
      const n: StringNode = { kind: 'string' };
      for (const c of zod3Checks(def)) {
        const value = Number(c['value']);
        switch (c['kind']) {
          case 'min':
            setMin(n, value);
            break;
          case 'max':
            setMax(n, value);
            break;
          case 'length':
            setMin(n, value);
            setMax(n, value);
            break;
          case 'email':
            n.email = true;
            break;
          case 'regex':
            addRegex(n, c['regex'], path);
            break;
          case 'datetime':
          case 'date':
            n.date = true;
            break;
          case 'trim':
          case 'toLowerCase':
          case 'toUpperCase':
            throw unsupported(path, `the transforming check .${str(c['kind'])}()`);
          default:
            throw unsupported(
              path,
              `the string check .${str(c['kind'])}()`,
              'supported: min, max, length, email, regex, datetime, date',
            );
        }
      }
      return n;
    }
    case 'ZodNumber': {
      const n: NumberNode = { kind: 'number', bounds: [] };
      for (const c of zod3Checks(def)) {
        switch (c['kind']) {
          case 'int':
            n.int = true;
            break;
          case 'min':
          case 'max': {
            const inclusive = c['inclusive'] === true;
            const min = c['kind'] === 'min';
            const value = Number(c['value']);
            n.bounds.push({
              side: min ? 'min' : 'max',
              value,
              inclusive,
              label: `${min ? (inclusive ? '.min' : '.gt') : inclusive ? '.max' : '.lt'}(${String(value)})`,
            });
            break;
          }
          case 'finite':
            break;
          case 'multipleOf':
            if (c['value'] !== 1) throw unsupported(path, `.multipleOf(${str(c['value'])})`);
            n.int = true;
            break;
          default:
            throw unsupported(path, `the number check .${str(c['kind'])}()`);
        }
      }
      return n;
    }
    case 'ZodBoolean':
      return { kind: 'boolean' };
    case 'ZodDate':
      if (zod3Checks(def).length > 0) throw unsupported(path, 'a check on a date');
      return { kind: 'date' };
    case 'ZodEnum':
      return {
        kind: 'enum',
        values: enumValues(
          Array.isArray(def['values']) ? (def['values'] as unknown[]) : [],
          path,
          'enum',
        ),
      };
    case 'ZodNativeEnum': {
      const values = isObj(def['values']) ? Object.values(def['values']) : [];
      return { kind: 'enum', values: enumValues(values, path, 'native enum') };
    }
    case 'ZodLiteral':
      return { kind: 'enum', values: enumValues([def['value']], path, 'literal') };
    case 'ZodNull':
      return { kind: 'null' };
    case 'ZodUndefined':
      return { kind: 'undefined' };
    case 'ZodArray':
      if (def['minLength'] !== null || def['maxLength'] !== null || def['exactLength'] !== null) {
        throw unsupported(path, 'an array length check', 'nookdb arrays have no length bounds');
      }
      return { kind: 'array', item: zod3.slot(def['type'], `${path}[]`) };
    case 'ZodObject':
      return reject(path, 'a nested object');
    case 'ZodEffects':
      return reject(path, 'a refinement, transform or preprocess (ZodEffects)');
    case 'ZodPipeline':
      return reject(path, 'a pipe');
    case 'ZodCatch':
      return reject(path, '.catch()');
    default:
      return reject(path, `the Zod type "${str(typeName)}"`);
  }
}

function reject(path: string, construct: string): never {
  throw unsupported(path, construct);
}

// ── Valibot 1 ─────────────────────────────────────────────────────────────────

/** Valibot actions that carry no validation logic and are ignored. */
const VALIBOT_NEUTRAL_TRANSFORMS = new Set(['brand', 'readonly']);

/** The pipe actions of a Valibot schema (nested pipes flattened). */
function valibotActions(schema: Obj): Obj[] {
  const pipe = schema['pipe'];
  if (!Array.isArray(pipe)) return [];
  const out: Obj[] = [];
  for (const item of pipe as unknown[]) {
    if (!isObj(item) || item === schema) continue;
    if (item['kind'] === 'schema') out.push(...valibotActions(item));
    else if (item['kind'] === 'metadata') continue;
    else if (
      item['kind'] === 'transformation' &&
      VALIBOT_NEUTRAL_TRANSFORMS.has(String(item['type']))
    ) {
      continue;
    } else out.push(item);
  }
  return out;
}

function valibotAction(a: Obj, path: string): NookSchemaError {
  if (a['kind'] === 'transformation') {
    return unsupported(path, `the Valibot transformation "${str(a['type'])}"`);
  }
  if (a['type'] === 'check' || a['type'] === 'custom') {
    return unsupported(path, 'a custom check (v.check / v.custom)');
  }
  return unsupported(path, `the Valibot action "${str(a['type'])}"`);
}

function valibotDefault(schema: Obj): (() => unknown) | undefined {
  if (!('default' in schema) || schema['default'] === undefined) return undefined;
  const d = schema['default'];
  return typeof d === 'function' ? () => (d as () => unknown)() : () => d;
}

const valibot: Reader = {
  slot(schema, path) {
    let optional = false;
    let nullable = false;
    let defaultFn: (() => unknown) | undefined;
    let cur: unknown = schema;
    for (;;) {
      if (!isObj(cur)) throw unsupported(path, 'a non-schema value');
      const type = cur['type'];
      if (
        type === 'optional' ||
        type === 'exact_optional' ||
        type === 'undefinedable' ||
        type === 'nullable' ||
        type === 'nullish'
      ) {
        const [action] = valibotActions(cur);
        if (action !== undefined) throw valibotAction(action, path);
        const d = valibotDefault(cur);
        if (type === 'nullable' || type === 'nullish') {
          nullable = true;
          if (d !== undefined) {
            throw unsupported(
              path,
              `a default on v.${type}()`,
              'it would replace null; nookdb defaults only fill absent fields',
            );
          }
        }
        if (type !== 'nullable' && d === undefined && defaultFn === undefined) optional = true;
        if (d !== undefined) defaultFn ??= d;
        cur = cur['wrapped'];
        continue;
      }
      if (type === 'union') {
        const [action] = valibotActions(cur);
        if (action !== undefined) throw valibotAction(action, path);
        const options = Array.isArray(cur['options']) ? (cur['options'] as unknown[]) : [];
        return withWrappers(
          unionSlot(
            options.map((o) => valibot.slot(o, path)),
            path,
          ),
          optional,
          nullable,
          defaultFn,
        );
      }
      return withWrappers(
        { node: valibotNode(cur, path), optional: false, nullable: false },
        optional,
        nullable,
        defaultFn,
      );
    }
  },

  entries(schema) {
    if (!isObj(schema)) throw notAnObject(typeof schema);
    const type = schema['type'];
    if (type === 'loose_object' || type === 'object_with_rest') {
      throw unsupported('', `an object that accepts unknown keys (v.${String(type)})`);
    }
    if (type !== 'object' && type !== 'strict_object') throw notAnObject(type);
    const [action] = valibotActions(schema);
    if (action !== undefined) throw valibotAction(action, '');
    const entries = schema['entries'];
    return isObj(entries) ? Object.entries(entries) : [];
  },

  idCheck(schema, path) {
    let cur = schema;
    for (;;) {
      if (!isObj(cur)) throw idNotString(path, 'a non-schema value');
      const t = cur['type'];
      if (t === 'optional' || t === 'exact_optional' || t === 'undefinedable') {
        cur = cur['wrapped'];
        continue;
      }
      if (t !== 'string') throw idNotString(path, `Valibot type "${str(t)}"`);
      for (const a of valibotActions(cur)) {
        if (a['kind'] === 'transformation') throw valibotAction(a, path);
      }
      return;
    }
  },
};

function valibotNode(schema: Obj, path: string): Node {
  const type = schema['type'];
  const actions = valibotActions(schema);
  switch (type) {
    case 'string': {
      const n: StringNode = { kind: 'string' };
      for (const a of actions) {
        if (a['kind'] !== 'validation') throw valibotAction(a, path);
        const req = a['requirement'];
        switch (a['type']) {
          case 'min_length':
            setMin(n, Number(req));
            break;
          case 'max_length':
            setMax(n, Number(req));
            break;
          case 'length':
            setMin(n, Number(req));
            setMax(n, Number(req));
            break;
          case 'non_empty':
            setMin(n, 1);
            break;
          case 'email':
            n.email = true;
            break;
          case 'regex':
            addRegex(n, req, path);
            break;
          case 'iso_date':
          case 'iso_date_time':
          case 'iso_timestamp':
            n.date = true;
            break;
          default:
            throw valibotAction(a, path);
        }
      }
      return n;
    }
    case 'number': {
      const n: NumberNode = { kind: 'number', bounds: [] };
      for (const a of actions) {
        if (a['kind'] !== 'validation') throw valibotAction(a, path);
        const t = a['type'];
        const req = a['requirement'];
        switch (t) {
          case 'min_value':
          case 'max_value':
          case 'gt_value':
          case 'lt_value': {
            if (typeof req !== 'number') throw unsupported(path, 'a non-numeric number bound');
            const min = t === 'min_value' || t === 'gt_value';
            const inclusive = t === 'min_value' || t === 'max_value';
            n.bounds.push({
              side: min ? 'min' : 'max',
              value: req,
              inclusive,
              label: `v.${t === 'min_value' ? 'minValue' : t === 'max_value' ? 'maxValue' : t === 'gt_value' ? 'gtValue' : 'ltValue'}(${String(req)})`,
            });
            break;
          }
          case 'integer':
          case 'safe_integer':
            n.int = true;
            break;
          case 'finite':
            break;
          case 'multiple_of':
            if (req !== 1) throw unsupported(path, `v.multipleOf(${str(req)})`);
            n.int = true;
            break;
          default:
            throw valibotAction(a, path);
        }
      }
      return n;
    }
    case 'boolean':
    case 'date': {
      const [a] = actions;
      if (a !== undefined) throw valibotAction(a, path);
      return { kind: type };
    }
    case 'picklist':
    case 'enum': {
      const [a] = actions;
      if (a !== undefined) throw valibotAction(a, path);
      const options = Array.isArray(schema['options']) ? (schema['options'] as unknown[]) : [];
      return { kind: 'enum', values: enumValues(options, path, type) };
    }
    case 'literal':
      return { kind: 'enum', values: enumValues([schema['literal']], path, 'literal') };
    case 'null':
      return { kind: 'null' };
    case 'undefined':
      return { kind: 'undefined' };
    case 'array': {
      const [a] = actions;
      if (a !== undefined) {
        throw a['kind'] === 'validation'
          ? unsupported(path, 'an array length check', 'nookdb arrays have no length bounds')
          : valibotAction(a, path);
      }
      return { kind: 'array', item: valibot.slot(schema['item'], `${path}[]`) };
    }
    case 'object':
    case 'strict_object':
    case 'loose_object':
    case 'object_with_rest':
      return reject(path, 'a nested object');
    default:
      return reject(path, `the Valibot type "${str(type)}"`);
  }
}

// ── Library detection ─────────────────────────────────────────────────────────

function notAnObject(type: unknown): NookSchemaError {
  return new NookSchemaError(
    `s.from: expected an object schema (z.object / v.object), got ${str(type ?? 'something else')}`,
  );
}

function idNotString(path: string, got: string): NookSchemaError {
  return new NookSchemaError(
    `s.from: the id field "${path}" must be a non-nullable string schema, got ${got}`,
  );
}

function readerFor(schema: unknown): Reader {
  if (!isObj(schema)) {
    throw new NookSchemaError('s.from: expected a Zod or Valibot object schema');
  }
  if (isObj(schema['_zod'])) return zod4;
  if (isObj(schema['_def']) && typeof zod3Def(schema)['typeName'] === 'string') return zod3;
  const std = schema['~standard'];
  if (isObj(std) && std['vendor'] === 'valibot') return valibot;
  const vendor = isObj(std) ? std['vendor'] : undefined;
  throw new NookSchemaError(
    `s.from: unsupported schema library${typeof vendor === 'string' ? ` "${vendor}"` : ''}; supported: Zod 3.24+, Zod 4, Valibot 1`,
  );
}

// ── Building `s.*` fields ─────────────────────────────────────────────────────

type Kit = typeof sNamespace;

function buildNode(kit: Kit, node: Node, path: string): AnyBuilder {
  switch (node.kind) {
    case 'string': {
      if (node.date === true) {
        if (
          node.min !== undefined ||
          node.max !== undefined ||
          node.email === true ||
          node.regex !== undefined
        ) {
          throw unsupported(path, 'other checks combined with an ISO date / datetime format');
        }
        return kit.date();
      }
      let b = kit.string();
      if (node.min !== undefined) b = b.min(node.min);
      if (node.max !== undefined) b = b.max(node.max);
      if (node.email === true) b = b.email();
      if (node.regex !== undefined) b = b.regex(node.regex);
      return b;
    }
    case 'number': {
      let b = kit.number();
      if (node.int === true) b = b.int();
      const { min, max } = resolveBounds(node, path);
      if (min !== undefined) b = b.min(min);
      if (max !== undefined) b = b.max(max);
      return b;
    }
    case 'boolean':
      return kit.boolean();
    case 'date':
      return kit.date();
    case 'enum':
      return kit.enum(node.values);
    case 'array': {
      const item = node.item;
      if (item.optional) {
        throw unsupported(`${path}[]`, 'an optional array item', 'arrays cannot hold undefined');
      }
      if (item.defaultFn !== undefined)
        throw unsupported(`${path}[]`, 'a default on an array item');
      let ib = buildNode(kit, item.node, `${path}[]`);
      if (item.nullable) ib = ib.nullable();
      return kit.array(ib);
    }
    case 'null':
    case 'undefined':
      throw unsupported(path, `a ${node.kind}-only schema`);
  }
}

function buildField(kit: Kit, slot: Slot, path: string): AnyBuilder {
  let b = buildNode(kit, slot.node, path);
  if (slot.nullable) b = b.nullable();
  if (slot.optional) b = b.optional();
  if (slot.defaultFn !== undefined) b = b.default(slot.defaultFn);
  return b;
}

/**
 * Builds the field map for `s.from`. `kit` is the `s` namespace (passed in
 * so this module does not import `s.ts` at runtime).
 */
export function fromSchema(
  kit: Kit,
  schema: unknown,
  options: FromOptions = {},
): Record<string, AnyBuilder> {
  const reader = readerFor(schema);
  const idKey = options.id ?? 'id';
  const entries = reader.entries(schema);
  const fields: Record<string, AnyBuilder> = {};
  let sawId = false;
  for (const [key, field] of entries) {
    if (key === idKey) {
      reader.idCheck(field, key);
      fields[key] = kit.id();
      sawId = true;
      continue;
    }
    fields[key] = buildField(kit, reader.slot(field, key), key);
  }
  if (!sawId) {
    throw new NookSchemaError(
      `s.from: the schema has no "${idKey}" key; add a string "${idKey}" field, or pass { id: '<key>' } to name the id field`,
    );
  }
  return fields;
}
