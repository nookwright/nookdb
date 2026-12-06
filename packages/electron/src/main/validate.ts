/**
 * Validation of envelopes arriving from a renderer.
 *
 * The renderer is untrusted: anything posted on its port reaches the host
 * as an arbitrary structured-clone value. `parseRequest` checks the shape
 * and types of every field, parses the JSON payloads, and returns either a
 * typed request or an `invalid` result the host answers with
 * `invalid_arg` (or drops, when there is no usable `id` to answer to).
 */

import type { QueryOptions } from 'nookdb/schema';
import type { BridgeSearch, HistoryAction, LiveKind, QueryOp, TxAction } from '../shared/wire.js';

const QUERY_OPS: ReadonlySet<string> = new Set<QueryOp>([
  'insert',
  'insertMany',
  'find',
  'findOne',
  'count',
  'delete',
  'update',
  'upsert',
  'aggregate',
  'search',
]);

export type ParsedRequest =
  | { kind: 'hello'; clientId: string; descriptor: string }
  | {
      kind: 'query';
      id: string;
      collection: string;
      op: QueryOp;
      /**
       * The document for `insert` / `upsert`, the filter for every other op
       * (`{}` for `insertMany`, whose documents are in `docs`).
       */
      payload: Record<string, unknown>;
      /** The documents of an `insertMany`; otherwise undefined. */
      docs: Record<string, unknown>[] | undefined;
      /** The update operators (or plain patch) for `update`; otherwise undefined. */
      update: Record<string, unknown> | undefined;
      options: QueryOptions | undefined;
      /** The aggregation (without its filter) of an `aggregate`; otherwise undefined. */
      aggregate: Record<string, unknown> | undefined;
      /** The query of a `search`; otherwise undefined. */
      search?: BridgeSearch | undefined;
      /** The renderer transaction the op runs in; undefined outside one. */
      txId?: string | undefined;
    }
  | {
      kind: 'subscribe';
      id: string;
      subscriptionId: string;
      collection: string;
      filter: Record<string, unknown>;
      options: QueryOptions | undefined;
      liveKind: LiveKind;
      /** The aggregation (without its filter) of an `'aggregate'` query; otherwise undefined. */
      aggregate: Record<string, unknown> | undefined;
      /** The query of a `liveKind: 'search'` subscription; otherwise undefined. */
      search?: BridgeSearch | undefined;
    }
  | { kind: 'cancel'; subscriptionId: string }
  | {
      kind: 'history';
      id: string;
      action: HistoryAction;
      /** For `read`: the cursor, page size and collection filter. */
      read: { since: number; limit: number; collections: string[] | undefined } | undefined;
    }
  | { kind: 'watch'; id: string }
  | {
      kind: 'tx';
      id: string;
      action: TxAction;
      /** The transaction to end; undefined for `begin`. */
      txId: string | undefined;
      /** For `begin`: `false` keeps the transaction out of the undo history. */
      undoable: boolean;
    }
  | { kind: 'unwatch' }
  /** A host-to-renderer envelope type; never sent by a well-behaved renderer. */
  | { kind: 'ignore' }
  | { kind: 'invalid'; type: string | undefined; id: string | undefined; message: string };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

class Invalid extends Error {}

function str(env: Record<string, unknown>, field: string): string {
  const v = env[field];
  if (typeof v !== 'string') throw new Invalid(`'${field}' must be a string`);
  return v;
}

function parseJson(env: Record<string, unknown>, field: string): unknown {
  const raw = str(env, field);
  try {
    return JSON.parse(raw);
  } catch {
    throw new Invalid(`'${field}' is not valid JSON`);
  }
}

/** Parses `field` as a JSON array of objects (the documents of an `insertMany`). */
function documentsJson(env: Record<string, unknown>, field: string): Record<string, unknown>[] {
  const parsed = parseJson(env, field);
  if (!Array.isArray(parsed)) throw new Invalid('the documents must be a JSON array');
  for (const [i, doc] of (parsed as unknown[]).entries()) {
    if (!isRecord(doc)) throw new Invalid(`document ${String(i)} must be a JSON object`);
  }
  return parsed as Record<string, unknown>[];
}

function objectJson(
  env: Record<string, unknown>,
  field: string,
  what: string,
): Record<string, unknown> {
  const parsed = parseJson(env, field);
  if (!isRecord(parsed)) throw new Invalid(`${what} must be a JSON object`);
  return parsed;
}

function optionsJson(env: Record<string, unknown>): QueryOptions | undefined {
  if (env.optionsJson === undefined) return undefined;
  return objectJson(env, 'optionsJson', 'options') as QueryOptions;
}

const LIVE_KINDS: ReadonlySet<string> = new Set<LiveKind>([
  'list',
  'one',
  'count',
  'aggregate',
  'search',
]);

/**
 * The aggregation carried in `optionsJson` by an `aggregate` op or an
 * `'aggregate'` subscription: a JSON object (its fields are checked by the
 * core).
 */
