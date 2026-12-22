import React from 'react';
import { createRoot } from 'react-dom/client';
import { connectNook } from '@nookdb/tauri';
import { App } from './App.js';
import { schema } from './schema.js';

async function boot() {
  // Opens the database the Rust side configured (`<app data>/todos.db`).
  const db = await connectNook({ schema, undo: true });
  const rootEl = document.getElementById('root');
  if (rootEl === null) throw new Error('no #root element');
  createRoot(rootEl).render(
    <React.StrictMode>
      <App db={db} />
    </React.StrictMode>,
  );
}

boot().catch((err: unknown) => {
  console.error('Unable to start the todo app', err);
  document.body.textContent = 'Could not open the todo database.';
});
