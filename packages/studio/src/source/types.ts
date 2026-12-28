import type { AggregatePlan, QueryPlan, SearchPlan } from 'nookdb/schema';

/** A stored document, as plain JSON. */
export type Doc = Record<string, unknown>;

/** One sort key: a top-level field and a direction. */
export type SortKey = readonly [field: string, direction: 'asc' | 'desc'];

/** What the document table shows: a filter, a sort and a page, or a search. */
export interface TableQuery {
  /** A nookdb filter object. `{}` (or absent) matches every document. */
  filter?: Doc;
  /** Sort keys, highest priority first. Ignored in search mode (hits are ranked). */
  sort?: readonly SortKey[];
  /** Page size, 1 to {@link MAX_PAGE_SIZE}. */
  limit: number;
  /** Documents to skip. */
  offset: number;
  /** Full-text search text. When set (and not blank), the page is a search. */
  search?: string;
}

/** One page of the document table. */
export interface TablePage {
  rows: Doc[];
  /**
   * Documents matching the filter, or `null` for a search (whose total is
   * not counted). `more` tells whether a next page exists.
   */
  total: number | null;
  /** `true` when documents follow this page. */
  more: boolean;
  /** BM25 scores of the rows, in a search. */
  scores?: number[];
}

/** How the table query runs, from `explain` or `explainSearch`. */
export type ExplainResult =
  { kind: 'find'; plan: QueryPlan } | { kind: 'search'; plan: SearchPlan };

/** An aggregation spec (as `collection.aggregate` takes it), plain JSON. */
export type AggregateSpecJson = Doc;

/** The rows and the plan of an aggregation. */
export interface AggregateResult {
  rows: Doc[];
  plan: AggregatePlan;
}

/** One field of a collection, from the schema. */
export interface FieldInfo {
  name: string;
  /** `id`, `string`, `number`, `boolean`, `date`, `enum`, `array`, `ref` or `attachment`. */
  type: string;
  optional: boolean;
  nullable: boolean;
  /** Human-readable constraints: `int`, `min 0`, `email`, `/^a/`, ... */
  constraints: string[];
  /** Enum variants. */
  variants?: string[];
  /** Item type of an array field (`string`, `number`, ...). */
  items?: string;
  searchable: boolean;
  /** Target of a reference field. */
  ref?: { collection: string; onDelete: string; as: string };
  /** Set by `.timestamps()`: `createdAt` or `updatedAt` role. */
  timestamp?: 'createdAt' | 'updatedAt';
}

/** One index of a collection. */
export interface IndexInfo {
  /** The indexed field(s), in order. */
  fields: string[];
  unique: boolean;
  /** `declared` with `.index()` / `.uniqueIndex()`, `ref` for a reference field. */
  origin: 'declared' | 'ref';
}

/** A collection, as the schema describes it. */
export interface CollectionInfo {
  name: string;
  idField: string;
  fields: FieldInfo[];
  indexes: IndexInfo[];
  /** Names of the `.searchable()` fields; empty when the collection has none. */
  searchable: string[];
  timestamps: { createdAt: string | null; updatedAt: string | null } | null;
}

/** Where the change stream comes from. */
export type ChangeFeed = 'log' | 'live';

/** What a source tells the UI about itself. */
export interface StudioInfo {
  /** `offline`: the CLI opened a closed file. `electron`: attached to a running app. */
  mode: 'offline' | 'electron';
  /** A label for the title bar: the file name or the app name. */
  title: string;
  /** `true` when edits are allowed. */
  write: boolean;
  /** `true` when explain is available. */
  explain: boolean;
  /**
   * `log` when the database records a change log (history and exact
   * changes), `live` when changes are derived from live queries.
   */
  changes: ChangeFeed;
  /** The schema descriptor (`toDescriptor(schema)`), as JSON. */
  descriptor: string;
  collections: CollectionInfo[];
}

/** One entry of the change stream. */
export interface StudioChange {
  /** Order of the entry: the change log `seq`, or a local counter. */
  seq: number;
  /** Entries sharing a `tx` were committed together (change log only). */
  tx?: number;
  /** Commit time (change log) or observation time, ms since the epoch. */
  at: number;
  collection: string;
  /**
   * `insert`, `update`, `delete`, `reset` (a restore), or `count`: only the
   * number of documents is watched in this collection (see `count`).
   */
  op: 'insert' | 'update' | 'delete' | 'reset' | 'count';
  id: string | null;
  before: Doc | null;
  after: Doc | null;
  /** For `count` entries: the new number of documents, and the previous one. */
  count?: number;
  previous?: number;
}

/**
 * Everything the Studio UI needs from a database. Implemented over a
 * database handle by {@link createStudioSource} and, in the browser, over
 * HTTP or the Electron bridge.
 */
export interface StudioSource {
  /** The source's description: mode, permissions, schema. */
  info(): Promise<StudioInfo>;
  /** The number of documents in every collection. */
  counts(): Promise<Record<string, number>>;
  /** One page of the table: `find` (with a count) or `search`. */
  find(collection: string, query: TableQuery): Promise<TablePage>;
  /** The document with id `id`, or `null`. */
  get(collection: string, id: string): Promise<Doc | null>;
  /** How the table query runs. */
  explain(collection: string, query: TableQuery): Promise<ExplainResult>;
  /** Runs an aggregation and explains it. */
  aggregate(collection: string, spec: AggregateSpecJson): Promise<AggregateResult>;
  /** Inserts `doc` and returns the stored document. Needs write access. */
  insert(collection: string, doc: Doc): Promise<Doc>;
  /**
   * Replaces the stored document `id` with `doc` (as an update of the
   * changed fields, so indexes and timestamps follow) and returns the
   * stored result. Needs write access.
   */
  update(collection: string, id: string, doc: Doc): Promise<Doc>;
  /** Deletes the document `id`. Resolves `true` when one was deleted. Needs write access. */
  remove(collection: string, id: string): Promise<boolean>;
  /**
   * Calls `onChange` whenever the result of `query` may have changed.
   * Returns a function that stops watching.
   */
  watch(collection: string, query: TableQuery, onChange: () => void): () => void;
  /** Calls `onCounts` with the document counts whenever one changes. */
  watchCounts(onCounts: (counts: Record<string, number>) => void): () => void;
  /**
   * Streams changes: recent history first (change log only), then new
   * changes as they happen. `onError` gets a failure that stopped the
   * stream. Returns a function that stops it. For live queries from
   * `createStudioSource`, await `stop.ready` before writing directly to the
   * underlying handle. It settles after initial snapshots, errors or stop.
   * Writes through this source already wait for initialization.
   */
  changes(
    onChange: (change: StudioChange) => void,
    onError?: (err: unknown) => void,
  ): (() => void) & { readonly ready?: Promise<void> };
  /** Releases the source (live queries, streams). Does not close the database. */
  close(): void;
}

/** Largest page the table asks for. */
export const MAX_PAGE_SIZE = 500;
