import { _electron as electron } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { configFor } from './config.js';

for (const name of ['electron-todo', 'electron-notes'] as const) {
  test(name + ' keeps user data across packaged launches', async () => {
    const { windows, linux, mac, productName } = configFor(name, 'local-check');
    const exe =
      process.platform === 'darwin'
        ? join(mac.apps.arm64, 'Contents/MacOS', productName)
        : process.platform === 'win32'
          ? join(windows.apps.x64, windows.executable)
          : join(linux.apps.x64, linux.executable);
    const profile = await mkdtemp(join(tmpdir(), 'nookdb-desktop-'));
    const todo = name === 'electron-todo';
    try {
      for (const first of [true, false]) {
        const app = await electron.launch({
          executablePath: resolve(import.meta.dirname, '..', name, exe),
          args: ['--user-data-dir=' + profile],
          timeout: 20000,
        });
        try {
          const page = await app.firstWindow();
          assert.equal(await app.evaluate(({ app }) => app.isPackaged), true);
          assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile);
          if (first) {
            if (todo) await page.getByPlaceholder('What needs doing?').fill('Persist me');
            await page.getByRole('button', { name: todo ? 'Add' : '+ New' }).click();
          }
          await page
            .getByText(todo ? 'Persist me' : 'Untitled', { exact: true })
            .first()
            .waitFor({ timeout: 10000 });
          // Written before the previous exit, so it proves the data came back.
          if (!todo) {
            await page
              .getByText(first ? 'opened 1 time' : 'opened 2 times')
              .waitFor({ timeout: 10000 });
          }
        } finally {
          await app.close();
        }
      }
    } finally {
      await rm(profile, { recursive: true, force: true, maxRetries: 5 });
    }
  });
}
