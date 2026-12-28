// Keep the preview's native build cache, generated platform projects and node_modules.
import { cpSync, lstatSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const root = import.meta.dirname;
const stage = join(root, '.alpha');
for (const dir of [stage, join(stage, 'src-tauri')]) {
  if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`Expected a local staging directory: ${dir}`);
  }
}

// Replace managed directories so removed capabilities cannot survive a rebuild.
for (const dir of ['src', 'src-tauri/icons', 'src-tauri/capabilities', 'src-tauri/src']) {
  rmSync(join(stage, dir), { recursive: true, force: true });
}
for (const file of [
  'index.html',
  'vite.config.ts',
  'src',
  'ios-test.py',
  'src-tauri/build.rs',
  'src-tauri/icons',
  'src-tauri/capabilities',
  'src-tauri/tauri.conf.json',
  'src-tauri/tauri.android.conf.json',
  'src-tauri/src/main.rs',
  'src-tauri/src/simulator.rs',
]) {
  cpSync(join(root, file), join(stage, file), { recursive: true });
}
for (const file of ['package.json', 'src-tauri/Cargo.toml', 'src-tauri/src/lib.rs']) {
  cpSync(join(root, 'preview', file), join(stage, file));
}
