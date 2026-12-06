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

import type { LiveKind, QueryOptions, UndoState } from 'nookdb/schema';

export type { LiveKind, UndoState };

export type QueryOp =
  | 'insert'
  | 'insertMany'
  | 'find'
  | 'findOne'
  | 'count'
  | 'delete'
  | 'update'
  | 'upsert'
  | 'aggregate'
  | 'search';

/** Database-level history operations a renderer can request. */
export type HistoryAction = 'read' | 'undo' | 'redo' | 'clearUndo';

/** The steps of a renderer transaction (`db.transaction(cb)` in a renderer). */
export type TxAction = 'begin' | 'commit' | 'rollback';

export type BridgeOpKind =
  | QueryOp
  | 'subscribe'
  | 'changes'
  | 'undo'
  | 'redo'
  | 'clearUndo'
  | 'watchHistory'
  | AttachmentOpKind;

/** The attachment operations a renderer can request. */
export type AttachmentOpKind = 'putAttachment' | 'getAttachment' | 'removeAttachment';

/**
 * The attachment an attachment operation is about, as the authorizer sees
 * it: the document and field, and for a put the file the renderer
 * declared (its byte size, MIME type and name) or for a get the stored
 * file's metadata. A remove carries only `docId` and `field`.
 */
export interface BridgeAttachment {
  docId: string;
  field: string;
  /** Content length in bytes (`putAttachment`, `getAttachment`). */
  size?: number;
  /** The MIME type (`putAttachment` when given, `getAttachment`). */
  mime?: string;
  /** The file name (`putAttachment` when given, `getAttachment`). */
  name?: string;
}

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
 * | `aggregate`  | yes    |     |      |        |            |
 * | `insert`     |        | yes |      |        |            |
 * | `insertMany` |        |     | yes  |        |            |
 * | `upsert`     |        | yes |      |        |            |
 * | `find`       | yes    |     |      |        | when given |
 * | `findOne`    | yes    |     |      |        | when given |
 * | `count`      | yes    |     |      |        | when given |
 * | `delete`     | yes    |     |      |        |            |
 * | `update`     | yes    |     |      | yes    |            |
 * | `search`     | yes    |     |      |        | when given |
 * | `subscribe`  | yes    |     |      |        | when given |
 *
 * A `find`, `findOne` or `subscribe` whose options name relations in
 * `include` also carries `include`: each relation with the collection its
 * documents are read from, so an authorizer can refuse a read that would
 * reveal documents of a collection it does not allow.
 * A `search` also carries `search` (the query text and, when given, the
 * fields to search); its `options` hold only `limit` / `offset`.
 *
 * Database-level operations carry `collection: '*'` and list what they
 * reach in `collections`:
 *
 * | kind           | collections                                              |
 * | -------------- | -------------------------------------------------------- |
 * | `changes`      | the collections whose change log entries are read (the   |
 * |                | renderer's filter, or every schema collection)           |
 * | `undo`, `redo` | the undoable collections (the `undo` option of `openHost`) |
 * | `clearUndo`    | the undoable collections                                 |
 * | `watchHistory` | none: a subscription to "something was committed" pings  |
 * |                | carrying only `canUndo` / `canRedo`                      |
 *
 * A `subscribe` also carries `liveKind`: `'list'` for `live()`, `'one'`
 * for `liveOne()` (an id is sent as a filter on the id field),
 * `'count'` for `liveCount()` (never with options), `'aggregate'` for
 * `liveAggregate()` and `'search'` for `liveSearch()` (with `search`, like
 * a `search`). An `aggregate` op and an `'aggregate'` subscription carry
 * the aggregation (everything but its filter) in `aggregate`.
 * Attachment operations (`putAttachment`, `getAttachment`,
 * `removeAttachment`) carry `attachment` (see {@link BridgeAttachment}):
 * a put is authorized once, before any content is sent, with the declared
 * size and MIME type; a get after the metadata is read and before any
 * content is sent. Inside a renderer transaction they carry `txId` like
 * every other operation.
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
   * The query of a `search`, or of a `subscribe` whose `liveKind` is
   * `'search'`: its text and the fields to search (all searchable fields
   * when absent).
   */
  search?: BridgeSearch;
  /**
   * What a `subscribe` computes: `'list'` (`live()`), `'one'` (`liveOne()`),
   * `'count'` (`liveCount()`), `'aggregate'` (`liveAggregate()`) or
   * `'search'` (`liveSearch()`). Present for `subscribe` only.
   */
  liveKind?: LiveKind;
  /**
   * The aggregation of an `aggregate` op or an `'aggregate'` subscription,
   * without its filter (which is in `filter`): `{ groupBy, count, sum,
   * avg, min, max, sort, limit }` with field lists as arrays and `sort` as
   * `[key, direction]` pairs. Present for those two only.
   */
  aggregate?: Record<string, unknown>;
  /**
   * The collections a database-level operation (`changes`, `undo`, `redo`,
   * `clearUndo`) reaches. Absent for collection operations and for
   * `watchHistory`.
   */
  collections?: string[];
  /**
   * The other collections a `delete` may also write to through `s.ref`
   * fields declared with `onDelete: 'cascade'` (their documents are deleted
   * too, transitively) or `onDelete: 'setNull'` (their reference is set to
   * `null`). Present for `delete` only, when the schema has such a
   * reference to the collection.
   */
  cascades?: string[];
  /**
   * Set when the operation runs inside a renderer's `db.transaction(cb)`:
   * the host's id for that transaction. The operation's writes become
   * visible only if the transaction commits. Absent outside a transaction.
   */
  txId?: string;
  /** The attachment of an attachment operation. Absent for every other kind. */
  attachment?: BridgeAttachment;
}

