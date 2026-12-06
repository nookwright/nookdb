import { app, BrowserWindow } from 'electron';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { allowCollections, openHost } from '@nookdb/electron/main';
import { schema } from '../src/schema.js';

const HERE = dirname(fileURLToPath(import.meta.url));

async function createWindow() {
  // Renderers may use the todos collection and nothing else.
  const host = await openHost(resolve(HERE, '../app.db'), {
    schema,
    authorizer: allowCollections(['todos']),
  });

  const win = new BrowserWindow({
    width: 720,
    height: 600,
    webPreferences: {
      preload: join(HERE, 'preload.mjs'),
      contextIsolation: true,
      sandbox: false,
    },
  });

  // Gives this window its line to the database, now and after every reload.
  host.attach(win);

  if (process.env['ELECTRON_RENDERER_URL']) {
    await win.loadURL(process.env['ELECTRON_RENDERER_URL']);
  } else {
    await win.loadFile(join(HERE, '../dist/index.html'));
  }
}

app.whenReady().then(createWindow).catch(console.error);

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
