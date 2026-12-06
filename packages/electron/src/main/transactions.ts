/**
 * Renderer transactions on the host side.
 *
 * A renderer's `db.transaction(cb)` runs its callback in the renderer, so
 * the host only sees its steps: `begin`, then operations carrying the
 * transaction's id, then `commit` or `rollback`. Each transaction is a
 * nookdb `beginTransaction` overlay: its writes stay in memory until the
 * commit, and it holds no write lock while the renderer is busy, so a slow
 * or stuck renderer never blocks other writers.
 *
 * What the host still has to bound is the memory those overlays hold:
 * every transaction has a deadline (`timeoutMs`) after which it is rolled
 * back, each connection may have only `maxOpen` transactions at a time,
 * and a connection that goes away (window closed, reloaded, port dropped)
 * rolls back everything it left open.
 */

import {
  beginTransaction,
  NookClosedError,
  NookInvalidArgError,
  NookTransactionError,
  type OpenTransaction,
  type SchemaDatabase,
  type SchemaShape,
} from 'nookdb';

/** Limits on renderer transactions, the `transactions` option of `openHost`. */
export interface HostTransactionOptions {
  /**
   * Milliseconds a renderer transaction may stay open, from `begin` to
   * `commit`. When it runs out the transaction is rolled back, and its
   * next operation or its commit rejects with `NookTransactionError`.
   * `0` or `Infinity` never times out. Defaults to
   * {@link DEFAULT_TRANSACTION_TIMEOUT_MS}.
   */
  timeoutMs?: number;
  /**
   * Transactions one renderer connection may have open at the same time.
   * One more `begin` rejects with `NookTransactionError`. Defaults to
   * {@link DEFAULT_MAX_OPEN_TRANSACTIONS}.
   */
  maxOpen?: number;
}

/** Default lifetime of a renderer transaction. */
export const DEFAULT_TRANSACTION_TIMEOUT_MS = 30_000;

/** Default number of transactions one renderer connection may have open. */
export const DEFAULT_MAX_OPEN_TRANSACTIONS = 16;

/** How many ended transactions a connection remembers, to explain later calls. */
const ENDED_MEMORY = 64;

/**
 * Checks the `transactions` option of `openHost`.
 *
 * @throws {NookInvalidArgError} when a limit is not a valid number.
 */
export function resolveTransactionOptions(
  options: HostTransactionOptions | undefined,
): Required<HostTransactionOptions> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TRANSACTION_TIMEOUT_MS;
  const maxOpen = options?.maxOpen ?? DEFAULT_MAX_OPEN_TRANSACTIONS;
  if (typeof timeoutMs !== 'number' || Number.isNaN(timeoutMs) || timeoutMs < 0) {
    throw new NookInvalidArgError(
      `transactions.timeoutMs must be a non-negative number of milliseconds, got ${String(timeoutMs)}`,
    );
  }
  if (typeof maxOpen !== 'number' || !Number.isSafeInteger(maxOpen) || maxOpen < 1) {
    throw new NookInvalidArgError(
      `transactions.maxOpen must be a positive integer, got ${String(maxOpen)}`,
    );
  }
  return { timeoutMs, maxOpen };
}

interface Entry {
  open: OpenTransaction<SchemaShape>;
  timer: ReturnType<typeof setTimeout> | undefined;
}

let nextTxNumber = 1;

/** The open transactions of one renderer connection. */
export class PortTransactions {
  readonly #db: SchemaDatabase<SchemaShape>;
  readonly #limits: Required<HostTransactionOptions>;
  readonly #open = new Map<string, Entry>();
  /** Why recently ended transactions ended, for a clear error on a late call. */
  readonly #ended = new Map<string, string>();
  #beginning = 0;
  #disposed = false;

  constructor(db: SchemaDatabase<SchemaShape>, limits: Required<HostTransactionOptions>) {
    this.#db = db;
    this.#limits = limits;
  }

  /** How many transactions are open (or opening). */
  get size(): number {
    return this.#open.size + this.#beginning;
  }

  /**
   * Opens a transaction and returns its id.
   *
   * @throws {NookTransactionError} when the connection already has
   *   `maxOpen` transactions open.
   */
  async begin(undoable: boolean): Promise<string> {
    if (this.#disposed) throw new NookClosedError('the connection is closed');
    if (this.size >= this.#limits.maxOpen) {
      throw new NookTransactionError(
        `too many open transactions: this window already has ${String(this.#limits.maxOpen)}`,
      );
    }
    this.#beginning += 1;
    let open: OpenTransaction<SchemaShape>;
    try {
      open = await beginTransaction(this.#db, { undoable });
    } finally {
      this.#beginning -= 1;
    }
    if (this.#disposed) {
      await open.rollback();
      throw new NookClosedError('the connection is closed');
    }
    const txId = `t${String(nextTxNumber++)}`;
    const entry: Entry = { open, timer: undefined };
    const { timeoutMs } = this.#limits;
    if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
      entry.timer = setTimeout(() => {
        void this.#end(
          txId,
          `the transaction timed out after ${String(timeoutMs)} ms and was rolled back`,
        );
      }, timeoutMs);
      // A pending deadline must not keep the process alive on its own.
      (entry.timer as { unref?: () => void }).unref?.();
    }
    this.#open.set(txId, entry);
    return txId;
  }

  /**
   * The transaction-bound collection `collection` of transaction `txId`.
   *
   * @throws {NookTransactionError} when `txId` is not open on this connection.
   */
  collection(txId: string, collection: string): unknown {
    return (this.#entry(txId).open.tx as Record<string, unknown>)[collection];
  }

  /**
   * Commits transaction `txId`.
   *
   * @throws {NookTransactionError} when it is not open; the commit's own
   *   error when another writer's commit made one of its operations fail.
   */
  async commit(txId: string): Promise<void> {
    const entry = this.#entry(txId);
    this.#forget(txId, entry, 'the transaction has already been committed');
    await entry.open.commit();
  }

  /** Rolls back transaction `txId`. Does nothing when it is not open. */
  async rollback(txId: string): Promise<void> {
    await this.#end(txId, 'the transaction has already been rolled back');
  }

  /** Rolls back every open transaction; later calls fail. Runs when the connection closes. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const txId of [...this.#open.keys()]) {
      void this.#end(txId, 'the connection closed and the transaction was rolled back');
    }
  }

  #entry(txId: string): Entry {
    const entry = this.#open.get(txId);
    if (entry !== undefined) return entry;
    const why = this.#ended.get(txId);
    throw new NookTransactionError(why ?? `unknown transaction ${JSON.stringify(txId)}`);
  }

  #forget(txId: string, entry: Entry, why: string): void {
    clearTimeout(entry.timer);
    this.#open.delete(txId);
    this.#ended.set(txId, why);
    if (this.#ended.size > ENDED_MEMORY) {
      const oldest = this.#ended.keys().next().value;
      if (oldest !== undefined) this.#ended.delete(oldest);
    }
  }

  async #end(txId: string, why: string): Promise<void> {
    const entry = this.#open.get(txId);
    if (entry === undefined) return;
    this.#forget(txId, entry, why);
    await entry.open.rollback();
  }
}
