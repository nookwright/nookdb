import { execSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { packager } from '@electron/packager';
import { sidecarPath } from '@todesktop/updater';
import { apps, configFor } from './config.js';

const name = apps.find((app) => app === process.argv[2]);
if (!name) throw new Error('Expected ' + apps.join(', '));
const root = resolve(import.meta.dirname, '..', name);
const config = configFor(name, 'local-' + name);
const mac = process.platform === 'darwin';
const win = process.platform === 'win32';
if (
  mac ? process.arch !== 'arm64' : (!win && process.platform !== 'linux') || process.arch !== 'x64'
) {
  throw new Error('Build on Windows x64, Linux x64 (glibc) or macOS arm64');
}
const output = join(root, 'out', mac ? 'mac-arm64' : win ? 'windows-x64' : 'linux-x64');
const helper = sidecarPath();
if (!helper) throw new Error('Install the optional ToDesktop runtime for this platform');
const copy = (from: string, to: string) =>
  cpSync(from, to, { recursive: true, verbatimSymlinks: true });
const run = (command: string) => execSync(command, { cwd: root, stdio: 'inherit' });

if (name === 'tauri-todo') {
  const triple = execSync('rustc -vV', { encoding: 'utf8' }).match(/^host: ([\w-]+)/m)?.[1];
  if (!triple) throw new Error('Missing Rust host triple');
  const src = join(root, 'src-tauri');
  copy(helper, join(src, 'binaries', 'todesktop-updater-' + triple + (win ? '.exe' : '')));
  const build =
    'pnpm tauri build --features todesktop --config src-tauri/tauri.todesktop.conf.json';
  run(build + (mac ? ' --bundles app' : ' --no-bundle'));
  const release = join(resolve(src, process.env.CARGO_TARGET_DIR ?? 'target'), 'release');
  rmSync(output, { recursive: true, force: true });
  if (mac) {
    const bundle = basename(config.mac.apps.arm64);
    copy(join(release, 'bundle/macos', bundle), join(output, bundle));
  } else {
    const exe = win ? config.windows.executable : config.linux.executable;
    copy(join(release, exe), join(output, exe));
    copy(join(release, basename(helper)), join(output, basename(helper)));
  }
} else {
  run('pnpm build');
  // Stage only runtime files. Never package a development database, a
  // workspace symlink, or a native binary built for a different target.
  mkdirSync(join(root, 'out'), { recursive: true });
  const temp = mkdtempSync(join(root, 'out/stage-'));
  try {
    const app = join(temp, 'app');
    const modules = join(app, 'node_modules');
    for (const dir of ['dist', 'dist-electron']) copy(join(root, dir), join(app, dir));
    writeFileSync(
      join(app, 'package.json'),
      JSON.stringify({
        name: config.productName,
        version: config.version,
        // The packager needs a company name for the Windows executable.
        author: config.maintainer,
        type: 'module',
        main: 'dist-electron/main.js',
      }),
    );
    for (const [pkg, dir] of [
      ['nookdb', 'nookdb'],
      ['@nookdb/electron', 'electron'],
    ] as const) {
      const src = resolve(root, '../../packages', dir);
      for (const file of ['package.json', 'dist', 'LICENSE'])
        copy(join(src, file), join(modules, pkg, file));
    }
    const binding = resolve(root, '../../crates/nookdb-napi');
    const platform = win ? 'win32-x64-msvc' : mac ? 'darwin-arm64' : 'linux-x64-gnu';
    for (const file of [
      'package.json',
      'index.js',
      'LICENSE',
      'nookdb-binding.' + platform + '.node',
    ]) {
      copy(join(binding, file), join(modules, '@nookdb/binding', file));
    }
    const require = createRequire(import.meta.url);
    const updater = dirname(require.resolve('@todesktop/updater/package.json'));
    const native = dirname(helper);
    copy(updater, join(modules, '@todesktop/updater'));
    copy(native, join(modules, '@todesktop', basename(native)));
    const [dir] = await packager({
      dir: app,
      out: join(temp, 'built'),
      name: config.productName,
      // The packager picks .ico or .icns for the host platform.
      icon: join(import.meta.dirname, 'icons/icon'),
      appBundleId: 'dev.nookdb.example.' + name,
      appVersion: config.version,
      electronVersion: require('electron/package.json').version,
      asar: false,
      prune: false,
    });
    if (!dir) throw new Error('No Electron app produced');
    rmSync(output, { recursive: true, force: true });
    copy(dir, output);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
console.log(output);
