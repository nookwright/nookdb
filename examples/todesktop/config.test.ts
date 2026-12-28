import { test } from 'node:test';
import assert from 'node:assert/strict';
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
