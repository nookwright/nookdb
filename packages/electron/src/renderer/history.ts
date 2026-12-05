import {
  sharedWatch,
  type ChangeLogPage,
  type HistoryBackend,
  type UndoOutcomeWire,
  type UndoState,
} from 'nookdb/schema';
import type { RpcDispatcher } from '../shared/rpc.js';
import { mapBridgeError } from '../shared/errors.js';
import type { Envelope, HistoryAction } from '../shared/wire.js';

/**
 * The renderer's {@link HistoryBackend}: the change log, undo and commit
 * pings of the main-process database, over the bridge.
 *
 * `undoState()` is the latest state the host reported: it is kept current
 * while something watches (`onUndoChange`, a `changes()` stream) and after
 * each `undo` / `redo` / `clearUndo` from this renderer.
 */
export function remoteHistoryBackend(dispatcher: RpcDispatcher): HistoryBackend {
  let state: UndoState = { canUndo: false, canRedo: false };
  let commit: (() => void) | undefined;
  let fail: ((err: unknown) => void) | undefined;
  let watching = false;

  const setState = (next: UndoState | undefined): void => {
    if (next !== undefined) state = { canUndo: next.canUndo, canRedo: next.canRedo };
  };

  dispatcher.onUnhandled((env: Envelope) => {
    if (env.type === 'history-ping' && watching) {
      setState(env.state);
      commit?.();
    }
  });
  dispatcher.onClose((err) => {
    watching = false;
    state = { canUndo: false, canRedo: false };
    fail?.(err);
  });

  const call = async (action: HistoryAction, args?: unknown): Promise<unknown> => {
    const r = await dispatcher.send({
      type: 'history',
      id: '', // replaced by the dispatcher
      action,
      argsJson: args === undefined ? undefined : JSON.stringify(args),
    });
    if (!r.ok) throw mapBridgeError(r.error);
    return r.value;
  };

  const step = async (action: 'undo' | 'redo'): Promise<UndoOutcomeWire> => {
    const value = (await call(action)) as UndoOutcomeWire & { state?: UndoState };
    setState(value.state);
    return value;
  };

  const watch = sharedWatch(
    (onCommit, onError) => {
      commit = onCommit;
      fail = onError;
      watching = true;
      dispatcher
        .send({ type: 'history-watch', id: '' })
        .then((r) => {
          if (!r.ok) throw mapBridgeError(r.error);
          setState(r.value as UndoState);
          // The state may have moved before the watch started.
          onCommit();
        })
        .catch((err: unknown) => {
          watching = false;
          onError(err);
        });
    },
    () => {
      watching = false;
      commit = undefined;
      fail = undefined;
      dispatcher.postCancel({ type: 'history-unwatch' });
    },
  );

  return {
    async read(since, limit, collections): Promise<ChangeLogPage> {
      return (await call('read', {
        since,
        limit,
        ...(collections === undefined ? {} : { collections }),
      })) as ChangeLogPage;
    },
    undo: () => step('undo'),
    redo: () => step('redo'),
    async clearUndo(): Promise<void> {
      const value = (await call('clearUndo')) as { state?: UndoState };
      setState(value.state);
    },
    undoState: () => ({ ...state }),
    watch,
  };
}
