import { s, toDescriptor, type AnyBuilder, type SchemaShape } from 'nookdb/schema';
import type { RawCollection, RawDescriptor, RawField } from './describe.js';

/**
 * Deterministic JSON: object keys sorted at every level, arrays in order.
 * Two descriptors are the same schema when their canonical forms are equal.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
    .join(',')}}`;
}

type Chain = AnyBuilder & Record<string, (...args: unknown[]) => AnyBuilder>;

function call(builder: AnyBuilder, method: string, ...args: unknown[]): AnyBuilder {
  const fn = (builder as Chain)[method];
  if (typeof fn !== 'function') {
    throw new Error(`cannot rebuild the schema: '${method}' is not available on this field type`);
  }
  return fn.apply(builder, args);
}

function fieldBuilder(raw: RawField): AnyBuilder {
  let b: AnyBuilder;
  switch (raw.type) {
    case 'id':
      b = s.id();
      break;
    case 'string':
      b = s.string();
      break;
    case 'number':
      b = s.number();
      break;
    case 'boolean':
      b = s.boolean();
      break;
    case 'date':
      b = s.date();
      break;
    case 'enum':
      b = s.enum(raw.variants ?? []);
      break;
    case 'array':
      if (raw.items === undefined) throw new Error(`array field '${raw.name}' has no item type`);
      b = s.array(fieldBuilder(raw.items));
      break;
    case 'ref': {
      if (raw.ref === undefined) throw new Error(`ref field '${raw.name}' has no target`);
      const options: Record<string, string> = {};
      if (raw.ref.onDelete !== undefined) options.onDelete = raw.ref.onDelete;
      if (raw.ref.as !== undefined) options.as = raw.ref.as;
      b = s.ref(raw.ref.collection, options as never);
      break;
    }
    case 'attachment':
      b = s.attachment();
      break;
    default:
      throw new Error(`cannot rebuild the schema: unknown field type '${raw.type}'`);
  }
  // Type-specific modifiers first, then optional / nullable (chain terminators).
  if (raw.int === true) b = call(b, 'int');
  if (raw.email === true) b = call(b, 'email');
  if (raw.min !== undefined) b = call(b, 'min', raw.min);
  if (raw.max !== undefined) b = call(b, 'max', raw.max);
  if (raw.regex !== undefined) b = call(b, 'regex', new RegExp(raw.regex));
  if (raw.searchable === true) b = call(b, 'searchable');
  if (raw.maxSize !== undefined) b = call(b, 'maxSize', raw.maxSize);
  if (raw.accept !== undefined) b = call(b, 'accept', raw.accept);
  if (raw.optional === true) b = call(b, 'optional');
  if (raw.nullable === true) b = call(b, 'nullable');
  return b;
}

interface Rebuildable {
  index(fields: string | string[]): Rebuildable;
  uniqueIndex(fields: string | string[]): Rebuildable;
  timestamps(options: { createdAt: string | false; updatedAt: string | false }): Rebuildable;
}

function collectionBuilder(raw: RawCollection): unknown {
  const tsNames = new Set(
    [raw.timestamps?.createdAt, raw.timestamps?.updatedAt].filter(
      (n): n is string => typeof n === 'string',
    ),
  );
  const fields: Record<string, AnyBuilder> = {};
  for (const f of raw.fields) {
    if (tsNames.has(f.name)) continue;
    fields[f.name] = fieldBuilder(f);
  }
  let coll = s.collection(fields) as unknown as Rebuildable;
  if (raw.timestamps !== undefined) {
    coll = coll.timestamps({
      createdAt: raw.timestamps.createdAt ?? false,
      updatedAt: raw.timestamps.updatedAt ?? false,
    });
  }
  for (const ix of raw.indexes) {
    const target = 'field' in ix ? ix.field : [...ix.fields];
    coll = ix.unique ? coll.uniqueIndex(target) : coll.index(target);
  }
  return coll;
}

/**
 * Rebuilds a schema (real `s.*` builders) from its descriptor, so a tool that
 * only has the descriptor can validate documents with the collections'
 * Standard Schema validators and connect to an Electron host. `.default()`
 * values are not part of a descriptor and are not rebuilt.
 *
 * @throws {Error} when the descriptor uses something that cannot be rebuilt,
 *   or the rebuilt schema does not produce the same descriptor.
 */
export function schemaFromDescriptor(descriptor: RawDescriptor): SchemaShape {
  const schema: Record<string, unknown> = {};
  for (const [name, raw] of Object.entries(descriptor)) {
    schema[name] = collectionBuilder(raw);
  }
  const rebuilt = canonicalJson(JSON.parse(toDescriptor(schema as never)));
  if (rebuilt !== canonicalJson(descriptor)) {
    throw new Error(
      'cannot rebuild the schema from its descriptor: the result differs (is Studio older than the app?)',
    );
  }
  return schema as SchemaShape;
}
