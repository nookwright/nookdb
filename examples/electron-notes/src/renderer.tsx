import React from 'react';
import { createRoot } from 'react-dom/client';
import { connectNook } from '@nookdb/electron/renderer';
import { App } from './App.js';
import { schema } from './schema.js';
import './styles.css';

async function boot(): Promise<void> {
  const db = await connectNook({ schema });
  const rootEl = document.getElementById('root');
  if (rootEl === null) throw new Error('no #root element');
  const root = createRoot(rootEl);
  root.render(<App db={db} />);
}

boot().catch(() => {
  const root = document.getElementById('root') ?? document.body;
  root.setAttribute('role', 'alert');
  root.textContent = 'Could not open the database.';
});
