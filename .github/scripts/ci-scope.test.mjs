import assert from 'node:assert/strict';
import test from 'node:test';
import { classify, scopeForEvent } from './ci-scope.mjs';

const full = { rust: true, js: true, bindings: 'full' };
const desktop = { rust: false, js: true, bindings: 'desktop' };
const jsOnly = { rust: false, js: true, bindings: 'none' };
const docs = { rust: false, js: false, bindings: 'none' };
const base = 'a'.repeat(40);
const head = 'b'.repeat(40);

test('documentation and repository metadata need no native builds', () => {
  assert.deepEqual(
    classify([
      'README.md',
      'docs/src/content/docs/post.mdx',
      'docs/public/icon.svg',
      'packages/nookdb/README.md',
      '.github/CONTRIBUTING.md',
      'CHANGELOG.md',
    ]),
    docs,
  );
});

test('example and benchmark edits still exercise JS on Linux', () => {
  for (const file of ['benchmarks/src/runner.ts', 'examples/electron-todo/src/App.tsx']) {
    assert.deepEqual(classify(['README.md', file]), jsOnly);
  }
});

test('workspace code retains native host tests including both Mac architectures', () => {
  assert.deepEqual(
    classify(['packages/studio/src/source/types.ts', 'benchmarks/src/runner.ts']),
    desktop,
  );
  assert.deepEqual(classify(['packages/nookdb/src/__tests__/queries.test.ts']), desktop);
});

test('shared inputs, unknown paths and mixed diffs select every target', () => {
  for (const file of [
    'crates/nookdb-core/src/lib.rs',
    'crates/nookdb-napi/build.rs',
    'rust-toolchain.toml',
    'Cargo.lock',
    'pnpm-lock.yaml',
    'packages/studio/package.json',
    'docs/package.json',
    'docs/landing/package.json',
    'packages/example/native.rs',
    'docs/astro.config.mjs',
    '.github/workflows/build-matrix.yml',
    '.github/scripts/ci-scope.mjs',
    'new-platform/src/main.cc',
  ]) {
    assert.deepEqual(classify(['README.md', 'packages/studio/src/index.ts', file]), full, file);
  }
});

test('PR uses merge-base, push compares endpoints and both retain deleted paths', () => {
  for (const event of ['pull_request', 'push']) {
    let args;
    const result = scopeForEvent({ EVENT_NAME: event, BASE: base, HEAD: head }, (command, argv) => {
      args = [command, ...argv];
      return 'docs/src/renamed\nfile.mdx\0README.md\0';
    });
    assert.deepEqual(result, docs);
    assert.deepEqual(args.slice(0, 2), ['git', 'diff']);
    assert.ok(args.includes('-z'));
    assert.ok(args.includes('--no-renames'));
    assert.deepEqual(
      args.slice(event === 'push' ? -3 : -2),
      event === 'push' ? [base, head, '--'] : [base + '...' + head, '--'],
    );
  }
});

test('manual runs and uncertain diffs fail towards full coverage', () => {
  const event = { EVENT_NAME: 'push', BASE: base, HEAD: head };
  for (const override of [
    { EVENT_NAME: 'workflow_dispatch' },
    { BASE: '0'.repeat(40) },
    { HEAD: '--help' },
    { BASE: '' },
  ]) {
    assert.deepEqual(
      scopeForEvent({ ...event, ...override }, () => 'README.md\0'),
      full,
    );
  }
  assert.deepEqual(
    scopeForEvent(event, () => ''),
    full,
  );
  assert.deepEqual(
    scopeForEvent(event, () => {
      throw Error('missing base');
    }),
    full,
  );
});
