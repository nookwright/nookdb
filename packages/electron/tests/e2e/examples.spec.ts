import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { appendFile, cp, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

type Example = 'todo' | 'notes';

async function withExample(
  example: Example,
  check: (pages: [Page, ...Page[]], app: ElectronApplication) => Promise<void>,
) {
  // Keep module resolution through the example's node_modules, but isolate
  // the database (adjacent to dist-electron) and the Chromium profile.
  const source = resolve(import.meta.dirname, '../../../../examples/electron-' + example);
  const dir = await mkdtemp(join(source, '.e2e-'));
  try {
    for (const name of ['dist', 'dist-electron', 'package.json']) {
      await cp(join(source, name), join(dir, name), { recursive: true });
    }
    // Read the flags inside the sandbox. Its process shim is local to the preload.
    await appendFile(
      join(dir, 'dist-electron/preload.cjs'),
      `
require('electron').contextBridge.exposeInMainWorld('testPrefs', {
        sandbox: process.sandboxed, contextIsolation: process.contextIsolated
      });`,
    );
    // A production build must ignore any inherited dev-server URL.
    const app = await electron.launch({
      args: ['--user-data-dir=' + join(dir, 'profile'), dir],
      env: { ...process.env, ELECTRON_RENDERER_URL: 'http://127.0.0.1:1/' },
    });
    try {
      await expect.poll(() => app.windows().length).toBe(example === 'notes' ? 2 : 1);
      const pages = app.windows();
      for (const page of pages) await expect(page).toHaveURL(/\/dist\/index\.html$/);
      await check(pages as [Page, ...Page[]], app);
    } finally {
      await app.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

for (const example of ['todo', 'notes'] as const) {
  test(example + ' keeps each renderer sandboxed and denies navigation and popups', async () => {
    await withExample(example, async (pages, app) => {
      for (const page of pages) {
        const csp = page.locator('meta[http-equiv="Content-Security-Policy"]');
        await expect
          .soft(csp)
          .toHaveAttribute('content', /(?:^|;)\s*script-src\s+'self'\s*(?:;|$)/);
        const win = await app.browserWindow(page);
        const security = await page.evaluate(() => Reflect.get(window, 'testPrefs'));
        expect.soft(security).toEqual({ sandbox: true, contextIsolation: true });
        // Exercise the actual guard without letting an unguarded window navigate.
        const blocked = await win.evaluate(({ webContents }) => {
          let prevented = false;
          const event = {
            url: 'about:blank',
            isMainFrame: true,
            preventDefault() {
              prevented = true;
            },
          };
          webContents.emit('will-navigate', event, event.url);
          if (!prevented) return false;
          prevented = false;
          webContents.emit('will-redirect', event, event.url);
          return prevented;
        });
        expect.soft(blocked).toBe(true);
        const prefs = await page.evaluate(() => [typeof require, typeof process]);
        expect(prefs).toEqual(['undefined', 'undefined']);
        const denied = await win.evaluate(({ webContents }) =>
          webContents.executeJavaScript("window.open('about:blank') === null", true),
        );
        expect.soft(denied).toBe(true);
      }
    });
  });

  test(example + ' shows a safe alert when the bridge fails to connect', async () => {
    await withExample(example, async ([page]) => {
      // Wait for the initial navigation to finish before testing a reload.
      await expect(page.getByRole('main')).toBeVisible();
      await page.addInitScript(() => {
        const post = window.postMessage.bind(window);
        window.postMessage = new Proxy(post, {
          apply(target, receiver, args) {
            if (args[0] === 'nook:port-request') throw new Error('<b id="private">details</b>');
            return Reflect.apply(target, receiver, args);
          },
        });
      });
      await page.reload();
      await expect(page.getByRole('alert')).toHaveText('Could not open the database.');
      await expect(page.locator('body')).not.toContainText('details');
      await expect(page.locator('#private')).toHaveCount(0);
    });
  });
}

test('todo persists changes across reload and deletes through the bridge', async () => {
  await withExample('todo', async ([page]) => {
    await page.getByRole('textbox').fill('Read a book');
    await page.getByRole('button', { name: 'Add' }).click();
    await page.getByRole('checkbox').click();
    await expect(page.getByText('1 item · 0 unfinished')).toBeVisible();
    await page.reload();
    await expect(page.getByText('Read a book')).toBeVisible();
    await expect(page.getByRole('checkbox')).toBeChecked();
    await page.getByRole('button', { name: '×' }).click();
    await expect(page.getByText('0 items · 0 unfinished')).toBeVisible();
  });
});

test('notes syncs edits and deletion across windows after reload', async () => {
  await withExample('notes', async ([first, second]) => {
    await first.getByRole('button', { name: '+ New' }).click();
    await first.locator('section input').fill('Shared title');
    await expect(second!.getByRole('listitem')).toContainText('Shared title');
    await second!.reload();
    await expect(second!.locator('section input')).toHaveValue('Shared title');
    await second!.getByRole('button', { name: 'Delete' }).click();
    await expect(first.getByText('No note selected.', { exact: false })).toBeVisible();
  });
});
