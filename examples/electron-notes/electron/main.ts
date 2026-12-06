import { app, BrowserWindow } from 'electron';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { allowCollections, openHost, type HostHandle } from '@nookdb/electron/main';
import { schema } from '../src/schema.js';

const HERE = dirname(fileURLToPath(import.meta.url));

async function openWindow(host: HostHandle, x: number): Promise<void> {
  const win = new BrowserWindow({
    width: 600,
    height: 700,
    x,
    y: 80,
    webPreferences: {
      preload: join(HERE, 'preload.mjs'),
      contextIsolation: true,
      sandbox: false,
    },
  });

  // Gives this window its line to the database, now and after every reload.
  host.attach(win);

  if (process.env['ELECTRON_RENDERER_URL'] !== undefined) {
    await win.loadURL(process.env['ELECTRON_RENDERER_URL']);
  } else {
    await win.loadFile(join(HERE, '../dist/index.html'));
  }
}

async function boot(): Promise<void> {
  // Renderers may use the notes collection and nothing else.
  const host = await openHost(resolve(HERE, '../notes.db'), {
    schema,
    authorizer: allowCollections(['notes']),
  });
  await openWindow(host, 50);
  await openWindow(host, 700);
}

app.whenReady().then(boot).catch(console.error);

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
