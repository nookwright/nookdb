import { app, BrowserWindow } from 'electron';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { allowCollections, openHost } from '@nookdb/electron/main';
import updater from '@todesktop/updater/electron';
import { databasePath, launch } from '../../todesktop/electron.js';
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

launch(app, updater, createWindow).catch((error) => {
  console.error(error);
  app.exit(1);
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
