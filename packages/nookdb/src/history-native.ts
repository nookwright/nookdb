/**
 * The {@link HistoryBackend} of a main-process handle: the native binding.
 */

import { NookInvalidArgError } from './errors.js';
import {
  sharedWatch,
  type ChangeLogPage,
  type HistoryBackend,
  type UndoOutcomeWire,
  type UndoState,
} from './changes.js';

/** The native binding methods behind the change log and undo. */
export interface HistoryNative {
  /** Resolves to a page as JSON: `{"entries":[…],"head":n,"oldest":n,"next":n}`. */
  changeLogRead(since: number, limit: number, collectionsJson?: string): Promise<string>;
  changeLogEnabled(): boolean;
  enableUndo(optionsJson: string): void;
  undoState(): { canUndo: boolean; canRedo: boolean };
  clearUndo(): void;
  /** Resolves to the outcome as JSON (see {@link UndoOutcomeWire}). */
  undo(): Promise<string>;
  redo(): Promise<string>;
  watchCommits(onCommit: (arg: string) => void): void;
  unwatchCommits(): void;
}

function unsupported(): never {
  throw new NookInvalidArgError('this database binding has no change log or undo support');
}

/** Builds the backend over `native`, which may predate these methods. */
export function nativeHistoryBackend(native: Partial<HistoryNative>): HistoryBackend {
  const has = (m: keyof HistoryNative): boolean => typeof native[m] === 'function';
  const watch = sharedWatch(
    (onCommit) => {
      if (has('watchCommits'))
        native.watchCommits?.(() => {
          onCommit();
        });
    },
    () => {
      try {
        native.unwatchCommits?.();
      } catch {
        // Closed already: the watcher went with the database.
      }
    },
  );
  return {
    async read(since, limit, collections): Promise<ChangeLogPage> {
      if (!has('changeLogRead') || !has('changeLogEnabled')) unsupported();
      if (native.changeLogEnabled?.() !== true) {
        throw new NookInvalidArgError(
          'the change log is off; open the database with { changeLog: true } to record changes',
        );
      }
      const json = await native.changeLogRead!(
        since,
        limit,
        collections === undefined ? undefined : JSON.stringify(collections),
      );
      return JSON.parse(json) as ChangeLogPage;
    },
    async undo(): Promise<UndoOutcomeWire> {
      if (!has('undo')) unsupported();
      return JSON.parse(await native.undo!()) as UndoOutcomeWire;
    },
    async redo(): Promise<UndoOutcomeWire> {
      if (!has('redo')) unsupported();
      return JSON.parse(await native.redo!()) as UndoOutcomeWire;
    },
    clearUndo(): Promise<void> {
      if (!has('clearUndo')) unsupported();
      native.clearUndo!();
      return Promise.resolve();
    },
    undoState(): UndoState {
      if (!has('undoState')) return { canUndo: false, canRedo: false };
      try {
        const s = native.undoState!();
        return { canUndo: s.canUndo, canRedo: s.canRedo };
      } catch {
        // A closed database has nothing to undo.
        return { canUndo: false, canRedo: false };
      }
    },
    watch,
  };
}
