/**
 * `s.*` schema DSL — builds a JSON descriptor compatible with the Rust
 * `SchemaIr::compile` serde contract (see `crates/nookdb-core/src/schema/ir.rs`).
 *
 * The emitted descriptor shape is:
 *   `{ [collectionName]: { idField, fields: RawField[], indexes: RawIndex[], timestamps? } }`
 *
 * Only flags that are set/true (or min/max when provided) are included in the
 * emitted field object so that `toContainEqual` exact-matches work and Rust
 * `#[serde(default)]` fields stay at their defaults.
 *
 * Schema is the single source of truth: the inferred TypeScript document type
 * derives from the builders via the `$type` phantom — there is **no type
 * duplication**. `typeof
 * schema.users.$type` resolves to the real document shape; the
 * inference-carrying surface (`s.collection` / `toDescriptor`) is
 * generic-preserving so the typed collection proxy can recover each
 * collection's literal field map.
 */

import type { AttachmentMeta } from '../attachments.js';
import { NookSchemaError } from '../errors.js';
import { fromSchema } from './from.js';
import type { FromOptions, FromSchema, FromSchemaInput } from './from.js';
import type { StandardSchemaV1 } from './standard-schema.js';
import { collectionStandard, fieldStandard } from './validate.js';

// ── Raw descriptor types (mirror of ir.rs serde structs) ─────────────────────

interface RawField {
  name: string;
  type: string;
  optional?: true;
  nullable?: true;
  min?: number;
  max?: number;
  int?: true;
  email?: true;
  regex?: string;
  variants?: string[];
  items?: RawField;
  searchable?: true;
  plaintext?: true;
  ref?: RawRef;
  maxSize?: number;
  accept?: string[];
}

/** Target of a `ref` field (mirror of `RawRef` in ir.rs). */
interface RawRef {
  collection: string;
  onDelete?: OnDelete;
  as?: string;
}

/** `{ field }` for a single-field index, `{ fields }` for a composite one. */
type RawIndex = { field: string; unique: boolean } | { fields: string[]; unique: boolean };

/** The fields `.timestamps()` maintains; `null` disables one. */
interface RawTimestamps {
  createdAt: string | null;
  updatedAt: string | null;
}

interface RawCollection {
  idField: string;
  fields: RawField[];
  indexes: RawIndex[];
  timestamps?: RawTimestamps;
}

type RawDescriptor = Record<string, RawCollection>;

// ── Field builder state ───────────────────────────────────────────────────────

interface FieldState {
  type: string;
  optional?: true;
  nullable?: true;
  min?: number;
  max?: number;
  int?: true;
  email?: true;
  regex?: string;
  variants?: string[];
  searchable?: true;
  plaintext?: true;
  defaultVal?: unknown;
  /**
   * Item builder of an `array` field. Kept in the state (not only on the
   * `ArrayBuilder` instance) so it survives `.optional()` / `.nullable()` /
   * `.default()`, which return a plain `FieldBuilder`.
   */
  itemBuilder?: FieldBuilder<unknown, boolean, boolean>;
  /** Target of an `s.ref(...)` field. */
  ref?: RawRef;
  /** Largest content of an `s.attachment()` field, in bytes. */
  maxSize?: number;
  /** MIME patterns an `s.attachment()` field accepts. */
  accept?: string[];
}

// ── Shared chainable builder methods ─────────────────────────────────────────

/**
 * Base builder that carries the accumulated field state plus phantom type
 * parameters that thread the modifier state into the *type* (not just the
 * runtime `_state`):
 *
 * - `TOut`  — the base TypeScript value type this builder infers
 *   (e.g. `string` for {@link StringBuilder}, the literal union for
 *   {@link EnumBuilder}). Carried by the `_out` phantom (zero runtime).
 * - `Opt`   — `true` once `.optional()` has been called ⇒ the field becomes
 *   an OPTIONAL KEY in {@link DocOf} (`{ k?: T }`,
 *   `exactOptionalPropertyTypes`-correct).
 * - `Null`  — `true` once `.nullable()` has been called ⇒ the field's value
 *   type becomes `T | null` in {@link DocOf}.
 *
 * `.min/.max/.email/.int/.default` deliberately do NOT change the inferred
 * TS type. Runtime accumulation (`_state`) is unchanged — only the builder's
 * TYPE threads the modifier.
 *
 * `.optional()` / `.nullable()` are chain *terminators*: they return a
 * base-typed `FieldBuilder<TOut, …>` (subclass-specific methods like
 * `.email()` / `.int()` are applied before them, mirroring the canonical
 * `s.number().int().min(0).optional()` order). Returning the base type — not
 * a subclass-conditional re-stamp — avoids F-bounded circularity and the
 * structural-collision between identically-shaped builders, while
 * {@link DocOf} still recovers the full document type because it reads only
 * the `_out` / `_opt` / `_null` phantoms (subclass identity is irrelevant to
 * inference).
 */
