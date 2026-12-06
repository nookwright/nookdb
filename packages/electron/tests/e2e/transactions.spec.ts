import { test, expect } from '@playwright/test';
import { appWindow, connectedWindow, launchApp } from './app-harness.js';

// ─── A renderer transaction commits, reads its own writes, rolls back ────────

test('renderer transaction: commit, read-your-writes, rollback on throw, one undo step', async () => {
  const app = await launchApp();
  try {
    const win = await connectedWindow(app);
    const r = await win.evaluate(async () => {
      const db = window.__app.db;
      const seen = await db.transaction(async (tx) => {
        await tx.todos.insert({ id: 'a', title: 'write docs' });
        await tx.todos.insert({ id: 'b', title: 'ship' });
        await tx.todos.update({ id: 'a' }, { $set: { done: true } });
        return {
          inside: await tx.todos.count(),
          outside: await db.todos.count(),
          a: await tx.todos.findOne({ id: 'a' }),
        };
      });
      let thrown = null;
      try {
        await db.transaction(async (tx) => {
          await tx.todos.insert({ id: 'c', title: 'never' });
          throw new Error('changed my mind');
        });
      } catch (err) {
        thrown = err.message;
      }
      const afterRollback = await db.todos.count();
      const undone = await db.undo();
      return { seen, thrown, afterRollback, undone, afterUndo: await db.todos.count() };
    });
    expect(r).toEqual({
      seen: { inside: 2, outside: 0, a: { id: 'a', title: 'write docs', done: true } },
      thrown: 'changed my mind',
      afterRollback: 2,
      undone: true,
      afterUndo: 0,
    });
  } finally {
    await app.close();
  }
});

// ─── Closing or reloading a window rolls back what it left open ──────────────

test('a transaction left open by a closed or reloaded window is rolled back', async () => {
  const app = await launchApp({ windows: 2 });
  try {
    const [first, second] = [await connectedWindow(app, 0), await connectedWindow(app, 1)];

    // Window 0 writes inside a transaction and never finishes it.
    await first.evaluate(async () => {
      const db = window.__app.db;
      await new Promise((wrote) => {
        void db.transaction(async (tx) => {
          await tx.todos.insert({ id: 'left-open', title: 'by a window that closes' });
          wrote(undefined);
          await new Promise(() => {});
        });
      });
    });
    await app.evaluate(() => {
      (globalThis as unknown as { __nookWindows: { close(): void }[] }).__nookWindows[0]!.close();
    });
    await expect.poll(() => first.isClosed()).toBe(true);

    // Nothing was committed, and the id is free for another window's transaction.
    const afterClose = await second.evaluate(async () => {
      const db = window.__app.db;
      const before = await db.todos.count();
      await db.transaction(async (tx) => {
        await tx.todos.insert({ id: 'left-open', title: 'taken over' });
      });
      return { before, after: await db.todos.find() };
    });
    expect(afterClose).toEqual({
      before: 0,
      after: [{ id: 'left-open', title: 'taken over', done: false }],
    });

    // Same for a reload in the middle of a transaction.
    await second.evaluate(async () => {
      const db = window.__app.db;
      await new Promise((wrote) => {
        void db.transaction(async (tx) => {
          await tx.todos.insert({ id: 'reloaded', title: 'by a page that reloads' });
          wrote(undefined);
          await new Promise(() => {});
        });
      });
    });
    await second.reload();
    const reloaded = await appWindow(app, 1);
    expect((await reloaded.evaluate(() => window.__app.connect())).ok).toBe(true);
    expect(await reloaded.evaluate(() => window.__app.db.todos.findOne({ id: 'reloaded' }))).toBe(
      null,
    );
  } finally {
    await app.close();
  }
});

// ─── Two windows, two transactions at the same time ──────────────────────────

test('two windows run transactions at the same time and see each other only after commit', async () => {
  const app = await launchApp({ windows: 2 });
  try {
    const [first, second] = [await connectedWindow(app, 0), await connectedWindow(app, 1)];
    await second.evaluate(() => {
      const w = window as unknown as { __counts: number[] };
      w.__counts = [];
      window.__app.db.todos.liveCount().subscribe((n: number) => w.__counts.push(n));
    });
    await expect
      .poll(() =>
        second.evaluate(() => (window as unknown as { __counts: number[] }).__counts.at(-1)),
      )
      .toBe(0);

    // Window 0 opens a transaction and holds it.
    await first.evaluate(async () => {
      const w = window as unknown as { __commit: () => void; __result: Promise<unknown> };
      const db = window.__app.db;
      let release: () => void = () => {};
      const held = new Promise<void>((r) => {
        release = r;
      });
      w.__commit = release;
      await new Promise((wrote) => {
        w.__result = db.transaction(async (tx) => {
          await tx.todos.insert({ id: 'w0', title: 'from window 0' });
          wrote(undefined);
          await held;
          return (await tx.todos.find({}, { sort: { id: 'asc' } })).map(
            (t: { id: string }) => t.id,
          );
        });
      });
    });

    // Window 1 commits its own transaction meanwhile: no lock is held.
    const secondSaw = await second.evaluate(async () => {
      const db = window.__app.db;
      return db.transaction(async (tx) => {
        await tx.todos.insert({ id: 'w1', title: 'from window 1' });
        return tx.todos.findOne({ id: 'w0' });
      });
    });
    expect(secondSaw).toBe(null);
    await expect
      .poll(() =>
        second.evaluate(() => (window as unknown as { __counts: number[] }).__counts.at(-1)),
      )
      .toBe(1);

    const firstSaw = await first.evaluate(() => {
      const w = window as unknown as { __commit: () => void; __result: Promise<unknown> };
      w.__commit();
      return w.__result;
    });
    expect(firstSaw).toEqual(['w0', 'w1']);
    await expect
      .poll(() =>
        second.evaluate(() => (window as unknown as { __counts: number[] }).__counts.at(-1)),
      )
      .toBe(2);
  } finally {
    await app.close();
  }
});
