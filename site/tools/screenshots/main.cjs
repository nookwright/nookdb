'use strict';
// Two windows of the styled to-do renderer (renderer/) on ONE real nookdb host.
const { app, BrowserWindow, MessageChannelMain } = require('electron');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { mkdtempSync } = require('node:fs');
const { pathToFileURL } = require('node:url');

const REPO = process.env.NOOK_REPO;
const EX = path.join(REPO, 'examples', 'electron-todo');
const PRELOAD = process.env.NOOK_PRELOAD || path.join(EX, 'dist-electron', 'preload.mjs');

async function main() {
  await app.whenReady();
  const { openHost } = await import(pathToFileURL(path.join(REPO, 'packages', 'electron', 'dist', 'main', 'index.js')).href);
  const { s } = await import(pathToFileURL(path.join(REPO, 'packages', 'nookdb', 'dist', 'index.js')).href);
  const schema = {
    todos: s.collection({
      id: s.id(),
      title: s.string(),
      done: s.boolean().default(false),
      createdAt: s.date().default(() => new Date()),
    }).index('done'),
  };
  const dir = mkdtempSync(path.join(tmpdir(), 'nook-shot-'));
  const host = await openHost(path.join(dir, 'app.db'), { schema });

  async function open(x) {
    const win = new BrowserWindow({
      width: 1136, height: Number(process.env.NOOK_H || 700), x: 20, y: 20, useContentSize: true,
      webPreferences: { preload: PRELOAD, contextIsolation: true, sandbox: false },
    });
    const { port1, port2 } = new MessageChannelMain();
    host.connectPort(port1, { frameUrl: null, origin: null, webContentsId: win.webContents.id });
    win.webContents.once('did-finish-load', () => {
      win.webContents.postMessage('nook:port', null, [port2]);
    });
    win.webContents.on('did-finish-load', () => win.webContents.setZoomFactor(2));
    await win.loadFile(process.env.NOOK_INDEX, { query: { lang: process.env.NOOK_LANG || 'en', w: String(x) } });
  }
  await open(1);
  await open(2);
}
main().catch((e) => { console.error('MAIN FAILED', e); app.exit(1); });
app.on('window-all-closed', () => app.quit());
