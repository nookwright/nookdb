import React, { useState } from 'react';
import { useLive, useUndo } from '@nookdb/react';
import type { TauriDatabase } from '@nookdb/tauri';
import type { schema } from './schema.js';

type DB = TauriDatabase<typeof schema>;

export function App({ db }: { db: DB }) {
  // A live query: re-renders whenever a commit changes the result, from this
  // window, another window or the Rust side.
  const todos = useLive(() => db.todos.live({}, { sort: { createdAt: 'asc' } }), [db]);
  const { canUndo, canRedo } = useUndo(db);
  const [title, setTitle] = useState('');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function write(action: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function add(e: React.FormEvent) {
    e.preventDefault();
    if (!title.trim()) return;
    void write(async () => {
      await db.transaction((tx) => tx.todos.insert({ title: title.trim() }));
      setTitle('');
    });
  }

  return (
    <main
      style={{
        fontFamily: 'ui-sans-serif, system-ui',
        maxWidth: 640,
        margin: '2rem auto',
        overflowWrap: 'anywhere',
      }}
    >
      <h1>todo · nookdb · Tauri</h1>
      <form onSubmit={add} style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 16 }}>
        <input
          disabled={busy}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="What needs doing?"
          style={{ flex: '1 1 12rem', minWidth: 0, padding: 8, fontSize: 16 }}
        />
        <button type="submit" disabled={busy}>
          Add
        </button>
        <button
          type="button"
          disabled={busy || !canUndo}
          onClick={() => void write(() => db.undo())}
        >
          Undo
        </button>
        <button
          type="button"
          disabled={busy || !canRedo}
          onClick={() => void write(() => db.redo())}
        >
          Redo
        </button>
      </form>
      {error && <p role="alert">{error}</p>}
      <ul style={{ listStyle: 'none', padding: 0 }}>
        {todos.map((t) => (
          <li key={t.id} style={{ display: 'flex', gap: 8, padding: '6px 0' }}>
            <input
              type="checkbox"
              disabled={busy}
              checked={t.done}
              onChange={() => void write(() => db.todos.update({ id: t.id }, { done: !t.done }))}
            />
            <span style={{ flex: 1, textDecoration: t.done ? 'line-through' : 'none' }}>
              {t.title}
            </span>
            <button disabled={busy} onClick={() => void write(() => db.todos.delete({ id: t.id }))}>
              ×
            </button>
          </li>
        ))}
      </ul>
      <p style={{ color: '#666', marginTop: 24 }}>
        {todos.length} item{todos.length === 1 ? '' : 's'} · {todos.filter((t) => !t.done).length}{' '}
        unfinished
      </p>
    </main>
  );
}