function aggregationJson(env: Record<string, unknown>): Record<string, unknown> {
  if (env.optionsJson === undefined)
    throw new Invalid('an aggregation needs its spec in optionsJson');
  const spec = objectJson(env, 'optionsJson', 'the aggregation');
  if (Object.hasOwn(spec, 'filter')) {
    throw new Invalid("the aggregation's filter belongs in the filter argument");
  }
  return spec;
}

/**
 * Splits search options (`{ query?, fields?, limit?, offset? }`) into the
 * full-text part and the pagination. `query` is read from `queryFrom`
 * (the arguments of a `search`, the options of a live search).
 */
function searchParts(
  queryFrom: Record<string, unknown>,
  options: Record<string, unknown> | undefined,
): { search: BridgeSearch; options: QueryOptions | undefined } {
  const query = queryFrom.query;
  if (typeof query !== 'string') throw new Invalid('the search query must be a string');
  const search: BridgeSearch = { query };
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(options ?? {})) {
    if (k === 'query' && options !== queryFrom) throw new Invalid("unexpected 'query' option");
    if (k === 'query') continue;
    if (k === 'fields') {
      if (!Array.isArray(v) || !v.every((f) => typeof f === 'string')) {
        throw new Invalid('the search fields must be an array of strings');
      }
      search.fields = v;
    } else if (k === 'limit' || k === 'offset') {
      rest[k] = v;
    } else if (k === 'include') {
      throw new Invalid("search does not take 'include'");
    } else {
      throw new Invalid(`unknown search option '${k}'`);
    }
  }
  return {
    search,
    options: Object.keys(rest).length === 0 ? undefined : (rest as QueryOptions),
  };
}

const HISTORY_ACTIONS: ReadonlySet<string> = new Set<HistoryAction>([
  'read',
  'undo',
  'redo',
  'clearUndo',
]);

/** Largest page a renderer may ask for in one `read`. */
const MAX_READ_LIMIT = 10_000;

function nonNegativeInt(v: unknown, what: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
    throw new Invalid(`${what} must be a non-negative integer`);
  }
  return v;
}

/** Parses the arguments of a history `read`. */
function readArgs(env: Record<string, unknown>): {
  since: number;
  limit: number;
  collections: string[] | undefined;
} {
  const args = objectJson(env, 'argsJson', 'the read arguments');
  const since = nonNegativeInt(args.since, 'since');
  const limit = nonNegativeInt(args.limit, 'limit');
  if (limit < 1 || limit > MAX_READ_LIMIT) {
    throw new Invalid(`limit must be between 1 and ${String(MAX_READ_LIMIT)}`);
  }
  let collections: string[] | undefined;
  if (args.collections !== undefined) {
    if (
      !Array.isArray(args.collections) ||
      !(args.collections as unknown[]).every((c) => typeof c === 'string')
    ) {
      throw new Invalid('collections must be an array of strings');
    }
    collections = args.collections as string[];
  }
  return { since, limit, collections };
}

/** The `liveKind` of a `subscribe` (absent means `'list'`). */
function liveKindOf(env: Record<string, unknown>): LiveKind {
  if (env.liveKind === undefined) return 'list';
  const kind = str(env, 'liveKind');
  if (!LIVE_KINDS.has(kind)) throw new Invalid(`unknown liveKind '${kind}'`);
  return kind as LiveKind;
}

const TX_ACTIONS: ReadonlySet<string> = new Set<TxAction>(['begin', 'commit', 'rollback']);

/** Parses a `tx` envelope (a renderer transaction step). */
function parseTx(raw: Record<string, unknown>): ParsedRequest {
  const action = str(raw, 'action');
  if (!TX_ACTIONS.has(action)) throw new Invalid(`unknown transaction action '${action}'`);
  if (raw.undoable !== undefined && typeof raw.undoable !== 'boolean') {
    throw new Invalid("'undoable' must be a boolean");
  }
  return {
    kind: 'tx',
    id: str(raw, 'id'),
    action: action as TxAction,
    txId: action === 'begin' ? undefined : str(raw, 'txId'),
    undoable: raw.undoable !== false,
  };
}

/** Checks and parses one raw value received from a renderer. */
export function parseRequest(raw: unknown): ParsedRequest {
  const req = parseEnvelope(raw);
  // A query may run inside a renderer transaction.
  if (req.kind === 'query' && isRecord(raw) && raw.txId !== undefined) {
    if (typeof raw.txId !== 'string') {
      return {
        kind: 'invalid',
        type: 'query',
        id: req.id,
        message: "malformed query envelope: 'txId' must be a string",
      };
    }
    req.txId = raw.txId;
  }
  return req;
}

