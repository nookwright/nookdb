/**
 * Control messages between the main process and the database utility
 * process (`openUtilityHost`). They travel over the utility process's
 * parent port; renderer traffic never does: each renderer's port is
 * transferred to the utility process once and the renderer talks to it
 * directly.
 */

import type { ChangeLogOptions, UndoOptions } from 'nookdb';
import type { BridgeOp, SenderInfo } from '../shared/authorizer.js';
import type { SerializedError } from '../shared/wire.js';
import type { HostTransactionOptions } from '../main/transactions.js';

/** The plain-data options the utility process opens the database with. */
export interface UtilityOpenOptions {
  changeLog?: boolean | ChangeLogOptions;
  undo?: boolean | UndoOptions;
  transactions?: HostTransactionOptions;
  maxAttachmentSize?: number;
  maxSubscriptions?: number;
  /**
   * The encryption key, copied for this message. It crosses to the utility
   * process over its parent port, which zeroes its copy once the database
   * is open (the key then lives in that process's native memory, as it
   * does in the main process with `openHost`).
   */
  encryption?: { key: Uint8Array };
}

/** Main process → utility process. */
export type ToUtility =
  /** Open the database. Answered with `nook:ready` or `nook:init-error`. */
  | {
      type: 'nook:init';
      path: string;
      /** File URL of the host module (exports `schema`, optional `authorizer` and `migrations`). */
      moduleUrl: string;
      options: UtilityOpenOptions;
      /** `true` when the authorizer runs in the main process (`nook:authorize` round trips). */
      authorizeInMain: boolean;
    }
  /** Serve the renderer port transferred with this message. */
  | { type: 'nook:connect'; connectionId: number; sender: SenderInfo }
  /** Drop a connection (its window was detached or reloaded). */
  | { type: 'nook:disconnect'; connectionId: number }
  /** The main-process authorizer's answer to a `nook:authorize`. */
  | { type: 'nook:authorized'; id: number; allowed: boolean; error?: SerializedError }
  /** Close every connection and the database, then exit. */
  | { type: 'nook:close' };

/** Utility process → main process. */
export type FromUtility =
  /** The database is open. `hasAuthorizer` is `false` when every renderer op is refused. */
  | { type: 'nook:ready'; hasAuthorizer: boolean }
  | { type: 'nook:init-error'; error: SerializedError }
  /** Ask the main-process authorizer about `op`. */
  | { type: 'nook:authorize'; id: number; sender: SenderInfo; op: BridgeOp }
  | { type: 'nook:closed' };

/** The parts of an Electron `MessagePortMain` the utility side uses. */
export interface PortMainLike {
  on(event: 'message', listener: (e: { data: unknown }) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  postMessage(value: unknown): void;
  start(): void;
  close(): void;
}

/** `process.parentPort` inside an Electron utility process. */
export interface ParentPortLike {
  on(event: 'message', listener: (e: { data: unknown; ports: PortMainLike[] }) => void): unknown;
  postMessage(message: unknown): void;
}
