import { describe, expect, it } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkgDir = resolve(srcDir, '..');

/** Runtime import specifiers of one source file (type-only imports erased). */
function runtimeImports(file: string): string[] {
  const out = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      removeComments: true,
    },
    fileName: file,
  }).outputText;
  const specs: string[] = [];
  const re =
    /(?:^|\s)(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|^import\s*['"]([^'"]+)['"]/gm;
  for (const m of out.matchAll(re)) {
    const spec = m[1] ?? m[2] ?? m[3];
    if (spec !== undefined) specs.push(spec);
  }
  return specs;
}

/** Walks the runtime module graph from `entry` and returns every non-relative specifier. */
function externalSpecifiers(entry: string): Set<string> {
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
        expect(existsSync(target), `${file} imports missing ${spec}`).toBe(true);
        stack.push(target);
      } else {
        external.add(spec);
      }
    }
  }
  return external;
}

describe('nookdb/schema entry', () => {
  it('is exported as a subpath with types first', () => {
    const pkg = JSON.parse(readFileSync(resolve(pkgDir, 'package.json'), 'utf8')) as {
      exports: Record<string, Record<string, string>>;
    };
    const entry = pkg.exports['./schema'];
    expect(entry).toBeDefined();
    expect(Object.keys(entry!)[0]).toBe('types');
    expect(entry!.default).toBe('./dist/schema-entry.js');
  });

  it('imports no Node built-ins or packages anywhere in its module graph', () => {
    const external = externalSpecifiers(resolve(srcDir, 'schema-entry.ts'));
    expect([...external]).toEqual([]);
  });

  it('exposes the browser-safe surface', async () => {
    const mod = await import('../schema-entry.js');
    for (const name of [
      's',
      'toDescriptor',
      'idFieldOf',
      'LiveQuery',
      'assertCollectionNamesAllowed',
      'RESERVED_COLLECTION_NAMES',
      'mapNativeError',
      'NookError',
      'NookSchemaError',
      'NookClosedError',
      'NookInvalidArgError',
    ]) {
      expect(mod, name).toHaveProperty(name);
    }
  });

  it('shares error classes with the main entry so instanceof works across both', async () => {
    const schemaEntry = await import('../schema-entry.js');
    const main = await import('../index.js');
    expect(schemaEntry.NookError).toBe(main.NookError);
    expect(schemaEntry.LiveQuery).toBe(main.LiveQuery);
  });
});
