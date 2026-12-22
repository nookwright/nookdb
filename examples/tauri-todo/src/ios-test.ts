// The simulator workflow substitutes this entry for main.tsx.
import { connectNook, type TauriDatabase } from '@nookdb/tauri';
import { invoke } from '@tauri-apps/api/core';
import { NookTransactionError } from 'nookdb/schema';
import { schema } from './schema.js';

type DB = TauriDatabase<typeof schema>;
interface Todo {
  id: string;
  title: string;
  done: boolean;
}

const control = { id: 'control', title: 'Keep me', done: false };
const task = { id: 'task', title: 'Finish me', done: false };
const finished = { ...task, done: true };
const third = { id: 'third', title: 'Retry me', done: false };
const seeded = [control, finished];

function step(status: string) {
  return invoke<string>('simulator_step', { status });
}

function snapshot(rows: readonly Todo[]) {
  return JSON.stringify(rows.map(({ id, title, done }) => [id, title, done]).sort());
}

async function holdTransaction(db: DB, phase: 'resume' | 'kill') {
  let resumed = false;
  try {
    await db.transaction(async (tx) => {
      await tx.todos.insert(third);
      if ((await tx.todos.count()) !== 3) throw new Error('Pending insert missing');
      while (true) {
        const reply = await step('pending');
        if (reply === 'continue' && phase === 'resume') {
          resumed = true;
          return;
        }
        if (reply !== 'wait') throw new Error(`Unexpected pending response: ${reply}`);
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    });
  } catch (err) {
    if (
      resumed &&
      err instanceof NookTransactionError &&
      err.message.includes('unknown tx handle')
    ) {
      return;
    }
    throw err;
  }
  throw new Error('Background transaction unexpectedly committed');
}

async function run(db: DB, phase: string) {
  const live = db.todos.live({});
  let latest: string | undefined;
  const unsubscribe = live.subscribe((rows) => {
    latest = snapshot(rows);
  });

  async function check(expected: Todo[]) {
    const target = snapshot(expected);
    const actual = snapshot(await db.todos.find({}));
    if (actual !== target) throw new Error(`Expected ${target}, read ${actual}`);
    const deadline = Date.now() + 5000;
    while (latest !== target) {
      if (Date.now() >= deadline) throw new Error(`Expected live ${target}, saw ${latest}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  try {
    switch (phase) {
      case 'seed':
        await check([]);
        await db.todos.insert(control);
        await check([control]);
        await db.todos.insert(task);
        await check([control, task]);
        await db.todos.update({ id: task.id }, { done: true });
        await check(seeded);
        break;
      case 'resume':
      case 'kill':
        await check(seeded);
        await holdTransaction(db, phase);
        await check(seeded);
        // Exercise the original subscription after foregrounding, then restore the fixture.
        await db.todos.update({ id: task.id }, { done: false });
        await check([control, task]);
        await db.todos.update({ id: task.id }, { done: true });
        await check(seeded);
        break;
      case 'retry':
        await check(seeded);
        await db.transaction((tx) => tx.todos.insert(third));
        await check([...seeded, third]);
        break;
      case 'delete':
        await check([...seeded, third]);
        await db.todos.delete({ id: third.id });
        await check(seeded);
        await db.todos.delete({ id: task.id });
        await check([control]);
        break;
      case 'verify':
        await check([control]);
        break;
      default:
        throw new Error(`Unknown simulator phase: ${phase}`);
    }
  } finally {
    unsubscribe();
    live.dispose();
  }
}

async function checkRender() {
  // A placeholder from useLive is empty until the first IPC snapshot arrives.
  await import('./main.js');
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const rows = [...document.querySelectorAll('main li')];
    if (
      rows.length === seeded.length &&
      seeded.every((todo) =>
        rows.some(
          (row) =>
            row.querySelector('span')?.textContent === todo.title &&
            row.querySelector<HTMLInputElement>('input[type=checkbox]')?.checked === todo.done,
        ),
      )
    ) {
      await step('pass');
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('The React app did not render the seeded todos');
}

async function boot() {
  const phase = await step('start');
  if (phase === 'render') return checkRender();
  const db = await connectNook({ schema, undo: true });
  try {
    await run(db, phase);
  } finally {
    db.close();
  }
  await step('pass');
}

void boot().catch((err: unknown) => step(`fail ${String(err)}`));