class FieldBuilder<TOut, Opt extends boolean = false, Null extends boolean = false> {
  /** @internal */ readonly _state: FieldState;

  /**
   * Compile-time phantom carrying this builder's inferred base value type.
   * `declare` ⇒ zero JavaScript emission; never serialized, never read at
   * runtime. Used only by {@link DocOf} to derive the document shape.
   */
  declare readonly _out: TOut;
  /** Compile-time phantom: `true` iff `.optional()` was applied. */
  declare readonly _opt: Opt;
  /** Compile-time phantom: `true` iff `.nullable()` was applied. */
  declare readonly _null: Null;

  constructor(state: FieldState) {
    this._state = state;
  }

  optional(): FieldBuilder<TOut, true, Null> {
    return new FieldBuilder<TOut, true, Null>({ ...this._state, optional: true });
  }

  nullable(): FieldBuilder<TOut, Opt, true> {
    return new FieldBuilder<TOut, Opt, true>({ ...this._state, nullable: true });
  }

  default(val: unknown): FieldBuilder<TOut, Opt, Null> {
    return new FieldBuilder<TOut, Opt, Null>({ ...this._state, defaultVal: val });
  }

  /**
   * On a database opened with `encryption`, keeps this field's index and
   * full-text search entries unencrypted, so range queries, `$startsWith`,
   * sorting through an index and full-text search work on it. The document
   * itself stays encrypted, but the field's indexed values (or words) are
   * readable in the file. Without it, an indexed field on an encrypted
   * database is indexed by a keyed hash: equality and `$in` only.
   *
   * Has no effect on an unencrypted database, and none on the id field,
   * whose values are always hidden. Chain it anywhere: it keeps the
   * builder's type.
   */
  plaintext(): this {
    const copy = Object.create(Object.getPrototypeOf(this) as object) as this;
    return Object.assign(copy, this, { _state: { ...this._state, plaintext: true } });
  }

  /**
   * Standard Schema v1 interface: validates one value of this field with the
   * rules the core applies on write. `undefined` is an absent field: it is
   * filled with the `.default(...)`, accepted when the field is optional,
   * and reported as `Required` otherwise.
   */
  get '~standard'(): StandardSchemaV1.Props<FieldValueOf<TOut, Opt, Null>> {
    return fieldStandard<FieldValueOf<TOut, Opt, Null>, FieldValueOf<TOut, Opt, Null>>(this);
  }
}

/** The value a field slot holds: `| null` when nullable, `| undefined` when optional. */
type FieldValueOf<TOut, Opt extends boolean, Null extends boolean> =
  TOut | (Null extends true ? null : never) | (Opt extends true ? undefined : never);

// ── Typed builder subclasses ──────────────────────────────────────────────────
//
// Each subclass fixes its `TOut` (the base inferred value type). `TOut` for
// `date` is `string`: a date is stored as an ISO-8601 string and reads
// return that string unchanged (documents are plain JSON), so the inferred
// type matches what a read actually yields. A `Date` produced by a
// `.default(...)` function is serialised to ISO-8601 before the write.

class IdBuilder extends FieldBuilder<string> {
  constructor(state: FieldState = { type: 'id' }) {
    super(state);
  }
}

class StringBuilder extends FieldBuilder<string> {
  constructor(state: FieldState = { type: 'string' }) {
    super(state);
  }

  email(): StringBuilder {
    return new StringBuilder({ ...this._state, email: true });
  }

  min(value: number): StringBuilder {
    return new StringBuilder({ ...this._state, min: value });
  }

  max(value: number): StringBuilder {
    return new StringBuilder({ ...this._state, max: value });
  }

  regex(re: RegExp): StringBuilder {
    return new StringBuilder({ ...this._state, regex: re.source });
  }

  /**
   * Indexes the field for full-text search (`collection.search`,
   * `liveSearch`). The index is kept in step with every write, and built
   * for existing documents the next time the database opens.
   */
  searchable(): StringBuilder {
    return new StringBuilder({ ...this._state, searchable: true });
  }
}

class NumberBuilder extends FieldBuilder<number> {
  constructor(state: FieldState = { type: 'number' }) {
    super(state);
  }

  int(): NumberBuilder {
    return new NumberBuilder({ ...this._state, int: true });
  }

  min(value: number): NumberBuilder {
    return new NumberBuilder({ ...this._state, min: value });
  }

  max(value: number): NumberBuilder {
    return new NumberBuilder({ ...this._state, max: value });
  }
}

