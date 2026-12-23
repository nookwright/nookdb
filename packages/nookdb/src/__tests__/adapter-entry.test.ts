import { describe, expect, it, vi } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { makeSchemaDatabase } from '../adapter-entry.js';
import { mapNativeError, NookError, NookSchemaError, s } from '../schema-entry.js';
import type { HistoryBackend } from '../changes.js';
import type { NativeSchemaDatabase } from '../collection.js';

const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkgDir = resolve(srcDir, '..');

function runtimeImports(file: string): string[] {
  const out = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    fileName: file,
  }).outputText;
  const re =
    /(?:^|\s)(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/gm;
  return [...out.matchAll(re)].map((m) => m[1] ?? m[2] ?? '').filter((x) => x !== '');
}

function externalSpecifiers(entry: string): string[] {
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
  return [...external];
}

describe('nookdb/adapter entry', () => {
  it('is exported as a subpath with types first', () => {
    const pkg = JSON.parse(readFileSync(resolve(pkgDir, 'package.json'), 'utf8')) as {
      exports: Record<string, Record<string, string>>;
    };
    const entry = pkg.exports['./adapter'];
    expect(entry).toBeDefined();
    expect(Object.keys(entry!)[0]).toBe('types');
    expect(entry!.default).toBe('./dist/adapter-entry.js');
  });

  it('imports no Node built-ins or packages anywhere in its module graph', () => {
    expect(externalSpecifiers(resolve(srcDir, 'adapter-entry.ts'))).toEqual([]);
  });

  it('exposes the handle builder and the migration runner', async () => {
    const mod = await import('../adapter-entry.js');
    for (const name of ['makeSchemaDatabase', 'runMigrations', 'validateMigrations']) {
      expect(typeof (mod as Record<string, unknown>)[name], name).toBe('function');
    }
  });

  it('ends live reads without calling back into a closed adapter', async () => {
    const liveCancel = vi.fn(() => {
      throw new Error('already closed');
    });
    const native = {
      live: () => Promise.resolve({ subscriptionId: 's1', initialJson: '{"ok":true,"value":[]}' }),
      liveCancel,
      close: vi.fn(),
    } as unknown as NativeSchemaDatabase;
    const db = makeSchemaDatabase(native, { todos: s.collection({ id: s.id() }) });
    const iter = db.todos.live()[Symbol.asyncIterator]();
    await iter.next();
    const pending = iter.next();
    const registering = db.todos.live();
    db.close();
    await expect(pending).resolves.toMatchObject({ done: true });
    await registering.ready();
    expect(liveCancel).not.toHaveBeenCalled();
  });

  it('builds the handle with a supplied history backend', async () => {
    const undo = vi.fn(() => Promise.resolve({ status: 'empty' as const }));
    const backend: HistoryBackend = {
      read: vi.fn(),
      undo,
      redo: vi.fn(),
      clearUndo: vi.fn(),
      undoState: () => ({ canUndo: true, canRedo: false }),
      watch: () => () => undefined,
    };
    const schema = { todos: s.collection({ id: s.id(), title: s.string() }) };
    const db = makeSchemaDatabase({} as NativeSchemaDatabase, schema, [], backend);
    expect(db.canUndo).toBe(true);
    await db.undo();
    expect(undo).toHaveBeenCalledOnce();
  });
});

describe('mapNativeError', () => {
  it('returns an error that already is a NookError unchanged', () => {
    class CustomError extends NookError {}
    const err = new CustomError('refused');
    expect(mapNativeError(err)).toBe(err);
    expect(mapNativeError(new Error('[schema] bad'))).toBeInstanceOf(NookSchemaError);
  });
});
