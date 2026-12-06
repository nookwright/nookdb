/**
 * The nookdb native interface (`NativeSchemaDatabase`) over the Tauri
 * plugin's commands. `nookdb/adapter` builds the typed database handle on
 * top of it, so collections, live queries, transactions and migrations run
 * the same code as with `open()` in Node.
 */

import { Channel, invoke } from '@tauri-apps/api/core';
import {
  NookClosedError,
  NookEncryptionError,
  NookError,
  type LiveKind,
  type UndoState,
} from 'nookdb/schema';
import type { NativeSchemaDatabase } from 'nookdb/adapter';
import { toNookError } from './errors.js';

/** The prefix of every plugin command. */
export const PLUGIN = 'plugin:nookdb|';

/** What the plugin's `open` command returns. */
export interface OpenInfo {
  connection: number;
  changeLog: boolean;
  undoState: UndoState;
}

/**
 * Stops delivering `channel`'s messages and frees its callback slot in the
 * webview (what `Channel` does itself once the Rust side drops it).
 */
export function releaseChannel(channel: Channel<string>): void {
  channel.onmessage = () => undefined;
  const internals = (
    globalThis as { __TAURI_INTERNALS__?: { unregisterCallback?: (id: number) => void } }
  ).__TAURI_INTERNALS__;
  internals?.unregisterCallback?.(channel.id);
}

/** Calls plugin command `cmd`, mapping a rejection to a typed `NookError`. */
export async function callPlugin<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  try {
    return await invoke<T>(PLUGIN + cmd, args);
  } catch (err) {
    throw toNookError(err);
  }
}

/** The error every attachment method rejects with over the Tauri plugin. */
export function attachmentsUnsupported(): NookError {
  return new NookError(
    'attachments are not supported with @nookdb/tauri yet: putAttachment, getAttachment, openAttachmentStream and removeAttachment are available with open() and @nookdb/electron',
  );
}

const rejectAttachments = (): Promise<never> => Promise.reject(attachmentsUnsupported());

/** The native interface plus what the Tauri client adds. */
export interface TauriNative extends NativeSchemaDatabase {
  readonly connection: number;
  /** `true` once `close()` was called. */
  readonly closed: boolean;
  /** Runs `fn` when the connection closes. */
  onClose(fn: () => void): void;
  /** Calls a plugin command on this connection (rejects once closed). */
  call<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
}

/**
 * Builds the native interface for connection `connection` (returned by the
 * plugin's `open`). Every database command is a plugin command; documents,
 * filters and options travel as the same JSON strings the Node binding
 * takes, and the plugin's `"[kind] message"` errors map to the same error
 * classes.
 */
