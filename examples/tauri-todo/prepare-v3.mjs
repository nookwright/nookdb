// Stage the same todo UI, capabilities and mobile tests without touching the v2 project.
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = import.meta.dirname;
const stage = join(root, '.alpha');
for (const file of [
  'index.html',
  'src',
  'ios-test.py',
  'src-tauri/build.rs',
  'src-tauri/icons',
  'src-tauri/capabilities',
  'src-tauri/tauri.conf.json',
  'src-tauri/tauri.android.conf.json',
  'src-tauri/src',
]) {
  cpSync(join(root, file), join(stage, file), { recursive: true });
}

function adapt(file, edits) {
  let source = readFileSync(join(root, file), 'utf8');
  for (const [before, after] of edits) {
    if (source.split(before).length !== 2)
      throw Error('Unexpected template in ' + file + ': ' + before);
    source = source.replace(before, after);
  }
  writeFileSync(join(stage, file), source);
}

// Resolve the workspace client's peer against the staged application.
adapt('vite.config.ts', [
  ['plugins: [react()],', "plugins: [react()], resolve: { dedupe: ['@tauri-apps/api'] },"],
]);
adapt('src-tauri/Cargo.toml', [
  ['tauri-build = { version = "2.6", features = [] }', 'tauri-build = "=3.0.0-alpha.5"'],
  [
    'tauri = { version = "2.11", features = [] }',
    'tauri = "=3.0.0-alpha.7"\ntauri-runtime-wry = "=3.0.0-alpha.7"',
  ],
  ['../../../crates/tauri-plugin-nookdb"', '../../../../crates/tauri-plugin-nookdb-v3"'],
]);
adapt('src-tauri/src/lib.rs', [
  [
    'tauri::Builder::default()',
    'tauri::Builder::default().runtime(tauri_runtime_wry::Wry::default())',
  ],
]);
writeFileSync(
  join(stage, 'package.json'),
  JSON.stringify(
    {
      name: 'nookdb-v3-test',
      private: true,
      type: 'module',
      scripts: { dev: 'vite', build: 'vite build', tauri: 'tauri' },
      dependencies: { '@tauri-apps/api': '3.0.0-alpha.4', '@tauri-apps/cli': '3.0.0-alpha.7' },
    },
    null,
    2,
  ),
);
