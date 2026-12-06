import React, { useState } from 'react';
import { useLive, useUndo } from '@nookdb/react';
import type { TauriDatabase } from '@nookdb/tauri';
import type { schema } from './schema.js';

type DB = TauriDatabase<typeof schema>;
type Todo = (typeof schema)['todos']['$type'];

export function App({ db }: { db: DB }) {
  // A live query: re-renders whenever a commit changes the result, from this
  // window, another window or the Rust side.
  const todos = useLive(() => db.todos.live({}, { sort: { createdAt: 'asc' } }), [db]);
  const { canUndo, canRedo } = useUndo(db);
  const [title, setTitle] = useState('');

  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (title.trim().length === 0) return;
    await db.todos.insert({ title: title.trim() });
    setTitle('');
  }

  async function toggle(t: Todo) {
    await db.todos.update({ id: t.id }, { done: !t.done });
  }

  async function remove(t: Todo) {
    await db.todos.delete({ id: t.id });
  }

  return (
    <main style={{ fontFamily: 'ui-sans-serif, system-ui', maxWidth: 640, margin: '2rem auto' }}>
      <h1>todo · nookdb · Tauri</h1>
      <form onSubmit={(e) => void add(e)} style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="What needs doing?"
          style={{ flex: 1, padding: 8 }}
        />
        <button type="submit">Add</button>
        <button type="button" disabled={!canUndo} onClick={() => void db.undo()}>
          Undo
        </button>
        <button type="button" disabled={!canRedo} onClick={() => void db.redo()}>
          Redo
        </button>
      </form>
      <ul style={{ listStyle: 'none', padding: 0 }}>
        {todos.map((t) => (
          <li key={t.id} style={{ display: 'flex', gap: 8, padding: '6px 0' }}>
            <input type="checkbox" checked={t.done} onChange={() => void toggle(t)} />
            <span style={{ flex: 1, textDecoration: t.done ? 'line-through' : 'none' }}>
              {t.title}
            </span>
            <button onClick={() => void remove(t)}>×</button>
          </li>
        ))}
      </ul>
      <p style={{ color: '#666', marginTop: 24 }}>
        {todos.length} item{todos.length === 1 ? '' : 's'} ·{' '}
        {todos.filter((t) => !t.done).length} unfinished
      </p>
    </main>
  );
}