export function tauriNative(connection: number): TauriNative {
  let closed = false;
  const closeHooks: (() => void)[] = [];
  const channels = new Map<string, Channel<string>>();

  const call = <T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> =>
    closed ? Promise.reject(new NookClosedError('database is closed')) : callPlugin<T>(cmd, args);

  const native: TauriNative = {
    connection,
    get closed() {
      return closed;
    },
    onClose(fn) {
      closeHooks.push(fn);
    },
    call,

    insert: (collection, docJson) => call('insert', { collection, docJson }),
    insertMany: (collection, docsJson) => call('insert_many', { collection, docsJson }),
    find: (collection, filterJson, optionsJson) =>
      call('find', { collection, filterJson, optionsJson }),
    findOne: (collection, filterJson, optionsJson) =>
      call('find_one', { collection, filterJson, optionsJson }),
    count: (collection, filterJson, optionsJson) =>
      call('count', { collection, filterJson, optionsJson }),
    explain: (collection, filterJson, optionsJson) =>
      call('explain', { collection, filterJson, optionsJson }),
    aggregate: (collection, filterJson, specJson) =>
      call('aggregate', { collection, filterJson, specJson }),
    explainAggregate: (collection, filterJson, specJson) =>
      call('explain_aggregate', { collection, filterJson, specJson }),
    deleteMany: (collection, filterJson) => call('delete_many', { collection, filterJson }),
    update: (collection, filterJson, opsJson) =>
      call('update', { collection, filterJson, opsJson }),
    upsert: (collection, docJson) => call('upsert', { collection, docJson }),
    search: (collection, query, optionsJson) => call('search', { collection, query, optionsJson }),
    explainSearch: (collection, query, optionsJson) =>
      call('explain_search', { collection, query, optionsJson }),

    beginWriteTxn: (undoable) => call('begin_tx', { connection, undoable }),
    commitWriteTxn: (tx) => call('commit_tx', { tx }),
    rollbackWriteTxn: (tx) => call('rollback_tx', { tx }),
    txInsert: (tx, collection, docJson) => call('tx_insert', { tx, collection, docJson }),
    txInsertMany: (tx, collection, docsJson) =>
      call('tx_insert_many', { tx, collection, docsJson }),
    txFind: (tx, collection, filterJson, optionsJson) =>
      call('tx_find', { tx, collection, filterJson, optionsJson }),
    txFindOne: (tx, collection, filterJson, optionsJson) =>
      call('tx_find_one', { tx, collection, filterJson, optionsJson }),
    txCount: (tx, collection, filterJson, optionsJson) =>
      call('tx_count', { tx, collection, filterJson, optionsJson }),
    txAggregate: (tx, collection, filterJson, specJson) =>
      call('tx_aggregate', { tx, collection, filterJson, specJson }),
    txDeleteMany: (tx, collection, filterJson) =>
      call('tx_delete_many', { tx, collection, filterJson }),
    txUpdate: (tx, collection, filterJson, opsJson) =>
      call('tx_update', { tx, collection, filterJson, opsJson }),
    txUpsert: (tx, collection, docJson) => call('tx_upsert', { tx, collection, docJson }),
    txSearch: (tx, collection, query, optionsJson) =>
      call('tx_search', { tx, collection, query, optionsJson }),
    txRecordMigration: (tx, version) => call('tx_record_migration', { tx, version }),

    // The plugin has no attachment commands yet. `maxAttachmentSize` is
    // asked first by every put, so throwing there rejects the put before any
    // content is read.
    maxAttachmentSize: () => {
      throw attachmentsUnsupported();
    },
    putAttachment: rejectAttachments,
    getAttachment: rejectAttachments,
    attachmentInfo: rejectAttachments,
    readAttachmentChunk: rejectAttachments,
    removeAttachment: rejectAttachments,
    txPutAttachment: rejectAttachments,
    txGetAttachment: rejectAttachments,
    txRemoveAttachment: rejectAttachments,

    // The plugin opens databases unencrypted. As on any unencrypted
    // database, `rekey(null)` has nothing to do and `rekey(key)` is refused.
    rekey: (key) =>
      key === null
        ? Promise.resolve()
        : Promise.reject(
            new NookEncryptionError(
              'encryption at rest is not supported with @nookdb/tauri yet: the database is not encrypted',
            ),
          ),

    verifyReferences: () => call('verify_references'),
    backup: (path) => call('backup', { path }),
    restore: (path, options) => call('restore', { path, options }),
    migrateStatus: () => call('migrate_status'),
    migrateRun: (versions) => call('migrate_run', { versions }),
    migrateListApplied: () => call('migrate_list_applied'),
    migratePlan: (versions) => call('migrate_plan', { versions }),
    migrateListPending: (versions) => call('migrate_list_pending', { versions }),
    listCollectionNames: () => call('list_collection_names'),

    async live(
      collection: string,
      filterJson: string,
      optionsJson: string | undefined,
      onEmit: (envelopeJson: string) => void,
      kind?: LiveKind,
    ) {
      // One channel per query: the plugin delivers its envelopes in order.
      const channel = new Channel<string>(onEmit);
      try {
        const reg = await call<{ subscriptionId: string; initialJson: string }>('live', {
          connection,
          collection,
          filterJson,
          optionsJson,
          kind,
          onEmit: channel,
        });
        if (closed) {
          releaseChannel(channel);
        } else {
          channels.set(reg.subscriptionId, channel);
        }
        return reg;
      } catch (err) {
        releaseChannel(channel);
        throw err;
      }
    },
    liveCancel(subscriptionId: string): void {
      const channel = channels.get(subscriptionId);
      if (channel !== undefined) releaseChannel(channel);
      channels.delete(subscriptionId);
      if (!closed) {
        void callPlugin('live_cancel', { subscriptionId }).catch(() => undefined);
      }
    },

    close(): void {
      if (closed) return;
      closed = true;
      for (const fn of closeHooks.splice(0)) {
        try {
          fn();
        } catch {
          // A hook failing must not keep the connection open.
        }
      }
      for (const channel of channels.values()) releaseChannel(channel);
      channels.clear();
      // The plugin discards the connection's transactions and stops its
      // live queries; the database stays open for other windows.
      void callPlugin('close', { connection }).catch(() => undefined);
    },
  };
  return native;
}
