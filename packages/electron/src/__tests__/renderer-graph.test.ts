// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const here = dirname(fileURLToPath(import.meta.url));
const electronSrc = resolve(here, '..');
const nookdbDir = resolve(here, '..', '..', '..', 'nookdb');

/** Runtime import specifiers of one source file (type-only imports are erased). */
function runtimeImports(file: string): string[] {
  const out = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      removeComments: true,
    },
    fileName: file,
  }).outputText;
  const re =
    /\b(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|^\s*import\s*['"]([^'"]+)['"]/gm;
  return [...out.matchAll(re)].map((m) => m[1] ?? m[2] ?? m[3] ?? '');
}

/** Resolves a `nookdb` subpath to its source file through the package's `exports`. */
function resolveNookdb(spec: string): string {
  const pkg = JSON.parse(readFileSync(resolve(nookdbDir, 'package.json'), 'utf8')) as {
    exports: Record<string, { default: string }>;
  };
  const sub = spec === 'nookdb' ? '.' : `.${spec.slice('nookdb'.length)}`;
  const target = pkg.exports[sub]?.default;
  if (target === undefined) throw new Error(`nookdb does not export ${sub}`);
  return resolve(nookdbDir, target.replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts'));
}

/** Every file and every non-relative specifier reachable from `entry` at runtime. */
function graph(entry: string): { files: string[]; external: string[] } {
  const seen = new Set<string>();
  const external = new Set<string>();
  const stack = [entry];
  while (stack.length > 0) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const spec of runtimeImports(file)) {
      if (spec.startsWith('.')) {
        const target = resolve(dirname(file), spec.replace(/\.js$/, '.ts'));
        if (!existsSync(target)) throw new Error(`${file}: cannot resolve ${spec}`);
        stack.push(target);
      } else if (spec === 'nookdb' || spec.startsWith('nookdb/')) {
        external.add(spec);
        stack.push(resolveNookdb(spec));
      } else {
        external.add(spec);
      }
    }
  }
  return { files: [...seen], external: [...external].sort() };
}

describe('@nookdb/electron/renderer module graph', () => {
  it('reaches nookdb only through the browser-safe nookdb/schema entry', () => {
    const { external } = graph(resolve(electronSrc, 'renderer', 'index.ts'));
    expect(external).toEqual(['nookdb/schema']);
  });

  it('never loads the native binding loader or Node built-ins', () => {
    const { files, external } = graph(resolve(electronSrc, 'renderer', 'index.ts'));
    expect(external.filter((s) => s.startsWith('node:') || s === 'electron')).toEqual([]);
    expect(files.some((f) => f.endsWith('loader.ts'))).toBe(false);
  });

  it('the preload entry needs nothing beyond its own files', () => {
    const { external } = graph(resolve(electronSrc, 'preload', 'index.ts'));
    expect(external).toEqual([]);
  });
});
