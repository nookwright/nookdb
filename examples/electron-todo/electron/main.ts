import { app, BrowserWindow } from 'electron';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { allowCollections, openHost } from '@nookdb/electron/main';

import { databasePath, launch, loadUpdater } from '../../todesktop/electron.js';
import { schema } from '../src/schema.js';

const HERE = dirname(fileURLToPath(import.meta.url));

async function createWindow() {
  // Renderers may use the todos collection and nothing else.
  const host = await openHost(await databasePath(app, HERE, 'app.db'), {
    schema,
    authorizer: allowCollections(['todos']),
  });

  const win = new BrowserWindow({
    width: 720,
    height: 600,
    webPreferences: {
      preload: join(HERE, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // attach() grants a fresh database port after each page load.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.on('will-redirect', (event) => event.preventDefault());
  host.attach(win);

  const server = import.meta.env.DEV && !app.isPackaged && process.env['ELECTRON_RENDERER_URL'];
  if (server) {
    const url = new URL(server);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username ||
      url.password
    ) {
      throw new Error('Expected a local renderer dev server');
    }
    await win.loadURL(url.href);
  } else {
    await win.loadFile(join(HERE, '../dist/index.html'));
  }
}

launch(app, loadUpdater, createWindow).catch((error) => {
  console.error(error);
  app.exit(1);
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
