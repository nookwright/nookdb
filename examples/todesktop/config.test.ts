import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { configFor } from './config.js';

test('each desktop target checks hourly, downloads automatically and installs on quit', () => {
  for (const name of ['electron-todo', 'electron-notes', 'tauri-todo'] as const) {
    const config = configFor(name, 'local-check');
    assert.deepEqual(config.updates, {
      check: { every: '1h' },
      download: 'automatic',
      install: 'on-quit',
      urgent: 'check-daily',
    });
    assert.match(config.windows.executable, /\.exe$/);
    assert.match(config.mac.apps.arm64, /\.app$/);
    assert.ok(config.linux.apps.x64.startsWith('out/'));
    assert.throws(() => configFor(name, undefined), /app ID/);
  }
});

test('Electron apps ship the AppImage that ToDesktop smoke tests on Linux', () => {
  for (const name of ['electron-todo', 'electron-notes'] as const) {
    assert.deepEqual(configFor(name, 'local-check').linux.formats, ['appimage', 'tar.gz']);
  }
  assert.deepEqual(configFor('tauri-todo', 'local-check').linux.formats, ['tar.gz']);
});

test('every icon the packages reference exists', () => {
  const { windows, linux } = configFor('electron-notes', 'local-check');
  for (const icon of [windows.icon, linux.icon, '../todesktop/icons/icon.icns']) {
    assert.ok(icon && existsSync(resolve(import.meta.dirname, '../electron-notes', icon)), icon);
  }
});
