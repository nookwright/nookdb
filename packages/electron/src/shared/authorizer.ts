import type { BridgeOp, BridgeOpKind } from './wire.js';

export type { BridgeOp, BridgeOpKind };

/**
 * Identifying information about the renderer making a bridge request.
 *
 * `frameUrl` is the page URL when the port was connected. `origin` is the
 * parsed origin, or `null` for opaque origins (e.g. `file://`).
 * `webContentsId` is Electron's identifier for the source WebContents.
 */
export interface SenderInfo {
  frameUrl: string | null;
  origin: string | null;
  webContentsId: number;
}

/**
 * Per-operation access check for the @nookdb/electron bridge.
 *
 * The host calls `authorize(sender, op)` before every `insert`,
 * `insertMany`, `upsert`, `find`, `findOne`, `count`, `aggregate`, `delete`,
 * `update`, `search` and `subscribe` a renderer sends, after the request has
 * been parsed and validated. `op` carries parsed objects (see {@link BridgeOp}): `filter`,
 * `doc`, `docs`, `update` and `options`, never JSON strings. An `update`
 * arrives as one operation with its `filter` and its `update` operators; an
 * `upsert` carries the whole replacement document in `doc`; an `insertMany`
 * arrives as `{ kind: 'insertMany', docs }` with every document of the
 * batch, and is allowed or refused as a whole. The documents of an
 * `insert`, `insertMany` and `upsert` already carry the generated id and the
 * schema defaults (filled in the main process): they are exactly the
 * documents that will be stored.
 * A read with `include` carries `include`: every included relation with the
 * collection its documents are read from (see {@link BridgeOp.include}).
 * A `subscribe` carries `liveKind`: `'list'` for `live()`, `'one'` for
 * `liveOne()`, `'count'` for `liveCount()`, `'aggregate'` for
 * `liveAggregate()` and `'search'` for `liveSearch()`. An `aggregate` op and an `'aggregate'` subscription
 * carry their `filter` and, in `aggregate`, the rest of the aggregation
 * (`groupBy`, `count`, `sum`, ...): they reveal only those summaries, so an
 * authorizer may allow them where it refuses the documents. A `liveOne(id)` arrives as a
 * filter on the id field (`{ id }`); a count never has options and only
 * reveals how many documents match, so an authorizer may allow a count
 * where it refuses the documents themselves. A `delete` whose collection
 * is referenced with `onDelete: 'cascade'` or `'setNull'` carries
 * `cascades`: the other collections the delete may also write to. A
 * `search` (and a `subscribe`
 * with `liveKind: 'search'`, from `liveSearch()`) carries its query text
 * and fields in `search`, its filter in `filter`, and `limit` / `offset` in
 * `options`; it returns whole documents, like `find`.
 * Return (or resolve) `true` to allow; `false` makes the renderer's call
 * reject with `NookForbiddenError`. A thrown error is reported to the
 * renderer as a failed call. Cancelling a subscription is not authorized
 * (a renderer may always drop its own subscription).
 *
 * Attachment operations arrive as `putAttachment`, `getAttachment` and
 * `removeAttachment` with the document id and field in `attachment`. A
 * put is authorized once, before any content is sent, with the size, MIME
 * type and name the renderer declared (the host then checks that exactly
 * that many bytes arrive, and the database checks the field's `maxSize`
 * and `accept`); a get is authorized with the stored file's size, MIME
 * type and name, before any content is sent back.
 *
 * Database-level operations (`changes`, `undo`, `redo`, `clearUndo`,
 * `watchHistory`) arrive with `collection: '*'` and the collections they
 * reach in `collections` (see {@link BridgeOp}).
 *
 * An operation made inside a renderer's `db.transaction(cb)` arrives like
 * any other, with `txId` set; refusing it rejects that call only, and the
 * renderer may go on or roll back. Beginning, committing and rolling back
 * a transaction are not authorized: they reach no data, and a commit only
 * writes operations that were allowed one by one.
 *
 * `openHost` refuses every operation when no authorizer is given. Pass
 * {@link allowCollections} for the common case, a class of your own for
 * anything finer, or {@link PermissiveAuthorizer} to allow everything.
 */
export interface Authorizer {
  authorize(sender: SenderInfo, op: BridgeOp): boolean | Promise<boolean>;
}

/** Allows every operation on every collection. Opt in explicitly. */
export class PermissiveAuthorizer implements Authorizer {
  authorize(): boolean {
    return true;
  }
}

/** Refuses every operation. What `openHost` uses when no authorizer is given. */
export class DenyAllAuthorizer implements Authorizer {
  authorize(): boolean {
    return false;
  }
}

/**
 * Allows every operation on the named collections and refuses the rest:
 * `openHost(path, { schema, authorizer: allowCollections(['todos']) })`.
 * A read that includes relations is allowed only when every included
 * collection is allowed too, and a delete that cascades (`onDelete:
 * 'cascade'` or `'setNull'`) only when every collection it reaches is.
 *
 * A database-level operation (`changes`, `undo`, `redo`, `clearUndo`) is
 * allowed when every collection it reaches is named; `watchHistory`, which
 * carries no data, is always allowed.
 *
 * It looks at collections only, not at who is asking: every page loaded in
 * an attached window gets the same access. Keep untrusted content out of
 * those windows (block navigation to other origins), or write an
 * authorizer that also checks `sender.origin`.
 */
export function allowCollections(names: readonly string[]): Authorizer {
  const allowed = new Set(names);
  return {
    authorize(_sender: SenderInfo, op: BridgeOp): boolean {
      if (op.kind === 'watchHistory') return true;
      if (op.collections !== undefined) return op.collections.every((c) => allowed.has(c));
      return (
        allowed.has(op.collection) &&
        (op.include ?? []).every((rel) => allowed.has(rel.collection)) &&
        (op.cascades ?? []).every((c) => allowed.has(c))
      );
    },
  };
}
