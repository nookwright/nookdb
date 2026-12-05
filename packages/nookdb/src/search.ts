/**
 * Full-text search types and wire helpers.
 *
 * Fields declared with `.searchable()` are indexed by the core in the same
 * write transaction as the document. `collection.search(query, options)`
 * ranks matches with BM25; `liveSearch` keeps the results current.
 *
 * Query syntax:
 * - `local first` — documents containing both terms (AND).
 * - `nook*` — a term starting with `nook`.
 * - `"local first"` — the terms side by side, in this order.
 * - `-draft`, `-"old notes"` — documents without the term / phrase.
 *
 * Matching ignores case and accents (`İstanbul`, `ISTANBUL`, `istanbul` and
 * `ıstanbul` are one term; `café` matches `cafe`). There is no stemming:
 * `note` does not match `notes`, `note*` does.
 */

import { NookInvalidArgError } from './errors.js';
import type { Filter } from './filter.js';

/**
 * Throws `NookInvalidArgError` unless `query` is a string.
 *
 * @internal Shared with the transaction proxy and the Electron bridge.
 */
export function assertSearchQuery(query: unknown): asserts query is string {
  if (typeof query !== 'string') {
    throw new NookInvalidArgError('search expects the query as a string');
  }
}

/** Options of `collection.search` and `collection.liveSearch`. */
export interface SearchOptions<TDoc = Record<string, unknown>> {
  /** Most results to return (non-negative integer). */
  limit?: number;
  /** Results to skip first (non-negative integer). */
  offset?: number;
  /** A regular filter the documents must also match. */
  filter?: Filter<TDoc>;
  /**
   * The searchable fields to search (default: all of them). Naming a field
   * that is not `.searchable()` rejects with `NookInvalidArgError`.
   */
  fields?: readonly (keyof TDoc & string)[];
}

/** One search result: the document and its relevance score. */
export interface SearchHit<TDoc> {
  doc: TDoc;
  /**
   * BM25 relevance: higher is a better match. Scores rank the results of
   * one search and are not comparable across searches.
   */
  score: number;
}

/** How one query clause was evaluated in one field. */
export interface SearchFieldTerms {
  readonly field: string;
  /** The stored terms the clause read: a prefix lists its expansions. */
  readonly terms: readonly string[];
  /** Documents in which the clause occurs in this field. */
  readonly docs: number;
}

/** How one query clause was evaluated. */
export interface SearchClausePlan {
  /** The clause as normalized query text: `nook*`, `"local first"`, `-draft`. */
  readonly clause: string;
  readonly negated: boolean;
  readonly fields: readonly SearchFieldTerms[];
}

/** What `collection.explainSearch` reports. */
export interface SearchPlan {
  readonly kind: 'search';
  /** The fields searched. */
  readonly fields: readonly string[];
  readonly clauses: readonly SearchClausePlan[];
  /** `true` when the documents were checked against a filter. */
  readonly filtered: boolean;
  /** Documents matching the query, before the filter and pagination. */
  readonly candidates: number;
  /** Documents read (and checked against the filter). */
  readonly examined: number;
  /** Results returned. */
  readonly returned: number;
}

/**
 * Throws `NookInvalidArgError` when `options` carries `include`: search
 * hits hold the documents alone, without their relations.
 */
function assertNoInclude(options: object | undefined): void {
  if (options !== undefined && Object.hasOwn(options, 'include')) {
    throw new NookInvalidArgError(
      "search does not take 'include': read the related documents with find or findOne on the ids of the hits",
    );
  }
}

/**
 * Serializes search options to the wire `optionsJson`, or `undefined` when
 * there is nothing to send.
 *
 * @internal Shared with the transaction proxy and the Electron bridge.
 */
export function serializeSearchOptions(options?: SearchOptions<never>): string | undefined {
  if (!options) return undefined;
  assertNoInclude(options);
  const wire: Record<string, unknown> = {};
  if (options.limit !== undefined) wire.limit = options.limit;
  if (options.offset !== undefined) wire.offset = options.offset;
  if (options.filter !== undefined) wire.filter = options.filter;
  if (options.fields !== undefined) wire.fields = options.fields;
  return Object.keys(wire).length === 0 ? undefined : JSON.stringify(wire);
}

/**
 * The `optionsJson` of a live search: the query and every option but the
 * filter, which travels as the live query's filter.
 *
 * @internal Shared with the Electron bridge.
 */
export function liveSearchOptionsJson(query: string, options?: SearchOptions<never>): string {
  assertNoInclude(options);
  const wire: Record<string, unknown> = { query };
  if (options?.limit !== undefined) wire.limit = options.limit;
  if (options?.offset !== undefined) wire.offset = options.offset;
  if (options?.fields !== undefined) wire.fields = options.fields;
  return JSON.stringify(wire);
}
