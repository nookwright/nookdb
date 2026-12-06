// The electron-todo example with a stylesheet in the site's look.
// Data code is the same as examples/electron-todo/src/App.tsx; only the
// markup gained class names, a window label and EN/TR strings.
import React, { useState } from 'react';
import { useLive } from '@nookdb/react';
import type { RemoteDatabase } from '@nookdb/electron/renderer';
import type { schema } from './schema.js';
import './app.css';

type DB = RemoteDatabase<typeof schema>;
type Todo = (typeof schema)['todos']['$type'];

const q = new URLSearchParams(location.search);
const TR = q.get('lang') === 'tr';
const WIN = q.get('w') ?? '1';
const S = TR
  ? {
      title: 'Yapılacaklar',
      win: `Pencere ${WIN}`,
      ph: 'Ne yapılacak?',
      add: 'Ekle',
      tally: (n: number, left: number) => `${n} görev · ${left} bekliyor`,
      live: 'canlı',
      del: (t: string) => `Sil: ${t}`,
    }
  : {
      title: 'To-do',
      win: `Window ${WIN}`,
      ph: 'What needs doing?',
      add: 'Add',
      tally: (n: number, left: number) => `${n} item${n === 1 ? '' : 's'} · ${left} unfinished`,
      live: 'live',
      del: (t: string) => `Remove ${t}`,
    };

export function App({ db }: { db: DB }) {
  const todos = useLive(() => db.todos.live(), [db]);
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

  const left = todos.filter((t) => !t.done).length;

  return (
    <main className="app">
      <header className="top">
        <h1>{S.title}</h1>
        <span className="win">{S.win}</span>
      </header>
      <form className="add" onSubmit={add}>
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={S.ph} />
        <button type="submit">{S.add}</button>
      </form>
      <ul className="list">
        {todos.map((t) => (
          <li key={t.id} className={t.done ? 'done' : undefined}>
            <label>
              <input
                type="checkbox"
                checked={t.done}
                onChange={() => {
                  void toggle(t);
                }}
              />
              <i aria-hidden="true" />
              <span>{t.title}</span>
            </label>
            <button
              className="del"
              aria-label={S.del(t.title)}
              onClick={() => {
                void remove(t);
              }}
            >
              ×
            </button>
          </li>
        ))}
      </ul>
      <footer className="foot">
        <span className="tally">{S.tally(todos.length, left)}</span>
        <span className="live">
          <b />
          {S.live} · app.db
        </span>
      </footer>
    </main>
  );
}
