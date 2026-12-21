import { test } from 'node:test';
import assert from 'node:assert/strict';
import updater from '@todesktop/updater/electron';
import { configFor } from './config.js';

for (const scenario of ['update-available', 'update-not-available'] as const) {
  test('ToDesktop simulation: ' + scenario, { timeout: 5000 }, async () => {
    const { download, install } = configFor('electron-todo', 'local-check').updates;
    const updates = updater.simulatedUpdates(scenario, { download, install, stepMs: 1 });
    const states: string[] = [];
    const finished = new Promise<void>((resolve) => {
      updates.onChange(({ status }) => {
        states.push(status);
        if (status === 'ready' || (status === 'idle' && states.includes('checking'))) resolve();
      });
    });
    updates.start();
    await finished;
    assert.equal(updates.policy().install, 'on-quit');
    assert.deepEqual(
      [...new Set(states)],
      scenario === 'update-available'
        ? ['checking', 'available', 'downloading', 'ready']
        : ['checking', 'idle'],
    );
  });
}
