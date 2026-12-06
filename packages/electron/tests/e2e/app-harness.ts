/**
 * Launch helpers for the specs that use fixtures/app-main.cjs.
 */
import { _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

declare global {
  interface Window {
    __app: {
      // The renderer handle; typed loosely, the specs know the schema.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      db: any;
      connect(): Promise<{ ok: boolean; name?: string; message?: string }>;
    };
    __nookLoadError?: string;
  }
}

const here = path.dirname(fileURLToPath(import.meta.url));
const mainEntry = path.resolve(here, 'fixtures', 'app-main.cjs');

export interface AppOptions {
  host?: 'main' | 'utility';
  windows?: number;
  restart?: boolean;
}

export async function launchApp(options: AppOptions = {}): Promise<ElectronApplication> {
  return electron.launch({
    args: [mainEntry],
    env: {
      ...process.env,
      NOOK_E2E_HOST: options.host ?? 'main',
      NOOK_E2E_WINDOWS: String(options.windows ?? 1),
      NOOK_E2E_RESTART: options.restart === true ? '1' : '0',
    },
  });
}

/** The page of window `index` (by its `?window=` query), once its script loaded. */
export async function appWindow(app: ElectronApplication, index: number): Promise<Page> {
  const suffix = `?window=${String(index)}`;
  let page: Page | undefined;
  const deadline = Date.now() + 15_000;
  while (page === undefined) {
    page = app.windows().find((w) => w.url().endsWith(suffix));
    if (page !== undefined) break;
    if (Date.now() > deadline) throw new Error(`window ${String(index)} did not open`);
    await app.waitForEvent('window', { timeout: 15_000 }).catch(() => undefined);
  }
  await page.waitForFunction(
    () => typeof window.__app !== 'undefined' || typeof window.__nookLoadError === 'string',
    undefined,
    { timeout: 10_000, polling: 100 },
  );
  const err = await page.evaluate(() => window.__nookLoadError ?? null);
  if (err !== null) throw new Error(`page script failed to load: ${err}`);
  return page;
}

/** Opens window `index` and connects its page. */
export async function connectedWindow(app: ElectronApplication, index = 0): Promise<Page> {
  const page = await appWindow(app, index);
  const r = await page.evaluate(() => window.__app.connect());
  if (!r.ok) throw new Error(`connect failed: ${String(r.name)} ${String(r.message)}`);
  return page;
}
