import { copyFile, link, mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

interface App {
  isPackaged: boolean;
  exit(code: number): void;
  whenReady(): Promise<unknown>;
}

export function rendererURL(app: Pick<App, 'isPackaged'>, server: string | undefined) {
  return app.isPackaged ? undefined : server;
}

export function loadUpdater(): typeof import('@todesktop/updater/electron') {
  return createRequire(import.meta.url)('@todesktop/updater/electron');
}

interface UpdateSession {
  healthReady(): void;
}

interface Updater<T> {
  requestedHook(): string | null;
  startUpdates(app: T, options: { reporting: 'off' }): UpdateSession | null;
}

export async function launch<T extends App>(
  app: T,
  load: () => Updater<NoInfer<T>>,
  boot: () => Promise<void>,
) {
  const updater = app.isPackaged ? load() : undefined;
  if (updater?.requestedHook()) {
    app.exit(0);
    return;
  }
  await app.whenReady();
  let updates: UpdateSession | null = null;
  if (updater) {
    try {
      // The build policy installs on quit. Never force a restart.
      updates = updater.startUpdates(app, { reporting: 'off' });
    } catch (error) {
      // A missing identity returns null. An unreadable or malformed one throws.
      console.warn('Could not start ToDesktop updates', error);
    }
  }
  await boot();
  updates?.healthReady();
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export async function databasePath(
  app: { isPackaged: boolean; getPath(name: 'userData'): string },
  here: string,
  name: 'app.db' | 'notes.db',
): Promise<string> {
  const legacy = resolve(here, '..', name);
  if (!app.isPackaged) return legacy;

  // Only a closed database still beside dist-electron can be migrated here.
  // Back up data from older install directories before replacing the app.
  const profile = app.getPath('userData');
  const target = join(profile, name);
  if ((await exists(target)) || !(await exists(legacy))) return target;

  await mkdir(profile, { recursive: true });
  const staging = await mkdtemp(join(profile, '.migration-'));
  const copy = join(staging, name);
  try {
    await copyFile(legacy, copy);
    // Publish only a complete copy, without overwriting a concurrent launch.
    await link(copy, target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return target;
}
