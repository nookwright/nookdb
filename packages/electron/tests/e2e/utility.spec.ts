import { test, expect } from '@playwright/test';
import { connectedWindow, launchApp } from './app-harness.js';

interface MainGlobals {
  __nookHost: { pid: number | undefined };
  __nookExits: { code: number; restarting: boolean; restarts: number }[];
}

// ─── The todo flow through a utility-process host ────────────────────────────

test('utility host: the todo flow runs in a separate process', async () => {
  const app = await launchApp({ host: 'utility' });
  try {
    // The windows open once the host is ready.
    const win = await connectedWindow(app);
    const pids = await app.evaluate(() => ({
      main: process.pid,
      utility: (globalThis as unknown as MainGlobals).__nookHost.pid,
    }));
    expect(typeof pids.utility).toBe('number');
    expect(pids.utility).not.toBe(pids.main);

    await win.evaluate(() => {
      const w = window as unknown as { __open: number[] };
      w.__open = [];
      window.__app.db.todos.liveCount({ done: false }).subscribe((n: number) => w.__open.push(n));
    });
    const r = await win.evaluate(async () => {
      const db = window.__app.db;
      await db.todos.insert({ id: 'a', title: 'write docs' });
      await db.todos.insertMany([
        { id: 'b', title: 'ship' },
        { id: 'c', title: 'celebrate' },
      ]);
      await db.transaction(async (tx) => {
        await tx.todos.update({ id: 'a' }, { $set: { done: true } });
        await tx.todos.delete({ id: 'c' });
      });
      return { rows: await db.todos.find({}, { sort: { id: 'asc' } }) };
    });
    expect(r.rows).toEqual([
      { id: 'a', title: 'write docs', done: true },
      { id: 'b', title: 'ship', done: false },
    ]);
    await expect
      .poll(() => win.evaluate(() => (window as unknown as { __open: number[] }).__open.at(-1)))
      .toBe(1);
    expect(await win.evaluate(() => window.__app.db.undo())).toBe(true);
    expect(await win.evaluate(() => window.__app.db.todos.count())).toBe(3);

    // Attachments travel over the routed port, straight to the utility process.
    const att = await win.evaluate(async () => {
      const db = window.__app.db;
      const meta = await db.todos.putAttachment('b', 'file', new Uint8Array([1, 2, 3]), {
        name: 'note.txt',
        mime: 'text/plain',
      });
      const got = await db.todos.getAttachment('b', 'file');
      return { meta, data: [...got.data], doc: await db.todos.findOne({ id: 'b' }) };
    });
    expect(att.meta).toMatchObject({ name: 'note.txt', mime: 'text/plain', size: 3 });
    expect(att.data).toEqual([1, 2, 3]);
    expect(att.doc.file).toEqual(att.meta);

    // close() shuts the process down cleanly and disconnects the page.
    const afterClose = await app.evaluate(async () => {
      const host = (globalThis as unknown as MainGlobals).__nookHost as unknown as {
        close(): Promise<void>;
        pid: number | undefined;
      };
      await host.close();
      return { pid: host.pid, exits: (globalThis as unknown as MainGlobals).__nookExits.length };
    });
    expect(afterClose).toEqual({ pid: undefined, exits: 0 });
    expect(
      await win.evaluate(async () => {
        try {
          await window.__app.db.todos.count();
          return 'resolved';
        } catch (err) {
          return err.name;
        }
      }),
    ).toBe('NookClosedError');
  } finally {
    await app.close();
  }
});

// ─── Killing the utility process ─────────────────────────────────────────────

test('utility host: when the process is killed, renderers get NookClosedError', async () => {
  const app = await launchApp({ host: 'utility' });
  try {
    const win = await connectedWindow(app);
    await win.evaluate(async () => {
      const w = window as unknown as { __errors: string[] };
      w.__errors = [];
      window.__app.db.todos.live().subscribe(
        () => {},
        (e: Error) => w.__errors.push(e.name),
      );
      await window.__app.db.todos.insert({ id: 'a', title: 'before the crash' });
    });

    await app.evaluate(() => {
      process.kill((globalThis as unknown as MainGlobals).__nookHost.pid!);
    });

    await expect
      .poll(() => win.evaluate(() => (window as unknown as { __errors: string[] }).__errors))
      .toEqual(['NookClosedError']);
    const call = await win.evaluate(async () => {
      try {
        await window.__app.db.todos.count();
        return 'resolved';
      } catch (err) {
        return err.name;
      }
    });
    expect(call).toBe('NookClosedError');
    await expect
      .poll(() => app.evaluate(() => (globalThis as unknown as MainGlobals).__nookExits.length))
      .toBe(1);
    const exit = await app.evaluate(() => (globalThis as unknown as MainGlobals).__nookExits[0]);
    expect(exit?.restarting).toBe(false);
  } finally {
    await app.close();
  }
});

test('utility host: with restart, a new process starts and the page reconnects', async () => {
  const app = await launchApp({ host: 'utility', restart: true });
  try {
    const win = await connectedWindow(app);
    await win.evaluate(() => window.__app.db.todos.insert({ id: 'a', title: 'kept on disk' }));
    const firstPid = await app.evaluate(
      () => (globalThis as unknown as MainGlobals).__nookHost.pid,
    );

    await app.evaluate(() => {
      process.kill((globalThis as unknown as MainGlobals).__nookHost.pid!);
    });
    await expect
      .poll(() => app.evaluate(() => (globalThis as unknown as MainGlobals).__nookHost.pid))
      .not.toBe(firstPid);
    await expect
      .poll(() => app.evaluate(() => (globalThis as unknown as MainGlobals).__nookHost.pid))
      .not.toBeUndefined();
    const exit = await app.evaluate(() => (globalThis as unknown as MainGlobals).__nookExits[0]);
    expect(exit).toMatchObject({ restarting: true, restarts: 1 });

    // The old handle is closed; connecting again picks up the fresh port.
    expect(
      await win.evaluate(async () => {
        try {
          await window.__app.db.todos.count();
          return 'resolved';
        } catch (err) {
          return err.name;
        }
      }),
    ).toBe('NookClosedError');
    expect((await win.evaluate(() => window.__app.connect())).ok).toBe(true);
    expect(await win.evaluate(() => window.__app.db.todos.find())).toEqual([
      { id: 'a', title: 'kept on disk', done: false },
    ]);
  } finally {
    await app.close();
  }
});

// ─── Quitting the app ────────────────────────────────────────────────────────

test('utility host: quitting the app is not reported as a crash or restarted', async () => {
  const app = await launchApp({ host: 'utility', restart: true });
  let output = '';
  app.process().stderr?.on('data', (d: Buffer) => (output += d.toString()));
  app.process().stdout?.on('data', (d: Buffer) => (output += d.toString()));
  const win = await connectedWindow(app);
  await win.evaluate(() => window.__app.db.todos.insert({ id: 'a', title: 'before quitting' }));
  const exited = new Promise<void>((resolve) => app.process().once('exit', () => resolve()));
  // Electron ends the utility process right after the app's `quit` event.
  await app.evaluate(({ app: electronApp }) => {
    electronApp.quit();
  });
  await exited;
  expect(output).not.toContain('exited unexpectedly');
});