class BooleanBuilder extends FieldBuilder<boolean> {
  constructor(state: FieldState = { type: 'boolean' }) {
    super(state);
  }
}

/**
 * `TVariant` is the literal union of the enum's variants (e.g.
 * `'admin' | 'user'`) — preserved end-to-end so `$type` infers the union,
 * not `string`.
 */
class EnumBuilder<TVariant extends string> extends FieldBuilder<TVariant> {
  constructor(state: FieldState) {
    super(state);
  }
}

/** An ISO-8601 date/datetime string (e.g. `new Date().toISOString()`). */
class DateBuilder extends FieldBuilder<string> {
  constructor(state: FieldState = { type: 'date' }) {
    super(state);
  }
}

/**
 * What deleting a referenced document does to the documents that reference
 * it: `'restrict'` (the default) refuses the delete, `'cascade'` deletes them
 * too, `'setNull'` sets their reference to `null` (needs `.nullable()`).
 */
export type OnDelete = 'restrict' | 'cascade' | 'setNull';

/** Options of {@link s.ref}. */
export interface RefOptions<TAs extends string = string> {
  /** What deleting the referenced document does (default `'restrict'`). */
  onDelete?: OnDelete;
  /**
   * The relation name, used by `include` and as the key the related
   * document is returned under. Defaults to the field name without a
   * trailing `Id` / `_id` (`authorId` → `author`), or the field name itself.
   */
  as?: TAs;
}

/**
 * A reference to a document of the collection `TTarget`: stores that
 * document's id (a string). `TAs` is the relation name given with `as`
 * (`never` when derived from the field name).
 *
 * `.optional()` / `.nullable()` keep the reference (they return a
 * `RefBuilder`), so `include` types the related document as `T | null`.
 */
class RefBuilder<
  TTarget extends string,
  Opt extends boolean = false,
  Null extends boolean = false,
  TAs extends string = never,
> extends FieldBuilder<string, Opt, Null> {
  /** Compile-time phantom: the target collection and the explicit relation name. */
  declare readonly _ref: { readonly target: TTarget; readonly as: TAs };

  constructor(state: FieldState) {
    super(state);
  }

  override optional(): RefBuilder<TTarget, true, Null, TAs> {
    return new RefBuilder<TTarget, true, Null, TAs>({ ...this._state, optional: true });
  }

  override nullable(): RefBuilder<TTarget, Opt, true, TAs> {
    return new RefBuilder<TTarget, Opt, true, TAs>({ ...this._state, nullable: true });
  }

  override default(val: unknown): RefBuilder<TTarget, Opt, Null, TAs> {
    return new RefBuilder<TTarget, Opt, Null, TAs>({ ...this._state, defaultVal: val });
  }
}

