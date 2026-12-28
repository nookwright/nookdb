import React from 'react';
import { createRoot } from 'react-dom/client';
import { connectNook } from '@nookdb/tauri';
import { emit } from '@tauri-apps/api/event';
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
  // The plugin injects this property on both test and normal launches.
  if ('__TODESKTOP_SMOKE_TEST__' in globalThis) {
    void emit('nookdb-ready').catch(console.warn);
  }
}

boot().catch((err: unknown) => {
  console.error('Unable to start the todo app', err);
  document.body.textContent = 'Could not open the todo database.';
});
