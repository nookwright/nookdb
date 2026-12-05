import { describe, expect, it } from 'vitest';
import { effectScope, shallowRef } from 'vue';
import type { UndoSource, UndoState } from 'nookdb/schema';
import { useUndo, type UseUndoResult } from '../index.js';

function fakeSource(): UndoSource & {
  set(s: UndoState): void;
  listeners: number;
  calls: string[];
} {
  let state: UndoState = { canUndo: false, canRedo: false };
  const listeners = new Set<(s: UndoState) => void>();
  const calls: string[] = [];
  return {
    calls,
    get listeners() {
      return listeners.size;
    },
    get canUndo() {
      return state.canUndo;
    },
    get canRedo() {
      return state.canRedo;
    },
    set(s) {
      state = s;
      for (const l of [...listeners]) l(s);
    },
    onUndoChange(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    undo() {
      calls.push('undo');
      return Promise.resolve(state.canUndo);
    },
    redo() {
      calls.push('redo');
      return Promise.resolve(state.canRedo);
    },
  };
}

function inScope(fn: () => UseUndoResult): { result: UseUndoResult; stop: () => void } {
  const scope = effectScope(true);
  const result = scope.run(fn)!;
  return { result, stop: () => scope.stop() };
}

describe('useUndo', () => {
  it('follows canUndo / canRedo and calls the handle', async () => {
    const db = fakeSource();
    const { result } = inScope(() => useUndo(db));
    expect(result.canUndo.value).toBe(false);
    db.set({ canUndo: true, canRedo: false });
    expect(result.canUndo.value).toBe(true);
    expect(await result.undo()).toBe(true);
    db.set({ canUndo: false, canRedo: true });
    expect(result.canRedo.value).toBe(true);
    expect(await result.redo()).toBe(true);
    expect(db.calls).toEqual(['undo', 'redo']);
  });

  it('stops listening when the scope is disposed', () => {
    const db = fakeSource();
    const { stop } = inScope(() => useUndo(db));
    expect(db.listeners).toBe(1);
    stop();
    expect(db.listeners).toBe(0);
  });

  it('accepts a ref that starts empty', async () => {
    const db = fakeSource();
    db.set({ canUndo: true, canRedo: false });
    const handle = shallowRef<UndoSource | null>(null);
    const { result } = inScope(() => useUndo(handle));
    expect(result.canUndo.value).toBe(false);
    expect(await result.undo()).toBe(false);
    handle.value = db;
    await Promise.resolve();
    expect(result.canUndo.value).toBe(true);
    handle.value = null;
    await Promise.resolve();
    expect(db.listeners).toBe(0);
  });
});
