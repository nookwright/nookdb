import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { open } from 'nookdb';
import { schema } from '../electron-todo/src/schema.js';
import { databasePath, launch, rendererURL } from './electron.js';

function lifecycle(isPackaged: boolean) {
  const events: unknown[] = [];
  const app = {
    isPackaged,
    exit: (code: number) => events.push(code),
    whenReady: async () => {
      events.push('ready');
    },
  };
  const updater = {
    requestedHook: (): string | null => null,
    startUpdates: (_app: typeof app, options: unknown): { healthReady(): void } | null => {
      events.push(options);
      return null;
    },
  };
  const boot = async () => {
    events.push('boot');
  };
  return { app, updater, boot, events };
}

test('installer hooks exit before ready, updates or boot', async () => {
  const { app, updater, boot, events } = lifecycle(true);
  updater.requestedHook = () => 'install';
  const result = launch(app, () => updater, boot);
  assert.deepEqual(events, [0]);
  await result;
});

test('development skips updates', async () => {
  const { app, boot, events } = lifecycle(false);
  await launch(app, () => assert.fail('loaded updater'), boot);
  assert.deepEqual(events, ['ready', 'boot']);
});

test('packaged builds start updates after ready with reporting off and tolerate absent identity', async () => {
  const { app, updater, boot, events } = lifecycle(true);
  await launch(app, () => updater, boot);
  assert.deepEqual(events, ['ready', { reporting: 'off' }, 'boot']);
});

test('malformed identity warns without preventing boot', async (t) => {
  const { app, updater, boot, events } = lifecycle(true);
  const warning = t.mock.method(console, 'warn', () => {});
  updater.startUpdates = () => {
    throw new SyntaxError('invalid identity');
  };
  await launch(app, () => updater, boot);
  assert.equal(warning.mock.callCount(), 1);
  assert.deepEqual(events, ['ready', 'boot']);
});

test('development keeps the original location', async () => {
  const path = await databasePath(
    { isPackaged: false, getPath: assert.fail },
    join(tmpdir(), 'dist-electron'),
    'notes.db',
  );
  assert.equal(path, join(tmpdir(), 'notes.db'));
});

test('packaged app copies a closed NookDB once and preserves the original', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'nook-migrate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const legacy = join(root, 'app.db');
  const db = await open(legacy, { schema });
  await db.todos.insert({ title: 'existing' });
  await db.close();
  const original = await readFile(legacy);
  const app = { isPackaged: true, getPath: () => join(root, 'profile') };
  const locate = () => databasePath(app, join(root, 'dist-electron'), 'app.db');
  const path = await locate();
  assert.equal(path, join(root, 'profile', 'app.db'));
  assert.deepEqual(await readFile(path), original);
  const migrated = await open(path, { schema });
  try {
    assert.equal(await migrated.todos.count(), 1);
  } finally {
    await migrated.close();
  }
  await writeFile(path, 'newer');
  await locate();
  assert.equal(await readFile(path, 'utf8'), 'newer');
  assert.deepEqual(await readFile(legacy), original);
  assert.equal(
    await databasePath(app, join(root, 'dist-electron'), 'notes.db'),
    join(root, 'profile', 'notes.db'),
  );
});

test('failed legacy copy leaves no partial database in userData', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'nook-copy-error-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'notes.db'));
  const profile = join(root, 'profile');
  const app = { isPackaged: true, getPath: () => profile };
  await assert.rejects(databasePath(app, join(root, 'dist-electron'), 'notes.db'));
  assert.deepEqual(await readdir(profile), []);
});

test('only development trusts the renderer server', () => {
  const server = 'http://localhost:5173';
  assert.equal(rendererURL({ isPackaged: true }, server), undefined);
  assert.equal(rendererURL({ isPackaged: false }, server), server);
});

test('only successful boot marks a packaged update healthy', async () => {
  const { app, updater, boot, events } = lifecycle(true);
  updater.startUpdates = () => ({ healthReady: () => events.push('healthy') });
  await launch(app, () => updater, boot);
  assert.deepEqual(events, ['ready', 'boot', 'healthy']);
  events.length = 0;
  await assert.rejects(
    launch(
      app,
      () => updater,
      async () => {
        throw new Error('boot failed');
      },
    ),
    /boot failed/,
  );
  assert.deepEqual(events, ['ready']);
});
