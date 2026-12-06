import {
  _electron as electron,
  test,
  expect,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

declare global {
  interface Window {
    __nook: {
      connect(): Promise<{ ok: boolean; name?: string; message?: string }>;
      insertAdmin(id: string): Promise<{ ok: boolean; name?: string; message?: string }>;
      findAdmins(): Promise<Array<{ id: string; role: string }>>;
      updateAndUpsert(): Promise<{
        ok: boolean;
        name?: string;
        message?: string;
        updated?: number;
        first?: string;
        second?: string;
        rows?: Array<{ id: string; role: string }>;
      }>;
      findResult(): Promise<{ ok: boolean; name?: string; value?: unknown[] }>;
      liveStart(): void;
      liveSnaps(): number[];
      countStart(): void;
      countSnaps(): number[];
      liveErrors(): string[];
      liveDispose(): void;
      attachmentRoundTrip(
        id: string,
        size: number,
      ): Promise<{
        ok: boolean;
        name?: string;
        message?: string;
        putMs?: number;
        getMs?: number;
        size?: number;
        same?: boolean;
        docMeta?: boolean;
      }>;
      attachmentPut(
        id: string,
        size: number,
      ): Promise<{ ok: boolean; name?: string; message?: string }>;
      disconnect(): void;
    };
    __nookLoadError?: string;
  }
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const mainEntry = path.resolve(__dirname, 'fixtures', 'main.cjs');

type Mode = 'happy' | 'mismatch' | 'deny' | 'attach' | 'no-authorizer';

async function launch(mode: Mode): Promise<ElectronApplication> {
  return electron.launch({
    args: [mainEntry],
    env: { ...process.env, NOOK_E2E_MODE: mode },
  });
}

/**
 * Waits until the page script (fixtures/renderer.mjs) has loaded and set
 * `window.__nook`, or fails with the module load error.
 */
async function waitForNook(win: Page): Promise<void> {
  await win.waitForFunction(
    () => typeof window.__nook !== 'undefined' || typeof window.__nookLoadError === 'string',
    undefined,
    { timeout: 10_000, polling: 100 },
  );
  const err = await win.evaluate(() => window.__nookLoadError ?? null);
  if (err !== null) {
    throw new Error(`Page script failed to load: ${err}`);
  }
}

// ─── Scenario 1: Handshake success + CRUD + persistence ──────────────────────

test('handshake success + CRUD + persistence', async () => {
  const app = await launch('happy');
  try {
    const win = await app.firstWindow();
    await waitForNook(win);

    const connectResult = await win.evaluate(() => window.__nook.connect());
    expect(connectResult.ok).toBe(true);

    await win.evaluate(() => window.__nook.insertAdmin('u1'));

    const admins = await win.evaluate(() => window.__nook.findAdmins());
    expect(admins.length).toBe(1);
    expect(admins[0]!.role).toBe('admin');
  } finally {
    await app.close();
  }
});

// ─── Scenario 1b: update and upsert from the renderer ────────────────────────

test('renderer update and upsert run in the main process', async () => {
  const app = await launch('happy');
  try {
    const win = await app.firstWindow();
    await waitForNook(win);

    expect((await win.evaluate(() => window.__nook.connect())).ok).toBe(true);
    const r = await win.evaluate(() => window.__nook.updateAndUpsert());
    expect(r).toEqual({
      ok: true,
      updated: 1,
      first: 'inserted',
      second: 'replaced',
      rows: [
        { id: 'p1', role: 'admin' },
        { id: 'p2', role: 'user' },
      ],
    });
  } finally {
    await app.close();
  }
});

// ─── Scenario 2: Constraint-only descriptor mismatch → NookSchemaError ───────

test('constraint-only descriptor mismatch throws NookSchemaError', async () => {
  const app = await launch('mismatch');
  try {
    const win = await app.firstWindow();
    await waitForNook(win);

    const connectResult = await win.evaluate(() => window.__nook.connect());
    expect(connectResult.ok).toBe(false);
    expect(connectResult.name).toBe('NookSchemaError');
  } finally {
    await app.close();
  }
});

// ─── Scenario 3: Cross-process live snapshots ─────────────────────────────────

test('cross-process live snapshots and live counts arrive', async () => {
  const app = await launch('happy');
  try {
    const win = await app.firstWindow();
    await waitForNook(win);

    await win.evaluate(() => window.__nook.connect());
    await win.evaluate(() => window.__nook.liveStart());
    await win.evaluate(() => window.__nook.countStart());
    await expect.poll(() => win.evaluate(() => window.__nook.countSnaps())).toEqual([0]);

    await win.evaluate(() => window.__nook.insertAdmin('a1'));
    await win.evaluate(() => window.__nook.insertAdmin('a2'));

    await expect
      .poll(async () => (await win.evaluate(() => window.__nook.liveSnaps())).at(-1))
      .toBe(2);
    // The count crosses the bridge as a number, and only when it changes.
    await expect
      .poll(async () => (await win.evaluate(() => window.__nook.countSnaps())).at(-1))
      .toBe(2);
    const counts = await win.evaluate(() => window.__nook.countSnaps());
    expect(counts.every((n, i) => i === 0 || n !== counts[i - 1])).toBe(true);

    await win.evaluate(() => window.__nook.liveDispose());
  } finally {
    await app.close();
  }
});

// ─── Scenario 4: Authorizer-deny → NookForbiddenError ────────────────────────

test('authorizer-deny throws NookForbiddenError in renderer', async () => {
  const app = await launch('deny');
  try {
    const win = await app.firstWindow();
    await waitForNook(win);

    const connectResult = await win.evaluate(() => window.__nook.connect());
    expect(connectResult.ok).toBe(true);

    // insertAdmin returns { ok, name, message }, since evaluate() cannot carry
    // a custom error class across.
    const result = await win.evaluate(() => window.__nook.insertAdmin('x1'));

    expect(result.ok).toBe(false);
    expect(result.name).toBe('NookForbiddenError');
  } finally {
    await app.close();
  }
});

// ─── Scenario 5: Disconnect drains host without error ─────────────────────────

test('disconnect drains host without error', async () => {
  const app = await launch('happy');
  let closed = false;
  try {
    const win = await app.firstWindow();
    await waitForNook(win);

    await win.evaluate(() => window.__nook.connect());
    await win.evaluate(() => window.__nook.disconnect());

    await app.close();
    closed = true;
  } finally {
    if (!closed) {
      try {
        await app.close();
      } catch {
        /* already closed */
      }
    }
  }
});

// ─── Scenario: host.attach(win) connects the window and survives a reload ────

test('host.attach connects the window and reconnects it after a reload', async () => {
  const app = await launch('attach');
  try {
    const win = await app.firstWindow();
    await waitForNook(win);

    expect((await win.evaluate(() => window.__nook.connect())).ok).toBe(true);
    await win.evaluate(() => window.__nook.insertAdmin('r1'));

    // A reload runs a new page with a new preload. attach() must hand it a
    // fresh port; the old one is dropped.
    await win.reload();
    await waitForNook(win);

    expect((await win.evaluate(() => window.__nook.connect())).ok).toBe(true);
    await win.evaluate(() => window.__nook.insertAdmin('r2'));
    const admins = await win.evaluate(() => window.__nook.findAdmins());
    expect(admins.map((a) => a.id).sort()).toEqual(['r1', 'r2']);
  } finally {
    await app.close();
  }
});

// ─── Scenario: no authorizer → every operation refused, one warning ──────────

test('openHost without an authorizer refuses renderer operations', async () => {
  const app = await launch('no-authorizer');
  try {
    const win = await app.firstWindow();
    await waitForNook(win);

    expect((await win.evaluate(() => window.__nook.connect())).ok).toBe(true);
    const insert = await win.evaluate(() => window.__nook.insertAdmin('x1'));
    expect(insert).toMatchObject({ ok: false, name: 'NookForbiddenError' });
    const find = await win.evaluate(() => window.__nook.findResult());
    expect(find).toMatchObject({ ok: false, name: 'NookForbiddenError' });

    const warnings = await app.evaluate(
      () => (globalThis as unknown as { __nookWarnings: string[] }).__nookWarnings,
    );
    expect(warnings.filter((w) => w.includes('authorizer'))).toHaveLength(1);
  } finally {
    await app.close();
  }
});

// ─── Scenario: host.close() reaches the renderer ─────────────────────────────

test('when the host closes, the renderer sees NookClosedError', async () => {
  const app = await launch('attach');
  try {
    const win = await app.firstWindow();
    await waitForNook(win);

    expect((await win.evaluate(() => window.__nook.connect())).ok).toBe(true);
    await win.evaluate(() => window.__nook.liveStart());
    await expect.poll(() => win.evaluate(() => window.__nook.liveSnaps().length)).toBe(1);

    await app.evaluate(async () => {
      await (
        globalThis as unknown as { __nookHost: { close(): Promise<void> } }
      ).__nookHost.close();
    });

    await expect
      .poll(() => win.evaluate(() => window.__nook.liveErrors()))
      .toEqual(['NookClosedError']);
    const find = await win.evaluate(() => window.__nook.findResult());
    expect(find).toMatchObject({ ok: false, name: 'NookClosedError' });
  } finally {
    await app.close();
  }
});

// ─── Attachments: transferred ArrayBuffers both ways, authorizer refusal ─────

test('a renderer puts and gets attachments over the bridge', async () => {
  const app = await launch('happy');
  try {
    const win = await app.firstWindow();
    await waitForNook(win);
    expect((await win.evaluate(() => window.__nook.connect())).ok).toBe(true);

    const small = await win.evaluate(() =>
      window.__nook.attachmentRoundTrip('f1', 5 * 1024 * 1024 + 3),
    );
    expect(small).toMatchObject({ ok: true, size: 5 * 1024 * 1024 + 3, same: true, docMeta: true });

    const MiB50 = 50 * 1024 * 1024;
    const big = await win.evaluate((n) => window.__nook.attachmentRoundTrip('f2', n), MiB50);
    expect(big).toMatchObject({ ok: true, size: MiB50, same: true });
    const mbps = (ms: number): string => ((50 / ms) * 1000).toFixed(1);
    console.log(
      `bridge 50 MiB: put ${big.putMs!.toFixed(0)} ms (${mbps(big.putMs!)} MiB/s), ` +
        `get ${big.getMs!.toFixed(0)} ms (${mbps(big.getMs!)} MiB/s)`,
    );
  } finally {
    await app.close();
  }
});

test('the authorizer refuses an attachment upload by its declared size', async () => {
  const app = await launch('deny');
  try {
    const win = await app.firstWindow();
    await waitForNook(win);
    expect((await win.evaluate(() => window.__nook.connect())).ok).toBe(true);
    const refused = await win.evaluate(() => window.__nook.attachmentPut('f', 2 * 1024 * 1024));
    expect(refused).toMatchObject({ ok: false, name: 'NookForbiddenError' });
    const allowed = await win.evaluate(() => window.__nook.attachmentPut('g', 1024));
    expect(allowed).toEqual({ ok: true });
  } finally {
    await app.close();
  }
});
