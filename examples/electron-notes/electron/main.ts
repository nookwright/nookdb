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

async function boot(): Promise<void> {
  // Renderers may use the notes collection and nothing else.
  const host = await openHost(resolve(HERE, '../notes.db'), {
    schema,
    authorizer: allowCollections(['notes']),
  });
  await openWindow(host, 50);
  await openWindow(host, 700);
}

app
  .whenReady()
  .then(boot)
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
