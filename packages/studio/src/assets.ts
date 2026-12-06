/**
 * Where the files Studio ships next to its code (the built UI, the window
 * preload) are on disk.
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** This package's name, for finding it from a bundled copy of this code. */
const PACKAGE = '@nookdb/studio';

/**
 * The path of `rel` (for example `ui/index.html`) inside this package's
 * `dist` folder.
 *
 * This module is `dist/assets.js`, so that is normally next to it. When an
 * app's bundler has copied this code into its own main script (electron-vite
 * does that for a dev dependency), the files are not next to it; they are
 * then looked up in the installed package, found from the bundled script
 * the way Node finds any package.
 *
 * `here` is this module's URL; tests pass another. When the package cannot
 * be found either, returns the path next to `here`, so the caller's error
 * names a location.
 */
export function distAsset(rel: string, here: string = import.meta.url): string {
  const local = fileURLToPath(new URL(rel, here));
  if (existsSync(local)) return local;
  try {
    const pkg = createRequire(here).resolve(`${PACKAGE}/package.json`);
    const installed = join(dirname(pkg), 'dist', rel);
    if (existsSync(installed)) return installed;
  } catch {
    // Not installed where `here` can see it.
  }
  return local;
}
