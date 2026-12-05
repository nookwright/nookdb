/**
 * Shared wire vocabulary for the @nookdb/electron multi-process bridge.
 *
 * Two layers of envelope are deliberate:
 *   1. The bridge `Envelope` (the union below) is the transport-agnostic
 *      message format carried over `MessagePort`/structured-clone.
 *   2. `subscribe-emit.envelope` is a string carrying the live-query
 *      emit-envelope verbatim (`{"ok":true,"value":…}` |
 *      `{"ok":false,"error":"[kind] message"}`). The bridge does NOT
 *      re-parse it; the renderer's `LiveNative` impl passes it straight
 *      into `LiveQuery.#onEnvelope`. Single emit codec end-to-end.
 *
 * `Transport` keeps the bridge code transport-agnostic: the default is
 * Electron's MessagePort/MessagePortMain, and another runtime can supply
 * its own implementation. `onclose` lets both sides react to a disconnect
 * without peeking at native port APIs.
 */

import type { LiveKind, QueryOptions } from 'nookdb/schema';

export type { LiveKind };

export type QueryOp =
  | 'insert'
  | 'insertMany'
  | 'find'
  | 'findOne'
  | 'count'
  | 'delete'
  | 'update'
  | 'upsert';

export type BridgeOpKind = QueryOp | 'subscribe';

/** One relation a read includes, resolved by the host from the schema. */
export interface IncludedRelation {
  /** The relation name, as passed in `options.include`. */
  relation: string;
  /** The collection the related documents are read from. */
  collection: string;
}

/**
 * One renderer operation, as the host's `Authorizer` sees it. Every field
 * is already parsed and validated; nothing is a raw JSON string.
 *
 * | kind         | filter | doc | docs | update | options    |
 * | ------------ | ------ | --- | ---- | ------ | ---------- |
 * | `insert`     |        | yes |      |        |            |
 * | `insertMany` |        |     | yes  |        |            |
 * | `upsert`     |        | yes |      |        |            |
 * | `find`       | yes    |     |      |        | when given |
 * | `findOne`    | yes    |     |      |        | when given |
 * | `count`      | yes    |     |      |        | when given |
 * | `delete`     | yes    |     |      |        |            |
 * | `update`     | yes    |     |      | yes    |            |
 * | `subscribe`  | yes    |     |      |        | when given |
 *
 * A `find`, `findOne` or `subscribe` whose options name relations in
 * `include` also carries `include`: each relation with the collection its
 * documents are read from, so an authorizer can refuse a read that would
 * reveal documents of a collection it does not allow.
 * A `subscribe` also carries `liveKind`: `'list'` for `live()`, `'one'`
 * for `liveOne()` (an id is sent as a filter on the id field) and
 * `'count'` for `liveCount()` (never with options).
 * A renderer `update(filter, ops)`, `upsert(doc)` and `insertMany(docs)`
 * each reach the host as one operation and run atomically in the main
 * process: an authorizer sees a whole `insertMany` batch at once and
 * allows or refuses all of it. Treat the objects as read-only: they are
 * the same objects the host goes on to execute.
 */
export interface BridgeOp {
  collection: string;
  kind: BridgeOpKind;
  /** The query filter (`{}` matches everything). Absent for `insert` and `upsert`. */
  filter?: Record<string, unknown>;
  /** The document to insert or upsert. Present for `insert` and `upsert` only. */
  doc?: Record<string, unknown>;
  /** The documents of an `insertMany`, in order. Present for `insertMany` only. */
  docs?: Record<string, unknown>[];
  /**
   * The update for `update`: operators (`{ $set: {...}, $inc: {...} }`) or
   * a plain patch (shorthand for `$set`). Present for `update` only.
   */
  update?: Record<string, unknown>;
  /** Sort / limit / offset / include, when the renderer passed any. */
  options?: QueryOptions;
  /**
   * The relations `options.include` names, each with the collection its
   * documents come from. Present for `find`, `findOne` and `subscribe`
   * when the renderer included relations.
   */
  include?: IncludedRelation[];
  /**
   * What a `subscribe` computes: `'list'` (`live()`), `'one'` (`liveOne()`)
   * or `'count'` (`liveCount()`). Present for `subscribe` only.
   */
  liveKind?: LiveKind;
}

/** The `[kind] message` convention mirrors NAPI's error mapping. */
export interface SerializedError {
  kind: string;
  message: string;
}

export type Envelope =
  | { type: 'hello'; clientId: string; descriptor: string }
  | { type: 'hello-ack'; clientId: string; sessionId: string }
  | {
      type: 'query';
      id: string;
      collection: string;
      op: QueryOp;
      /**
       * JSON: the document for `insert` / `upsert`, an array of
       * documents for `insertMany`, `{ "filter": {...}, "ops": {...} }`
       * for `update`, the filter for every other op.
       */
      argsJson: string;
      optionsJson?: string | undefined;
    }
  | {
      type: 'subscribe';
      id: string;
      subscriptionId: string;
      collection: string;
      filterJson: string;
      optionsJson?: string | undefined;
      /** `'one'` or `'count'`; absent for a list query. */
      liveKind?: LiveKind | undefined;
    }
  | { type: 'subscribe-cancel'; subscriptionId: string }
  | { type: 'response'; id: string; ok: true; value: unknown }
  | { type: 'response'; id: string; ok: false; error: SerializedError }
  | {
      type: 'subscribe-emit';
      subscriptionId: string;
      envelope: string;
    }
  /** Host to renderer: the host is closing this connection. */
  | { type: 'bye'; reason: string };

export interface Transport {
  postMessage(env: Envelope): void;
  onmessage(handler: (env: Envelope) => void): void;
  onclose(handler: () => void): void;
  close(): void;
}