/** `type/subtype`, `type/*` or `*\/*` (mirror of `is_mime_pattern` in the core). */
const MIME_PATTERN = /^(\*\/\*|[A-Za-z0-9!#$&^_.+-]+\/(\*|[A-Za-z0-9!#$&^_.+-]+))$/;

/**
 * A file attachment: the document holds its metadata
 * ({@link AttachmentMeta}), the content is stored separately and written
 * with `collection.putAttachment(...)`. The field must be `.optional()` or
 * `.nullable()`, since a document exists before its attachment is put.
 *
 * `.optional()` / `.nullable()` keep the builder, so `.maxSize()` and
 * `.accept()` can come before or after them.
 */
class AttachmentBuilder<
  Opt extends boolean = false,
  Null extends boolean = false,
> extends FieldBuilder<AttachmentMeta, Opt, Null> {
  constructor(state: FieldState = { type: 'attachment' }) {
    super(state);
  }

  /**
   * The largest content this field accepts, in bytes. The database-wide
   * limit (`open(..., { maxAttachmentSize })`, 64 MiB by default) applies
   * too; the smaller one wins.
   */
  maxSize(bytes: number): AttachmentBuilder<Opt, Null> {
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw new NookSchemaError(
        `s.attachment().maxSize(bytes): bytes must be a non-negative integer, got ${String(bytes)}`,
      );
    }
    return new AttachmentBuilder<Opt, Null>({ ...this._state, maxSize: bytes });
  }

  /**
   * The MIME types this field accepts: `'image/png'`, `'image/*'` or
   * `'*\/*'`. A put with another type fails with `NookInvalidArgError`.
   */
  accept(patterns: readonly string[]): AttachmentBuilder<Opt, Null> {
    for (const p of patterns) {
      if (typeof p !== 'string' || !MIME_PATTERN.test(p)) {
        throw new NookSchemaError(
          `s.attachment().accept(...): invalid MIME pattern ${JSON.stringify(p)} (expected type/subtype, type/* or */*)`,
        );
      }
    }
    return new AttachmentBuilder<Opt, Null>({ ...this._state, accept: [...patterns] });
  }

  override optional(): AttachmentBuilder<true, Null> {
    return new AttachmentBuilder<true, Null>({ ...this._state, optional: true });
  }

  override nullable(): AttachmentBuilder<Opt, true> {
    return new AttachmentBuilder<Opt, true>({ ...this._state, nullable: true });
  }
}

const ON_DELETE: readonly string[] = ['restrict', 'cascade', 'setNull'] satisfies OnDelete[];

/**
 * `TItem` is the inner builder; the inferred TS value is `TItem['_out'][]`.
 */
class ArrayBuilder<TItem extends FieldBuilder<unknown, boolean, boolean>> extends FieldBuilder<
  TItem['_out'][]
> {
  /** @internal — the item builder for descriptor recursion */
  readonly _itemBuilder: TItem;

  constructor(itemBuilder: TItem, state?: FieldState) {
    super(state ?? { type: 'array', itemBuilder });
    this._itemBuilder = itemBuilder;
  }

  /**
   * Indexes an array of strings for full-text search: every item is
   * searched, and a phrase never spans two items. Only available on
   * `s.array(s.string())`.
   */
  searchable(this: ArrayBuilder<StringBuilder>): ArrayBuilder<StringBuilder> {
    return new ArrayBuilder(this._itemBuilder, { ...this._state, searchable: true });
  }
}

// ── AnyBuilder union (what a field slot in s.collection() can hold) ───────────
//
// The base `FieldBuilder<…>` covers `.optional()` / `.nullable()` chain
// terminators (which return the base type by design — see FieldBuilder doc).

export type AnyBuilder = FieldBuilder<unknown, boolean, boolean>;

type Fields = Record<string, AnyBuilder>;

// ── Builder → document-type inference ─────────────────────────────────────────

/** The inferred value type of a single builder, with `| null` if nullable. */
type ValueOf<B> = B extends { readonly _out: infer T; readonly _null: infer N }
  ? N extends true
    ? T | null
    : T
  : never;

/** Keys whose builder has `_opt === true` (become optional keys via `?`). */
type OptionalKeys<TFields> = {
  [K in keyof TFields]: TFields[K] extends { readonly _opt: true } ? K : never;
}[keyof TFields];

/** Keys whose builder has `_opt === false` (stay required). */
type RequiredKeys<TFields> = Exclude<keyof TFields, OptionalKeys<TFields>>;

/**
 * Flattens an intersection into a single readable object literal so the
 * inferred document type prints (and compares) as one flat shape rather than
 * `A & B`. Uses the `infer`-rebuild identity (no `& {}`, which
 * `@typescript-eslint/ban-types` rejects).
 */
type Simplify<T> = T extends infer O ? { [K in keyof O]: O[K] } : never;

/**
 * The document type inferred from a collection's field map.
 *
 * - Required builders → required keys.
 * - `.optional()` builders → OPTIONAL KEYS (`{ k?: T }`) — correct under
 *   `exactOptionalPropertyTypes` (an optional key, not `T | undefined`).
 * - `.nullable()` builders → value type `T | null`.
 * - `s.enum([...])` → the literal union of its variants.
 *
 * {@link Simplify} collapses the required ∩ optional intersection into a
 * single object literal (so `{ id: string; …; age?: number }`, not `A & B`).
 */
export type DocOf<TFields> = Simplify<
  {
    [K in RequiredKeys<TFields>]: ValueOf<TFields[K]>;
  } & {
    [K in OptionalKeys<TFields>]?: ValueOf<TFields[K]>;
  }
>;

// ── CollectionBuilder ─────────────────────────────────────────────────────────

/**
 * The default relation name of a reference field `K` (mirror of
 * `relation_name` in ir.rs): `K` without a trailing `_id` or `Id`, or `K`
 * itself when it has no such suffix (or nothing would be left).
 */
export type RelationName<K extends string> = K extends `${infer B}_id`
  ? B extends ''
    ? K
    : B
  : K extends `${infer B}Id`
    ? B extends ''
      ? K
      : B
    : K;

/**
 * The relations of a collection's field map: relation name →
 * `{ target, nullable }`, where `nullable` is `true` for an optional or
 * nullable reference.
 */
export type RefsOf<TFields> = {
  [
    K in keyof TFields & string as TFields[K] extends {
      readonly _ref: { readonly as: infer A };
    }
      ? [A] extends [never]
        ? RelationName<K>
        : A & string
      : never
  ]: TFields[K] extends {
    readonly _ref: { readonly target: infer T };
    readonly _opt: infer O;
    readonly _null: infer N;
  }
    ? {
        readonly target: T;
        readonly nullable: O extends true ? true : N extends true ? true : false;
      }
    : never;
};

/** A field name, or a non-empty list of field names for a composite index. */
type IndexFields<TFields> =
  (string & keyof TFields) | readonly [string & keyof TFields, ...(string & keyof TFields)[]];

/** Options of {@link CollectionBuilder.timestamps}. */
export interface TimestampsOptions<
  C extends string | false = 'createdAt',
  U extends string | false = 'updatedAt',
> {
  /** Name of the creation time field, or `false` for none (default `'createdAt'`). */
  createdAt?: C;
  /** Name of the modification time field, or `false` for none (default `'updatedAt'`). */
  updatedAt?: U;
}

/** The `s.date()` fields `.timestamps()` adds: one per enabled name. */
type TimestampFields<C, U> = (C extends string ? Record<C, DateBuilder> : Record<never, never>) &
  (U extends string ? Record<U, DateBuilder> : Record<never, never>);

/**
 * The descriptor entry for an index. A one-element list is emitted as a
 * single-field index so both spellings produce the same descriptor.
 */
function rawIndex(fields: string | readonly string[], unique: boolean): RawIndex {
  if (typeof fields === 'string') return { field: fields, unique };
  const [only, ...rest] = fields;
  if (only !== undefined && rest.length === 0) return { field: only, unique };
  return { fields: [...fields], unique };
}

/**
 * Returned by `s.collection(fields)`.
 * Accumulates index declarations; carries a `$type` phantom for downstream
 * TypeScript inference (zero runtime cost — never emitted into the descriptor).
 *
 * `TFields` is the *literal* field map (never widened to the generic `Fields`),
 * so `typeof someCollection.$type` and the typed proxy resolve to the
 * exact document shape.
 */
class CollectionBuilder<TFields extends Fields> {
  /** @internal */ readonly _fields: TFields;
  /** @internal */ readonly _indexes: RawIndex[];
  /** @internal — set by {@link timestamps} */ readonly _timestamps: RawTimestamps | undefined;

  /**
   * Compile-time phantom: the inferred document type
   * `DocOf<TFields>` (e.g. `{ id: string; email: string;
   * role: 'admin' | 'user'; age?: number }`). `declare` ⇒ zero JavaScript
   * emission; never serialized, never read at runtime. Consumed by
   * `type User = typeof schema.users.$type` and the typed collection
   * proxy.
   */
  declare readonly $type: DocOf<TFields>;

  /**
   * Compile-time phantom: the collection's relations (see {@link RefsOf}).
   * Read by the typed collection proxy to type `include`.
   */
  declare readonly $refs: RefsOf<TFields>;

  constructor(fields: TFields, indexes: RawIndex[] = [], timestamps?: RawTimestamps) {
    this._fields = fields;
    this._indexes = indexes;
    this._timestamps = timestamps;
  }

  // NOTE: `.index()` / `.uniqueIndex()` only constrain the argument to
  // declared field names here; field-vs-constraint legality (e.g. an index
  // on an optional or array field) is enforced server-side by the
  // authoritative Rust `SchemaIr::compile`.

  /**
   * Declares an index on one field, or a composite index on several
   * (`.index(['authorId', 'createdAt'])`). A composite index serves
   * equality on its leading fields, optionally followed by a range on the
   * next one, and a sort on its last field after equality on the others.
   */
  index(fields: IndexFields<TFields>): CollectionBuilder<TFields> {
    return new CollectionBuilder<TFields>(
      this._fields,
      [...this._indexes, rawIndex(fields, false)],
      this._timestamps,
    );
  }

  /**
   * Like {@link index}, and no two documents may share the indexed value
   * (or, for a composite index, the same combination of values).
   */
  uniqueIndex(fields: IndexFields<TFields>): CollectionBuilder<TFields> {
    return new CollectionBuilder<TFields>(
      this._fields,
      [...this._indexes, rawIndex(fields, true)],
      this._timestamps,
    );
  }

  /**
   * Adds `createdAt` and `updatedAt` fields that the database fills in on
   * every write: both are set when a document is inserted, and `updatedAt`
   * is refreshed whenever an update or upsert changes it. Values are
   * ISO-8601 strings, like `s.date()`, and the fields can be indexed
   * (`.timestamps().index('updatedAt')`).
   *
   * Rename a field with `{ createdAt: 'created' }`, or leave it out with
   * `{ updatedAt: false }`.
   */
  timestamps<C extends string | false = 'createdAt', U extends string | false = 'updatedAt'>(
    options: TimestampsOptions<C, U> = {},
  ): CollectionBuilder<Simplify<TFields & TimestampFields<C, U>>> {
    const createdAt = options.createdAt ?? 'createdAt';
    const updatedAt = options.updatedAt ?? 'updatedAt';
    const fail = (why: string): never => {
      throw new Error(`s.collection(...).timestamps(): ${why}`);
    };
    if (this._timestamps !== undefined) fail('already called on this collection');
    if (createdAt === false && updatedAt === false) fail('both fields are disabled');
    if (createdAt === updatedAt)
      fail(`createdAt and updatedAt are both named '${String(createdAt)}'`);
    const fields: Fields = { ...this._fields };
    const names: readonly (string | false)[] = [createdAt, updatedAt];
    for (const name of names) {
      if (name === false) continue;
      if (typeof name !== 'string' || name === '') fail('a field name must be a non-empty string');
      if (Object.prototype.hasOwnProperty.call(fields, name)) {
        fail(`the collection already has a field named '${name}'`);
      }
      fields[name] = new DateBuilder();
    }
    return new CollectionBuilder(
      fields as Simplify<TFields & TimestampFields<C, U>>,
      this._indexes,
      {
        createdAt: createdAt === false ? null : createdAt,
        updatedAt: updatedAt === false ? null : updatedAt,
      },
    );
  }

  /**
   * Standard Schema v1 interface: validates a whole document the way
   * `insert` does (same rules as the core) and returns the document
   * `insert` would store, with the id generated when absent, defaults
   * filled and `Date` values converted to ISO-8601 strings. The input type
   * is what `insert` accepts; the output type is the stored document.
   */
  get '~standard'(): StandardSchemaV1.Props<Partial<DocOf<TFields>>, DocOf<TFields>> {
    return collectionStandard<Partial<DocOf<TFields>>, DocOf<TFields>>(this);
  }
}

// ── s namespace object ────────────────────────────────────────────────────────

export const s = {
  id(): IdBuilder {
    return new IdBuilder();
  },

  string(): StringBuilder {
    return new StringBuilder();
  },

  number(): NumberBuilder {
    return new NumberBuilder();
  },

  boolean(): BooleanBuilder {
    return new BooleanBuilder();
  },

  /**
   * `variants` is captured as a literal-union generic (`T[number]`), so the
   * inferred field type is e.g. `'admin' | 'user'` — not `string`. The
   * variants array is still emitted to the descriptor unchanged at runtime.
   */
  enum<const T extends readonly string[]>(variants: T): EnumBuilder<T[number]> {
    return new EnumBuilder<T[number]>({ type: 'enum', variants: [...variants] });
  },

  /**
   * A date, stored and read back as an ISO-8601 string. Write
   * `new Date().toISOString()`; convert with `new Date(value)` after a read.
   */
  date(): DateBuilder {
    return new DateBuilder();
  },

  /**
   * Homogeneous array of items typed by `itemBuilder`. Primitive item types
   * only (string / number / boolean / date / enum / nested array); nested
   * object fields are not supported.
   */
  array<TItem extends FieldBuilder<unknown, boolean, boolean>>(
    itemBuilder: TItem,
  ): ArrayBuilder<TItem> {
    return new ArrayBuilder(itemBuilder);
  },

  /**
   * A reference to a document of the collection `collection`: the field
   * stores that document's id. The database keeps references valid: a
   * write whose reference names no document fails with `NookReferenceError`,
   * and deleting a referenced document follows `onDelete` (default
   * `'restrict'`). Reference fields are indexed automatically.
   *
   * Read the referenced document with `include`:
   * `posts.find({}, { include: ['author'] })` for `authorId: s.ref('users')`.
   * The relation name defaults to the field name without a trailing `Id` /
   * `_id`; set it with `{ as: 'writer' }`.
   *
   * @throws {NookSchemaError} when `collection` is not a non-empty string,
   *   `onDelete` is not one of `'restrict' | 'cascade' | 'setNull'`, or `as`
   *   is empty. Whether `collection` exists is checked when the schema is
   *   opened.
   */
  ref<const TTarget extends string, const TAs extends string = never>(
    collection: TTarget,
    options: RefOptions<TAs> = {},
  ): RefBuilder<TTarget, false, false, TAs> {
    if (typeof collection !== 'string' || collection === '') {
      throw new NookSchemaError('s.ref(collection): collection must be a non-empty string');
    }
    const ref: RawRef = { collection };
    if (options.onDelete !== undefined) {
      if (!ON_DELETE.includes(options.onDelete)) {
        throw new NookSchemaError(
          `s.ref('${collection}'): onDelete must be 'restrict', 'cascade' or 'setNull', got ${JSON.stringify(options.onDelete)}`,
        );
      }
      ref.onDelete = options.onDelete;
    }
    if (options.as !== undefined) {
      if (typeof options.as !== 'string' || options.as === '') {
        throw new NookSchemaError(`s.ref('${collection}'): as must be a non-empty string`);
      }
      ref.as = options.as;
    }
    return new RefBuilder<TTarget, false, false, TAs>({ type: 'ref', ref });
  },

  /**
   * A file attachment field. The document stores the file's metadata
   * (`{ id, name, mime, size, sha256 }`); the content is stored once per
   * distinct file and written with `collection.putAttachment(id, field,
   * data)`. Must be `.optional()` or `.nullable()`; limit it with
   * `.maxSize(bytes)` and `.accept(['image/*'])`. Attachment fields cannot
   * be indexed, searched, sorted on or used as array items.
   */
  attachment(): AttachmentBuilder {
    return new AttachmentBuilder();
  },

  /**
   * Preserves the *literal* `fields` object as `TFields` (generic is inferred
   * from the exact argument — never widened to `Fields`), so the resulting
   * `CollectionBuilder<{ id: …, email: … }>` keeps every field's concrete
   * type for `$type` inference and the typed proxy.
   */
  collection<TFields extends Fields>(fields: TFields): CollectionBuilder<TFields> {
    return new CollectionBuilder(fields);
  },

  /**
   * Derives a collection from a Zod (3.24+ or 4) or Valibot (1.x) object
   * schema. Strings, numbers, booleans, enums and string literals, dates,
   * arrays, optional, nullable and defaults are mapped to the matching
   * `s.*` builders; anything nookdb cannot store or check the same way
   * (nested objects, records, transforms, refinements, ...) throws a
   * `NookSchemaError` naming the field and the construct. The `id` key (or
   * `options.id`) must be a string and becomes the `s.id()` field.
   *
   * The result is an ordinary collection builder: chain `.index()` /
   * `.uniqueIndex()` as usual. Its document type is the schema's output
   * type with `Date` mapped to `string` (dates are stored as ISO-8601
   * strings).
   */
  from<const TSchema extends FromSchemaInput>(
    schema: TSchema,
    options?: FromOptions,
  ): CollectionBuilder<FromSchema<TSchema>> {
    return new CollectionBuilder(fromSchema(s, schema, options) as FromSchema<TSchema>);
  },
} as const;

export type { AttachmentBuilder, CollectionBuilder, FieldBuilder, RefBuilder };

// ── toDescriptor ─────────────────────────────────────────────────────────────

/**
 * Emits the minimal `RawField` record for a single builder, recursing into
 * `ArrayBuilder`'s inner item builder. Only flags that are `true` (or
 * `min`/`max`/`regex`/`variants` when provided) are included so Rust's
 * `#[serde(default)]` fields stay at their defaults and `toContainEqual`
 * exact-matches work in tests.
 */
function emitFieldDescriptor(
  name: string,
  builder: FieldBuilder<unknown, boolean, boolean>,
): RawField {
  const st = builder._state;
  const raw: RawField = { name, type: st.type };
  if (st.optional === true) raw.optional = true;
  if (st.nullable === true) raw.nullable = true;
  if (st.int === true) raw.int = true;
  if (st.email === true) raw.email = true;
  if (st.min !== undefined) raw.min = st.min;
  if (st.max !== undefined) raw.max = st.max;
  if (st.regex !== undefined) raw.regex = st.regex;
  if (st.variants !== undefined && st.variants.length > 0) raw.variants = st.variants;
  if (st.searchable === true) raw.searchable = true;
  if (st.plaintext === true) raw.plaintext = true;
  if (st.type === 'array' && st.itemBuilder !== undefined) {
    raw.items = emitFieldDescriptor('__item__', st.itemBuilder);
  }
  if (st.ref !== undefined) raw.ref = { ...st.ref };
  if (st.maxSize !== undefined) raw.maxSize = st.maxSize;
  if (st.accept !== undefined && st.accept.length > 0) raw.accept = [...st.accept];
  return raw;
}

/**
 * Serialises a schema object (built with `s.*`) to the JSON descriptor string
 * consumed by the Rust `SchemaIr::compile`.
 *
 * The generic `S` preserves each collection's literal `TFields` (it is NOT
 * widened to `Record<string, CollectionBuilder<Fields>>`), so a concrete
 * schema's `CollectionBuilder<{ id: …, email: … }>` survives for the
 * typed proxy. Runtime body is unchanged — emits byte-identical JSON.
 *
 * Only flags that are `true` (or `min`/`max` when provided) are included so
 * Rust's `#[serde(default)]` fields stay at their defaults and
 * `toContainEqual` exact-matches work in tests.
 */
export function toDescriptor<S extends Record<string, CollectionBuilder<Fields>>>(
  schema: S,
): string {
  const descriptor: RawDescriptor = {};

  for (const [collName, coll] of Object.entries(schema)) {
    let idField: string | undefined;
    const fields: RawField[] = [];

    for (const [fieldName, builder] of Object.entries(coll._fields)) {
      const raw = emitFieldDescriptor(fieldName, builder);

      if (raw.type === 'id') {
        idField = fieldName;
      }

      fields.push(raw);
    }

    if (idField === undefined) {
      throw new Error(
        `s.collection '${collName}': no s.id() field found; every collection needs an id field.`,
      );
    }

    descriptor[collName] = {
      idField,
      fields,
      indexes: coll._indexes,
    };
    if (coll._timestamps !== undefined) descriptor[collName].timestamps = coll._timestamps;
  }

  return JSON.stringify(descriptor);
}

// ── Compile-time inference guard (zero runtime) ───────────────────────────────
//
// Pins the canonical schema's inferred `$type` to its exact expected shape.
// This is TYPE-ONLY (no values, no JS emitted) and lives in a file the default
// `tsconfig.json` type-checks, so a regression that hollows `$type` back to
// `unknown` (or breaks optionality / the enum literal union / nullability)
// fails `tsc --noEmit`. The runtime-facing `expectTypeOf` mirror lives in
// `__tests__/s.test.ts`.

/** `true` iff `A` and `B` are mutually assignable (exact type equality). */
type Equals<A, B> =
  (<G>() => G extends A ? 1 : 2) extends <G>() => G extends B ? 1 : 2 ? true : false;

/** Compile error unless `T` is exactly `true`. */
type AssertTrue<T extends true> = T;

// Derives `_CanonicalDoc` from a LIVE `s.*` builder method chain — exercising
// `s.collection` / `s.id()` / `s.string().email()` / `s.enum(['admin','user'])`
// (const-union generic) / `s.number().int().min(0).optional()` end-to-end
// through `DocOf`, so any regression in the real inference pipeline is caught
// by `tsc --noEmit` (the CI typecheck gate). `_liveCanonical` is intentionally
// unused at runtime: it is module-private, unreferenced, and never exported —
// a bundler/tree-shaker drops it with zero behavior impact.
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- used only in type assertions
const _liveCanonical = {
  users: s
    .collection({
      id: s.id(),
      email: s.string().email(),
      role: s.enum(['admin', 'user']),
      age: s.number().int().min(0).optional(),
    })
    .uniqueIndex('email')
    .index('role'),
};

type _CanonicalDoc = (typeof _liveCanonical)['users']['$type'];

// If `$type` regresses to `unknown` / wrong optionality / lost enum union /
// lost nullability, this alias errors at `tsc --noEmit` time (the primary
// verify gate). The runtime `expectTypeOf` mirror in `__tests__/s.test.ts`
// asserts the same shape against the literal `s.*` chain.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _InferenceGuard = AssertTrue<
  Equals<_CanonicalDoc, { id: string; email: string; role: 'admin' | 'user'; age?: number }>
>;

// `s.date()` infers `string` (ISO-8601), matching what reads return — not
// `Date`, which reads never produce.
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- used only in type assertions
const _liveDates = {
  events: s.collection({
    id: s.id(),
    at: s.date(),
    endsAt: s.date().nullable().optional(),
    days: s.array(s.date()),
  }),
};

// `.timestamps()` adds required `string` fields, renamed or left out on request.
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- used only in type assertions
const _liveTimestamps = {
  posts: s.collection({ id: s.id(), title: s.string() }).timestamps().index('updatedAt'),
  notes: s.collection({ id: s.id() }).timestamps({ createdAt: 'created', updatedAt: false }),
};

// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _TimestampsInferenceGuard = AssertTrue<
  Equals<
    [(typeof _liveTimestamps)['posts']['$type'], (typeof _liveTimestamps)['notes']['$type']],
    [
      { id: string; title: string; createdAt: string; updatedAt: string },
      { id: string; created: string },
    ]
  >
>;

// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _DateInferenceGuard = AssertTrue<
  Equals<
    (typeof _liveDates)['events']['$type'],
    { id: string; at: string; days: string[]; endsAt?: string | null }
  >
>;

// `s.attachment()` infers the stored metadata, optional/nullable as declared.
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- used only in type assertions
const _liveAttachments = {
  notes: s.collection({
    id: s.id(),
    photo: s.attachment().accept(['image/*']).nullable().optional(),
    doc: s.attachment().optional().maxSize(1024),
  }),
};

// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _AttachmentInferenceGuard = AssertTrue<
  Equals<
    (typeof _liveAttachments)['notes']['$type'],
    { id: string; photo?: AttachmentMeta | null; doc?: AttachmentMeta }
  >
>;