/** The full-text part of a `search` operation. */
export interface BridgeSearch {
  query: string;
  fields?: string[];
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
       * for `update`, `{ "query": "...", "filter": {...} }` for `search`
       * (whose `optionsJson` is `{ limit?, offset?, fields? }`), the filter
       * for every other op.
       */
      argsJson: string;
      /** Query options, or for `aggregate` the aggregation without its filter. */
      optionsJson?: string | undefined;
      /** The transaction the op runs in (from a `tx` `begin`); absent outside one. */
      txId?: string | undefined;
    }
  | {
      type: 'subscribe';
      id: string;
      subscriptionId: string;
      collection: string;
      filterJson: string;
      /** Query options, or for an `'aggregate'` query the aggregation without its filter. */
      optionsJson?: string | undefined;
      /**
       * `'one'`, `'count'`, `'aggregate'` or `'search'`; absent for a list
       * query. A search sends `{ query, limit?, offset?, fields? }` as
       * `optionsJson`.
       */
      liveKind?: LiveKind | undefined;
    }
  | { type: 'subscribe-cancel'; subscriptionId: string }
  | {
      type: 'history';
      id: string;
      action: HistoryAction;
      /** JSON `{ since, limit, collections? }` for `read`; absent otherwise. */
      argsJson?: string | undefined;
    }
  /** Renderer to host: start sending `history-ping`s. Answered with the undo state. */
  | { type: 'history-watch'; id: string }
  /** Renderer to host: stop sending `history-ping`s. */
  | { type: 'history-unwatch' }
  /** Host to renderer: something was committed; the current undo state. */
  | { type: 'history-ping'; state: UndoState }
  /**
   * Renderer to host: a transaction step. `begin` (with `undoable`) is
   * answered with `{ txId }`; `commit` and `rollback` name the `txId`.
   */
  | {
      type: 'tx';
      id: string;
      action: TxAction;
      txId?: string | undefined;
      undoable?: boolean | undefined;
    }
  | { type: 'response'; id: string; ok: true; value: unknown }
  | { type: 'response'; id: string; ok: false; error: SerializedError }
  | {
      type: 'subscribe-emit';
      subscriptionId: string;
      envelope: string;
    }
  /** Host to renderer: the host is closing this connection. */
  | { type: 'bye'; reason: string }
  /**
   * Renderer to host: starts an attachment upload of `size` bytes.
   * Answered (after authorization) with `{ uploadId }`.
   */
  | {
      type: 'attachment-put';
      id: string;
      collection: string;
      docId: string;
      field: string;
      size: number;
      name?: string | undefined;
      mime?: string | undefined;
      /** The transaction the put runs in (from a `tx` `begin`); absent outside one. */
      txId?: string | undefined;
    }
  /** Renderer to host: the next part of an upload, transferred. No answer. */
  | { type: 'attachment-chunk'; uploadId: string; data: ArrayBuffer }
  /** Renderer to host: all parts were sent. Answered with the stored metadata. */
  | { type: 'attachment-put-end'; id: string; uploadId: string }
  /** Renderer to host: drop an upload. No answer. */
  | { type: 'attachment-put-abort'; uploadId: string }
  /**
   * Renderer to host: read an attachment. Answered with `attachment-data`
   * envelopes carrying the content in order, then the response (the
   * metadata, or `null` when there is no attachment).
   */
  | {
      type: 'attachment-get';
      id: string;
      collection: string;
      docId: string;
      field: string;
      /** The transaction the read runs in; absent outside one. */
      txId?: string | undefined;
    }
  /** Host to renderer: one part of an `attachment-get`'s content. */
  | { type: 'attachment-data'; id: string; data: ArrayBuffer }
  /** Renderer to host: clear an attachment. Answered with a boolean. */
  | {
      type: 'attachment-remove';
      id: string;
      collection: string;
      docId: string;
      field: string;
      /** The transaction the remove runs in; absent outside one. */
      txId?: string | undefined;
    };

export interface Transport {
  /**
   * Posts `env`. `transfer` lists the `ArrayBuffer`s `env` carries that may
   * be moved rather than copied (attachment uploads); a transport that
   * cannot transfer ignores it and the buffers are copied.
   */
  postMessage(env: Envelope, transfer?: ArrayBuffer[]): void;
  onmessage(handler: (env: Envelope) => void): void;
  onclose(handler: () => void): void;
  close(): void;
}
