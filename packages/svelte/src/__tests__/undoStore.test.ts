import { describe, expect, it } from 'vitest';
import { get } from 'svelte/store';
import type { UndoSource, UndoState } from 'nookdb/schema';
import { undoStore } from '../index.js';

function fakeSource(): UndoSource & { set(s: UndoState): void; listeners: number } {
  let state: UndoState = { canUndo: false, canRedo: false };
  const listeners = new Set<(s: UndoState) => void>();
  return {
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
    undo: () => Promise.resolve(state.canUndo),
    redo: () => Promise.resolve(state.canRedo),
  };
}

describe('undoStore', () => {
  it('holds canUndo / canRedo while subscribed', async () => {
    const db = fakeSource();
    const store = undoStore(db);
    const seen: UndoState[] = [];
    const off = store.subscribe((v) => seen.push(v));
    expect(db.listeners).toBe(1);
    db.set({ canUndo: true, canRedo: false });
    expect(seen.at(-1)).toEqual({ canUndo: true, canRedo: false });
    expect(await store.undo()).toBe(true);
    off();
    expect(db.listeners).toBe(0);
    db.set({ canUndo: false, canRedo: true });
    expect(get(store)).toEqual({ canUndo: false, canRedo: true });
  });
});
