/**
 * Relations between collections (`s.ref`): the types `include` uses and a
 * runtime view of a collection's relations.
 *
 * The Rust core is the authority on relations (it derives relation names,
 * checks targets and applies `include`); this module mirrors its naming
 * rule so the TypeScript types and the Electron host agree with it.
 */

import type { RelationName } from './schema/s.js';

/** Flattens an intersection into one object type. */
type Simplify<T> = T extends infer O ? { [K in keyof O]: O[K] } : never;

/**
 * Relation name → the value `include` adds for it: the related document
 * type, `| null` for an optional or nullable reference.
 */
export type RelationMap = Record<string, unknown>;

/** The relation names of a collection that `include` accepts. */
export type IncludeKey<TRel> = keyof TRel & string;

/**
 * The relations of collection `K` of schema `TSchema`, as a
 * {@link RelationMap}. Reads the `$refs` phantom of the collection builder.
 */
export type RelationsOf<TSchema, K extends keyof TSchema> = TSchema[K] extends {
  readonly $refs: infer R;
}
  ? {
      [N in keyof R]: R[N] extends { readonly target: infer T; readonly nullable: infer Nu }
        ? T extends keyof TSchema
          ? TSchema[T] extends { readonly $type: infer D }
            ? D | (Nu extends true ? null : never)
            : never
          : never
        : never;
    }
  : Record<never, never>;

/**
 * A document of type `TDoc` with the relations `I` included: each included
 * relation's document is added under the relation name (replacing the field
 * when the relation is named like its field). `TDoc` itself when nothing is
 * included.
 */
export type WithIncluded<TDoc, TRel, I extends readonly PropertyKey[]> = [I[number]] extends [
  never,
]
  ? TDoc
  : Simplify<Omit<TDoc, I[number]> & { [K in I[number] & keyof TRel]: TRel[K] }>;

/** One relation of a collection, as {@link relationsOf} reports it. */
export interface RelationInfo {
  /** The reference field. */
  field: string;
  /** The referenced collection. */
  collection: string;
}

/** The builder state members read here. */
interface RefFieldView {
  readonly _state: {
    readonly type: string;
    readonly ref?: { readonly collection: string; readonly as?: string };
  };
}

/**
 * The default relation name of a reference field (same rule as the core):
 * the field name without a trailing `_id` or `Id`, or the field name itself
 * when it has no such suffix (or nothing would be left).
 */
export function relationName<K extends string>(field: K): RelationName<K> {
  for (const suffix of ['_id', 'Id']) {
    if (field.endsWith(suffix) && field.length > suffix.length) {
      return field.slice(0, -suffix.length) as RelationName<K>;
    }
  }
  return field as RelationName<K>;
}

/**
 * The relations of a collection builder: relation name → its field and
 * target collection.
 */
export function relationsOf(builder: {
  readonly _fields: Readonly<Record<string, unknown>>;
}): Map<string, RelationInfo> {
  const out = new Map<string, RelationInfo>();
  for (const [field, b] of Object.entries(builder._fields)) {
    const ref = (b as RefFieldView)._state.ref;
    if (ref === undefined) continue;
    out.set(ref.as ?? relationName(field), { field, collection: ref.collection });
  }
  return out;
}
