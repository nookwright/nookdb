/**
 * File attachments: the `s.attachment()` field type's metadata, the data a
 * put accepts, and the collection methods that put, read, stream and
 * remove an attachment.
 *
 * The document holds the metadata; the content is stored by the database,
 * once per distinct file (content-addressed by SHA-256), in chunks.
 */

import { mapNativeError, NookConflictError, NookInvalidArgError } from './errors.js';

/** What an `s.attachment()` field holds: the metadata of the stored file. */
export interface AttachmentMeta {
  /** Unique per put (32 hex characters). */
  readonly id: string;
  /** The file name given to `putAttachment` (may be empty). */
  readonly name: string;
  /** The MIME type, lower case (`application/octet-stream` by default). */
  readonly mime: string;
  /** Content length in bytes. */
  readonly size: number;
  /** SHA-256 of the content, lower-case hex. */
  readonly sha256: string;
}

/** The names of the attachment fields of the document type `TDoc`. */
export type AttachmentField<TDoc> = {
  [K in keyof TDoc & string]-?: NonNullable<TDoc[K]> extends AttachmentMeta ? K : never;
}[keyof TDoc & string];

/**
 * The content `putAttachment` accepts: bytes (`Buffer`, `Uint8Array`,
 * `ArrayBuffer`), a `Blob` / `File`, a web `ReadableStream`, or any async
 * iterable of byte chunks (a Node `Readable`, e.g. `fs.createReadStream`).
 * Streams are read into memory, up to the size limit, before the write.
 */
export type AttachmentData =
  | Uint8Array
  | ArrayBuffer
  | Blob
  | ReadableStream<Uint8Array>
  | AsyncIterable<Uint8Array | string>;

/** Options of `putAttachment`. */
export interface PutAttachmentOptions {
  /** The file name kept in the metadata. Defaults to a `File`'s name, else `''`. */
  name?: string;
  /**
   * The MIME type (`image/png`). Defaults to a `Blob`'s type, else
   * `application/octet-stream`. Checked against the field's `.accept()`.
   */
  mime?: string;
}

/** An attachment read in full by `getAttachment`. */
export interface StoredAttachment {
  readonly meta: AttachmentMeta;
  readonly data: Buffer;
}

/** An attachment opened by `openAttachmentStream`. */
export interface AttachmentStream {
  readonly meta: AttachmentMeta;
  /**
   * The content as a web `ReadableStream`, read from the database one
   * chunk (1 MiB) at a time as it is consumed. Errors with
   * `NookConflictError` if the content is reclaimed while it is read
   * (every document holding it was changed or deleted). Use
   * `Readable.fromWeb(stream)` from `node:stream` for a Node stream.
   */
  readonly stream: ReadableStream<Uint8Array>;
}

/** The attachment methods of a collection (see `Collection`). */
export interface AttachmentMethods<TDoc> {
  /**
   * Stores `data` as the attachment `field` of the document `id` and
   * returns the metadata the document now holds. The content and the
   * document are written in one transaction; the attachment the field held
   * before is released (its content is deleted once nothing refers to it).
   * Live queries over the document emit, like for any update.
   *
   * @throws {NookInvalidArgError} when no document has id `id`, the content
   *   is larger than the field's `.maxSize()` or the database's
   *   `maxAttachmentSize`, or its MIME type is malformed or not accepted.
   * @throws {NookSchemaError} when `field` is not an attachment field.
   */
  putAttachment(
    id: string,
    field: AttachmentField<TDoc>,
    data: AttachmentData,
    options?: PutAttachmentOptions,
  ): Promise<AttachmentMeta>;
  /**
   * The attachment `field` of the document `id` with its content, or
   * `null` when there is no such document or it holds no attachment.
   */
  getAttachment(id: string, field: AttachmentField<TDoc>): Promise<StoredAttachment | null>;
  /**
   * Clears the attachment `field` of the document `id` (`null` when the
   * field is nullable, removed otherwise) and releases its content.
   * `false` when the document held no attachment there.
   *
   * @throws {NookInvalidArgError} when no document has id `id`.
   */
  removeAttachment(id: string, field: AttachmentField<TDoc>): Promise<boolean>;
}