function parseEnvelope(raw: unknown): ParsedRequest {
  if (!isRecord(raw) || typeof raw.type !== 'string') {
    return { kind: 'invalid', type: undefined, id: undefined, message: 'not an envelope' };
  }
  const type = raw.type;
  const id = typeof raw.id === 'string' ? raw.id : undefined;
  try {
    switch (type) {
      case 'hello':
        return {
          kind: 'hello',
          clientId: str(raw, 'clientId'),
          descriptor: str(raw, 'descriptor'),
        };
      case 'query': {
        const reqId = str(raw, 'id');
        const collection = str(raw, 'collection');
        const op = str(raw, 'op');
        if (!QUERY_OPS.has(op)) throw new Invalid(`unknown op '${op}'`);
        if (op === 'update') {
          const args = objectJson(raw, 'argsJson', 'the update arguments');
          const filter = args.filter;
          const update = args.ops;
          if (!isRecord(filter)) throw new Invalid("the update's filter must be an object");
          if (!isRecord(update)) throw new Invalid("the update's ops must be an object");
          return {
            kind: 'query',
            id: reqId,
            collection,
            op,
            payload: filter,
            docs: undefined,
            update,
            options: optionsJson(raw),
            aggregate: undefined,
          };
        }
        if (op === 'aggregate') {
          return {
            kind: 'query',
            id: reqId,
            collection,
            op,
            payload: objectJson(raw, 'argsJson', 'the filter'),
            docs: undefined,
            update: undefined,
            options: undefined,
            aggregate: aggregationJson(raw),
          };
        }
        if (op === 'search') {
          const args = objectJson(raw, 'argsJson', 'the search arguments');
          const filter = args.filter ?? {};
          if (!isRecord(filter)) throw new Invalid("the search's filter must be an object");
          const rawOptions =
            raw.optionsJson === undefined ? undefined : objectJson(raw, 'optionsJson', 'options');
          const parts = searchParts(args, rawOptions);
          return {
            kind: 'query',
            id: reqId,
            collection,
            op,
            payload: filter,
            docs: undefined,
            update: undefined,
            options: parts.options,
            aggregate: undefined,
            search: parts.search,
          };
        }
        if (op === 'insertMany') {
          return {
            kind: 'query',
            id: reqId,
            collection,
            op,
            payload: {},
            docs: documentsJson(raw, 'argsJson'),
            update: undefined,
            options: optionsJson(raw),
            aggregate: undefined,
          };
        }
        const payload = objectJson(
          raw,
          'argsJson',
          op === 'insert' || op === 'upsert' ? 'the document' : 'the filter',
        );
        return {
          kind: 'query',
          id: reqId,
          collection,
          op: op as QueryOp,
          payload,
          docs: undefined,
          update: undefined,
          options: optionsJson(raw),
          aggregate: undefined,
        };
      }
      case 'subscribe': {
        const liveKind = liveKindOf(raw);
        if (liveKind === 'search') {
          const searchOptions = objectJson(raw, 'optionsJson', 'the search options');
          const parts = searchParts(searchOptions, searchOptions);
          return {
            kind: 'subscribe',
            id: str(raw, 'id'),
            subscriptionId: str(raw, 'subscriptionId'),
            collection: str(raw, 'collection'),
            filter: objectJson(raw, 'filterJson', 'the filter'),
            options: parts.options,
            liveKind,
            aggregate: undefined,
            search: parts.search,
          };
        }
        const aggregate = liveKind === 'aggregate' ? aggregationJson(raw) : undefined;
        const options = liveKind === 'aggregate' ? undefined : optionsJson(raw);
        if (liveKind === 'count' && options !== undefined) {
          throw new Invalid('a count subscription takes no options');
        }
        return {
          kind: 'subscribe',
          id: str(raw, 'id'),
          subscriptionId: str(raw, 'subscriptionId'),
          collection: str(raw, 'collection'),
          filter: objectJson(raw, 'filterJson', 'the filter'),
          options,
          liveKind,
          aggregate,
        };
      }
      case 'subscribe-cancel':
        return { kind: 'cancel', subscriptionId: str(raw, 'subscriptionId') };
      case 'history': {
        const reqId = str(raw, 'id');
        const action = str(raw, 'action');
        if (!HISTORY_ACTIONS.has(action)) throw new Invalid(`unknown history action '${action}'`);
        return {
          kind: 'history',
          id: reqId,
          action: action as HistoryAction,
          read: action === 'read' ? readArgs(raw) : undefined,
        };
      }
      case 'history-watch':
        return { kind: 'watch', id: str(raw, 'id') };
      case 'tx':
        return parseTx(raw);
      case 'history-unwatch':
        return { kind: 'unwatch' };
      case 'hello-ack':
      case 'response':
      case 'subscribe-emit':
      case 'history-ping':
      case 'bye':
        return { kind: 'ignore' };
      default:
        return { kind: 'invalid', type, id, message: `unknown envelope type '${type}'` };
    }
  } catch (err) {
    if (!(err instanceof Invalid)) throw err;
    return { kind: 'invalid', type, id, message: `malformed ${type} envelope: ${err.message}` };
  }
}
