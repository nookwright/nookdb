'use strict';
/**
 * Electron main process of the transaction and utility-process E2E tests.
 *
 * Environment:
 *   NOOK_E2E_HOST    = 'main' (openHost, default) | 'utility' (openUtilityHost)
 *   NOOK_E2E_WINDOWS = number of windows to open (default 1)
 *   NOOK_E2E_RESTART = '1' to restart the utility process after a crash
 *
 * Every window is connected with host.attach(win). The test reaches the
 * host as globalThis.__nookHost, the windows as globalThis.__nookWindows,
 * and the utility process exits as globalThis.__nookExits.
 */
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { mkdtempSync, rmSync } = require('node:fs');
const { pathToFileURL } = require('node:url');

async function main() {
  await app.whenReady();
  const dir = mkdtempSync(path.join(tmpdir(), 'nook-e2e-app-'));
  const dbPath = path.join(dir, 'app.db');
  const kind = process.env.NOOK_E2E_HOST || 'main';
  const windowCount = Number(process.env.NOOK_E2E_WINDOWS || '1');

  const pkg = path.resolve(__dirname, '..', '..', '..');
  const url = (p) => pathToFileURL(p).href;
  let host;
  if (kind === 'utility') {
    const { openUtilityHost } = await import(url(path.join(pkg, 'dist', 'utility', 'index.js')));
    host = await openUtilityHost(dbPath, {
      module: path.join(__dirname, 'db-host.mjs'),
      undo: true,
      restart: process.env.NOOK_E2E_RESTART === '1',
    });
    globalThis.__nookExits = [];
    host.onExit((e) => globalThis.__nookExits.push(e));
  } else {
    const [{ openHost, allowCollections }, { schema }] = await Promise.all([
      import(url(path.join(pkg, 'dist', 'main', 'index.js'))),
      import(url(path.join(__dirname, 'todo-schema.mjs'))),
    ]);
    host = await openHost(dbPath, {
      schema,
      authorizer: allowCollections(['todos']),
      undo: true,
    });
  }
  globalThis.__nookHost = host;

  const windows = [];
  for (let i = 0; i < windowCount; i++) {
    const win = new BrowserWindow({
      width: 640,
      height: 480,
      show: false,
      webPreferences: {
        preload: path.resolve(__dirname, 'preload.mjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    });
    host.attach(win);
    await win.loadURL(`${url(path.join(__dirname, 'app.html'))}?window=${String(i)}`);
    windows.push(win);
  }
  globalThis.__nookWindows = windows;

  app.on('window-all-closed', () => {
    // Tests close windows one at a time; the app quits from app.close().
  });
  app.on('will-quit', () => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
}

main().catch((err) => {
  console.error('e2e app harness failed:', err);
  app.exit(1);
});