/** The attachment methods of a top-level collection. */
export interface CollectionAttachmentMethods<TDoc> extends AttachmentMethods<TDoc> {
  /**
   * Like `getAttachment`, but streams the content instead of reading it
   * all into memory. `null` when there is no attachment.
   */
  openAttachmentStream(id: string, field: AttachmentField<TDoc>): Promise<AttachmentStream | null>;
}

/** The native attachment entry points (see `crates/nookdb-napi/src/attachments.rs`). */
export interface NativeAttachments {
  putAttachment(
    collection: string,
    docId: string,
    field: string,
    data: Buffer,
    name?: string,
    mime?: string,
  ): Promise<string>;
  getAttachment(
    collection: string,
    docId: string,
    field: string,
  ): Promise<{ meta: string; data: Buffer } | null>;
  attachmentInfo(collection: string, docId: string, field: string): Promise<string | null>;
  readAttachmentChunk(sha256: string, index: number): Promise<Buffer | null>;
  removeAttachment(collection: string, docId: string, field: string): Promise<boolean>;
  maxAttachmentSize(): number;
  txPutAttachment(
    txHandle: number,
    collection: string,
    docId: string,
    field: string,
    data: Buffer,
    name?: string,
    mime?: string,
  ): Promise<string>;
  txGetAttachment(
    txHandle: number,
    collection: string,
    docId: string,
    field: string,
  ): Promise<{ meta: string; data: Buffer } | null>;
  txRemoveAttachment(
    txHandle: number,
    collection: string,
    docId: string,
    field: string,
  ): Promise<boolean>;
}

/** The part of a collection builder read here. */
interface FieldsLike {
  readonly _fields: Record<string, { readonly _state: { type: string; maxSize?: number } }>;
}

/**
 * The largest content `field` accepts: its `.maxSize()` or the database
 * limit, whichever is smaller. A field that is not an attachment field is
 * left to the database to reject.
 */
function limitOf(native: NativeAttachments, builder: FieldsLike, field: string): number {
  const global = native.maxAttachmentSize();
  const st = Object.hasOwn(builder._fields, field) ? builder._fields[field]?._state : undefined;
  return st?.type === 'attachment' && st.maxSize !== undefined
    ? Math.min(st.maxSize, global)
    : global;
}

function tooLarge(size: number, limit: number, collection: string, field: string): Error {
  return new NookInvalidArgError(
    `attachment too large: ${size > limit ? String(size) : `more than ${String(limit)}`} bytes exceeds the ${String(limit)}-byte limit of ${collection}.${field}`,
  );
}

function isAsyncIterable(v: unknown): v is AsyncIterable<unknown> {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function'
  );
}

function isReadableStream(v: unknown): v is ReadableStream<Uint8Array> {
  return (
    typeof v === 'object' && v !== null && typeof (v as ReadableStream).getReader === 'function'
  );
}

function chunkBytes(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk;
  if (typeof chunk === 'string') return Buffer.from(chunk, 'utf8');
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  throw new NookInvalidArgError('attachment stream chunks must be Uint8Array, Buffer or string');
}

/** Collects stream chunks, failing as soon as they pass `limit` bytes. */
async function collect(
  chunks: AsyncIterable<unknown>,
  limit: number,
  fail: (size: number) => Error,
): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of chunks) {
    const bytes = chunkBytes(chunk);
    size += bytes.byteLength;
    if (size > limit) throw fail(size);
    parts.push(bytes);
  }
  return Buffer.concat(parts, size);
}

