import { Channel } from '@tauri-apps/api/core';
import {
  sharedWatch,
  type ChangeLogPage,
  type HistoryBackend,
  type UndoOutcomeWire,
  type UndoState,
} from 'nookdb/schema';
import { callPlugin, releaseChannel, type TauriNative } from './native.js';

/**
 * The change log, undo and commit pings of the database, over the plugin.
 *
 * Every plugin call is asynchronous while `canUndo` / `canRedo` are read
 * synchronously, so this keeps the latest undo state the plugin reported:
 * from each `undo` / `redo` / `clearUndo` and from the commit pings, which
 * run while something watches (`onUndoChange`, `useUndo`, a `changes()`
 * stream) and, when undo is enabled, for as long as the connection is open.
 */
export function tauriHistoryBackend(native: TauriNative, initial: UndoState): HistoryBackend {
  let state: UndoState = { canUndo: initial.canUndo, canRedo: initial.canRedo };
  const setState = (next: UndoState | undefined): void => {
    if (next !== undefined) state = { canUndo: next.canUndo, canRedo: next.canRedo };
  };
  let channel: Channel<string> | undefined;

  const watch = sharedWatch(
    (onCommit, onError) => {
      const ch = new Channel<string>((json) => {
        try {
          setState(JSON.parse(json) as UndoState);
        } catch {
          // A malformed ping still means something was committed.
        }
        onCommit();
      });
      channel = ch;
      native
        .call<UndoState>('watch_commits', { connection: native.connection, onCommit: ch })
        .then((s) => {
          setState(s);
          // The state may have moved before the watch started.
          onCommit();
        })
        .catch((err: unknown) => {
          releaseChannel(ch);
          if (channel === ch) channel = undefined;
          onError(err);
        });
    },
    () => {
      if (channel !== undefined) releaseChannel(channel);
      channel = undefined;
      if (!native.closed) {
        void callPlugin('unwatch_commits', { connection: native.connection }).catch(
          () => undefined,
        );
      }
    },
  );
  native.onClose(() => {
    if (channel !== undefined) releaseChannel(channel);
    channel = undefined;
    state = { canUndo: false, canRedo: false };
  });

  const step = async (cmd: 'undo' | 'redo'): Promise<UndoOutcomeWire> => {
    const outcome = JSON.parse(await native.call<string>(cmd)) as UndoOutcomeWire & {
      state?: UndoState;
    };
    setState(outcome.state);
    return outcome;
  };

  return {
    async read(since, limit, collections): Promise<ChangeLogPage> {
      const json = await native.call<string>('change_log_read', {
        since,
        limit,
        ...(collections === undefined ? {} : { collections }),
      });
      return JSON.parse(json) as ChangeLogPage;
    },
    undo: () => step('undo'),
    redo: () => step('redo'),
    async clearUndo(): Promise<void> {
      setState(await native.call<UndoState>('clear_undo'));
    },
    undoState: () => ({ ...state }),
    watch,
  };
}
