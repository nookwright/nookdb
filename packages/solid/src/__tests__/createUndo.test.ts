import { describe, expect, it } from 'vitest';
import { createRoot } from 'solid-js';
import type { UndoSource, UndoState } from 'nookdb/schema';
import { createUndo } from '../index.js';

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

describe('createUndo', () => {
  it('follows canUndo / canRedo for the owner lifetime', async () => {
    const db = fakeSource();
    await createRoot(async (dispose) => {
      const u = createUndo(db);
      expect(u.canUndo()).toBe(false);
      db.set({ canUndo: true, canRedo: true });
      expect(u.canUndo()).toBe(true);
      expect(u.canRedo()).toBe(true);
      expect(await u.undo()).toBe(true);
      dispose();
    });
    expect(db.listeners).toBe(0);
  });
});