async function* readerChunks(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    // Stops the source when the limit cut the read short.
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** The put's content and the name and type a `File` / `Blob` carries. */
interface Prepared {
  readonly bytes: Buffer;
  readonly name: string | undefined;
  readonly mime: string | undefined;
}

/**
 * Reads `data` into one buffer, checking `limit` before (sized inputs) or
 * while (streams) reading.
 *
 * @internal Shared with the transaction proxy.
 */
export async function prepareAttachment(
  native: NativeAttachments,
  builder: FieldsLike,
  collection: string,
  field: string,
  data: AttachmentData,
  options: PutAttachmentOptions = {},
): Promise<Prepared> {
  if (typeof options !== 'object' || options === null) {
    throw new NookInvalidArgError('putAttachment options must be an object');
  }
  const limit = limitOf(native, builder, field);
  const fail = (size: number): Error => tooLarge(size, limit, collection, field);
  let bytes: Buffer;
  let name = options.name;
  let mime = options.mime;
  if (data instanceof Uint8Array) {
    if (data.byteLength > limit) throw fail(data.byteLength);
    bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  } else if (data instanceof ArrayBuffer) {
    if (data.byteLength > limit) throw fail(data.byteLength);
    bytes = Buffer.from(data);
  } else if (typeof Blob !== 'undefined' && data instanceof Blob) {
    if (data.size > limit) throw fail(data.size);
    bytes = Buffer.from(await data.arrayBuffer());
    if (name === undefined && typeof (data as File).name === 'string') {
      name = (data as File).name;
    }
    if (mime === undefined && data.type !== '') mime = data.type;
  } else if (isReadableStream(data)) {
    bytes = await collect(readerChunks(data), limit, fail);
  } else if (isAsyncIterable(data)) {
    bytes = await collect(data, limit, fail);
  } else {
    throw new NookInvalidArgError(
      'putAttachment data must be a Buffer, Uint8Array, ArrayBuffer, Blob, ReadableStream or async iterable',
    );
  }
  if (name !== undefined && typeof name !== 'string') {
    throw new NookInvalidArgError('putAttachment options.name must be a string');
  }
  if (mime !== undefined && typeof mime !== 'string') {
    throw new NookInvalidArgError('putAttachment options.mime must be a string');
  }
  return { bytes, name, mime };
}

/** @internal */
export function parseMeta(json: string): AttachmentMeta {
  return JSON.parse(json) as AttachmentMeta;
}

/** @internal */
export function parseStored(got: { meta: string; data: Buffer } | null): StoredAttachment | null {
  return got === null ? null : { meta: parseMeta(got.meta), data: got.data };
}

function assertId(id: unknown): asserts id is string {
  if (typeof id !== 'string') throw new NookInvalidArgError('document id must be a string');
}

/** Wraps a native call so its `[kind] message` error becomes a typed one. */
async function call<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (err) {
    throw mapNativeError(err);
  }
}

/**
 * The attachment methods of the collection `collection`.
 *
 * @internal
 */
export function attachmentMethods<TDoc>(
  native: NativeAttachments,
  collection: string,
  builder: FieldsLike,
): CollectionAttachmentMethods<TDoc> {
  return {
    async putAttachment(id, field, data, options) {
      assertId(id);
      const p = await prepareAttachment(native, builder, collection, field, data, options);
      return parseMeta(
        await call(() =>
          native.putAttachment(collection, id, field, p.bytes, p.name, p.mime),
        ),
      );
    },
    async getAttachment(id, field) {
      assertId(id);
      return parseStored(await call(() => native.getAttachment(collection, id, field)));
    },
    async removeAttachment(id, field) {
      assertId(id);
      return call(() => native.removeAttachment(collection, id, field));
    },
    async openAttachmentStream(id, field) {
      assertId(id);
      const info = await call(() => native.attachmentInfo(collection, id, field));
      if (info === null) return null;
      const { meta, chunks } = JSON.parse(info) as { meta: AttachmentMeta; chunks: number };
      let next = 0;
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (next >= chunks) {
            controller.close();
            return;
          }
          const index = next++;
          const chunk = await call(() => native.readAttachmentChunk(meta.sha256, index));
          if (chunk === null) {
            controller.error(
              new NookConflictError(
                `attachment content ${meta.sha256} is no longer stored (the document changed while it was read)`,
              ),
            );
            return;
          }
          controller.enqueue(chunk);
        },
      });
      return { meta, stream };
    },
  };
}

/**
 * The attachment methods of `tx[collection]` inside `db.transaction`.
 *
 * @internal
 */
export function txAttachmentMethods<TDoc>(
  native: NativeAttachments,
  txHandle: number,
  collection: string,
  builder: FieldsLike,
): AttachmentMethods<TDoc> {
  return {
    async putAttachment(id, field, data, options) {
      assertId(id);
      const p = await prepareAttachment(native, builder, collection, field, data, options);
      return parseMeta(
        await call(() =>
          native.txPutAttachment(txHandle, collection, id, field, p.bytes, p.name, p.mime),
        ),
      );
    },
    async getAttachment(id, field) {
      assertId(id);
      return parseStored(await call(() => native.txGetAttachment(txHandle, collection, id, field)));
    },
    async removeAttachment(id, field) {
      assertId(id);
      return call(() => native.txRemoveAttachment(txHandle, collection, id, field));
    },
  };
}
