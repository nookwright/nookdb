// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { distAsset } from '../assets.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function touch(path: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, '');
}

/** An app folder with `@nookdb/studio` installed, its `dist` holding the UI. */
function appWithStudio(): string {
  // Real path: on macOS the temp dir is under /var, a link to /private/var,
  // and module resolution returns the resolved path.
  const app = realpathSync(mkdtempSync(join(tmpdir(), 'nook-studio-assets-')));
  dirs.push(app);
  const pkg = join(app, 'node_modules', '@nookdb', 'studio');
  touch(join(pkg, 'dist', 'ui', 'index.html'));
  touch(join(pkg, 'dist', 'electron', 'preload.cjs'));
  writeFileSync(
    join(pkg, 'package.json'),
    JSON.stringify({ name: '@nookdb/studio', exports: { './package.json': './package.json' } }),
  );
  return app;
}

describe('distAsset', () => {
  it('finds the files next to the module in the package itself', () => {
    const app = appWithStudio();
    const here = pathToFileURL(join(app, 'node_modules', '@nookdb', 'studio', 'dist', 'assets.js'));
    expect(distAsset('ui/index.html', here.href)).toBe(
      join(app, 'node_modules', '@nookdb', 'studio', 'dist', 'ui', 'index.html'),
    );
  });

  it('finds the installed package from code an app bundled into its main script', () => {
    const app = appWithStudio();
    // electron-vite puts a bundled dev dependency in a chunk of out/main.
    const here = pathToFileURL(join(app, 'out', 'main', 'chunks', 'electron-abc123.js'));
    const pkgDist = join(app, 'node_modules', '@nookdb', 'studio', 'dist');
    expect(distAsset('ui/index.html', here.href)).toBe(join(pkgDist, 'ui', 'index.html'));
    expect(distAsset('electron/preload.cjs', here.href)).toBe(
      join(pkgDist, 'electron', 'preload.cjs'),
    );
  });
});
