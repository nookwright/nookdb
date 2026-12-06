import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { useState } from 'react';
import type { UndoSource, UndoState } from 'nookdb/schema';
import { useUndo } from '../index.js';

afterEach(cleanup);

/** An UndoSource whose state the test drives. */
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

function Buttons({ db }: { db: UndoSource | null }) {
  const { undo, redo, canUndo, canRedo } = useUndo(db);
  return (
    <div>
      <button disabled={!canUndo} onClick={() => void undo()}>
        undo
      </button>
      <button disabled={!canRedo} onClick={() => void redo()}>
        redo
      </button>
    </div>
  );
}

describe('useUndo', () => {
  it('follows canUndo / canRedo and calls the handle', async () => {
    const db = fakeSource();
    render(<Buttons db={db} />);
    const undoBtn = screen.getByText<HTMLButtonElement>('undo');
    const redoBtn = screen.getByText<HTMLButtonElement>('redo');
    expect(undoBtn.disabled).toBe(true);
    act(() => db.set({ canUndo: true, canRedo: false }));
    expect(undoBtn.disabled).toBe(false);
    expect(redoBtn.disabled).toBe(true);
    await act(async () => {
      undoBtn.click();
      await Promise.resolve();
    });
    expect(db.calls).toEqual(['undo']);
    act(() => db.set({ canUndo: false, canRedo: true }));
    expect(undoBtn.disabled).toBe(true);
    expect(redoBtn.disabled).toBe(false);
  });

  it('picks up the state the handle already has', () => {
    const db = fakeSource();
    db.set({ canUndo: true, canRedo: true });
    render(<Buttons db={db} />);
    expect(screen.getByText<HTMLButtonElement>('undo').disabled).toBe(false);
    expect(screen.getByText<HTMLButtonElement>('redo').disabled).toBe(false);
  });

  it('stops listening on unmount', () => {
    const db = fakeSource();
    const { unmount } = render(<Buttons db={db} />);
    expect(db.listeners).toBeGreaterThan(0);
    unmount();
    expect(db.listeners).toBe(0);
  });

  it('works with no handle yet, then follows the one it gets', () => {
    const db = fakeSource();
    db.set({ canUndo: true, canRedo: false });
    let connect: () => void = () => {};
    function App() {
      const [handle, setHandle] = useState<UndoSource | null>(null);
      connect = () => setHandle(db);
      return <Buttons db={handle} />;
    }
    render(<App />);
    expect(screen.getByText<HTMLButtonElement>('undo').disabled).toBe(true);
    act(() => connect());
    expect(screen.getByText<HTMLButtonElement>('undo').disabled).toBe(false);
  });
});
