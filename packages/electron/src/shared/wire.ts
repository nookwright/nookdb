/**
 * Shared wire vocabulary for the @nookdb/electron multi-process bridge.
 *
 * Two layers of envelope are deliberate:
 *   1. The bridge `Envelope` (the union below) is the transport-agnostic
 *      message format carried over `MessagePort`/structured-clone.
 *   2. `subscribe-emit.envelope` is a string carrying the live-query
 *      emit-envelope verbatim (`{"ok":true,"value":[…]}` |
 *      `{"ok":false,"error":"[kind] message"}`). The bridge does NOT
 *      re-parse it; the renderer's `LiveNative` impl passes it straight
 *      into `LiveQuery.#onEnvelope`. Single emit codec end-to-end.
 *
 * `Transport` keeps the bridge code transport-agnostic: the default is
 * Electron's MessagePort/MessagePortMain, and another runtime can supply
 * its own implementation. `onclose` lets both sides react to a disconnect
 * without peeking at native port APIs.
 */

import type { QueryOptions } from 'nookdb/schema';

export type QueryOp = 'insert' | 'find' | 'findOne' | 'count' | 'delete';

export type BridgeOpKind = QueryOp | 'subscribe';

/**
 * One renderer operation, as the host's `Authorizer` sees it. Every field
 * is already parsed and validated; nothing is a raw JSON string.
 *
 * | kind        | filter | doc | options    |
 * | ----------- | ------ | --- | ---------- |
 * | `insert`    |        | yes |            |
 * | `find`      | yes    |     | when given |
 * | `findOne`   | yes    |     | when given |
 * | `count`     | yes    |     | when given |
 * | `delete`    | yes    |     |            |
 * | `subscribe` | yes    |     | when given |
 *
 * A renderer `update(filter, patch)` reaches the host as a `find` followed
 * by one `delete` and one `insert` per matched document, so each step is
 * authorized on its own. Treat the objects as read-only: they are the
 * same objects the host goes on to execute.
 */
export interface BridgeOp {
  collection: string;
  kind: BridgeOpKind;
  /** The query filter (`{}` matches everything). Absent for `insert`. */
  filter?: Record<string, unknown>;
  /** The document to insert. Present for `insert` only. */
  doc?: Record<string, unknown>;
  /** Sort / limit / offset, when the renderer passed any. */
  options?: QueryOptions;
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
