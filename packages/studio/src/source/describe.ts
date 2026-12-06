import type { CollectionInfo, FieldInfo, IndexInfo } from './types.js';

/** A field of the schema descriptor (`toDescriptor(schema)`). */
export interface RawField {
  name: string;
  type: string;
  optional?: boolean;
  nullable?: boolean;
  min?: number;
  max?: number;
  int?: boolean;
  email?: boolean;
  regex?: string;
  variants?: string[];
  items?: RawField;
  searchable?: boolean;
  ref?: { collection: string; onDelete?: string; as?: string };
  /** Largest content of an attachment field, in bytes. */
  maxSize?: number;
  /** MIME patterns an attachment field accepts. */
  accept?: string[];
}

/** An index of the schema descriptor. */
export type RawIndex = { field: string; unique: boolean } | { fields: string[]; unique: boolean };

/** A collection of the schema descriptor. */
export interface RawCollection {
  idField: string;
  fields: RawField[];
  indexes: RawIndex[];
  timestamps?: { createdAt: string | null; updatedAt: string | null };
}

/** The schema descriptor: collection name → collection. */
export type RawDescriptor = Record<string, RawCollection>;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Parses a descriptor JSON string (what `toDescriptor` returns).
 *
 * @throws {Error} when it is not a descriptor.
 */
export function parseDescriptor(json: string): RawDescriptor {
  const parsed: unknown = JSON.parse(json);
  if (!isRecord(parsed)) throw new Error('schema descriptor must be an object');
  for (const [name, coll] of Object.entries(parsed)) {
    if (!isRecord(coll) || typeof coll.idField !== 'string' || !Array.isArray(coll.fields)) {
      throw new Error(`schema descriptor: collection '${name}' is malformed`);
    }
  }
  return parsed as RawDescriptor;
}

/** The relation name of a reference field: `authorId` → `author` (mirror of the core). */
export function relationNameOf(field: string): string {
  for (const suffix of ['_id', 'Id']) {
    if (field.endsWith(suffix) && field.length > suffix.length) {
      return field.slice(0, -suffix.length);
    }
  }
  return field;
}

function constraintsOf(f: RawField): string[] {
  const out: string[] = [];
  if (f.int === true) out.push('int');
  if (f.email === true) out.push('email');
  const unit = f.type === 'string' ? ' chars' : f.type === 'array' ? ' items' : '';
  if (f.min !== undefined) out.push(`min ${String(f.min)}${unit}`);
  if (f.max !== undefined) out.push(`max ${String(f.max)}${unit}`);
  if (f.regex !== undefined) out.push(`/${f.regex}/`);
  if (f.maxSize !== undefined) out.push(`max ${String(f.maxSize)} bytes`);
  if (f.accept !== undefined && f.accept.length > 0) out.push(`accept ${f.accept.join(', ')}`);
  return out;
}

function itemTypeOf(f: RawField): string {
  if (f.type === 'array' && f.items !== undefined) return `${itemTypeOf(f.items)}[]`;
  if (f.type === 'enum' && f.variants !== undefined)
    return f.variants.map((v) => `'${v}'`).join(' | ');
  return f.type;
}

/** Describes every collection of a descriptor, sorted by name. */
export function describeCollections(descriptor: RawDescriptor): CollectionInfo[] {
  return Object.keys(descriptor)
    .sort()
    .map((name) => describeCollection(name, descriptor[name]!));
}

/** Describes one collection of a descriptor. */
export function describeCollection(name: string, raw: RawCollection): CollectionInfo {
  const ts = raw.timestamps ?? null;
  const fields: FieldInfo[] = raw.fields.map((f) => {
    const info: FieldInfo = {
      name: f.name,
      type: f.type,
      optional: f.optional === true,
      nullable: f.nullable === true,
      constraints: constraintsOf(f),
      searchable: f.searchable === true,
    };
    if (f.variants !== undefined) info.variants = [...f.variants];
    if (f.type === 'array' && f.items !== undefined) {
      info.items = itemTypeOf(f.items);
      const itemConstraints = constraintsOf(f.items);
      if (itemConstraints.length > 0) info.constraints.push(`items: ${itemConstraints.join(', ')}`);
    }
    if (f.ref !== undefined) {
      info.ref = {
        collection: f.ref.collection,
        onDelete: f.ref.onDelete ?? 'restrict',
        as: f.ref.as ?? relationNameOf(f.name),
      };
    }
    if (ts !== null && ts.createdAt === f.name) info.timestamp = 'createdAt';
    if (ts !== null && ts.updatedAt === f.name) info.timestamp = 'updatedAt';
    return info;
  });

  const indexes: IndexInfo[] = raw.indexes.map((ix) => ({
    fields: 'field' in ix ? [ix.field] : [...ix.fields],
    unique: ix.unique,
    origin: 'declared',
  }));
  // Reference fields are indexed by the core on their own.
  for (const f of raw.fields) {
    if (f.ref === undefined) continue;
    const covered = indexes.some((ix) => ix.fields.length === 1 && ix.fields[0] === f.name);
    if (!covered) indexes.push({ fields: [f.name], unique: false, origin: 'ref' });
  }

  return {
    name,
    idField: raw.idField,
    fields,
    indexes,
    searchable: raw.fields.filter((f) => f.searchable === true).map((f) => f.name),
    timestamps: ts === null ? null : { createdAt: ts.createdAt, updatedAt: ts.updatedAt },
  };
}
