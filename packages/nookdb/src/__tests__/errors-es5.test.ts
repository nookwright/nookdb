// Consumers that transpile classes down to ES5 functions get an `Error`
// instance back from `super(message)`. Every error class must still pass
// `instanceof` for itself and each of its bases. This test transpiles the
// real error modules to ES5 and checks every exported error class.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runInThisContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const packages = join(here, '..', '..', '..');

type Exports = Record<string, unknown>;

function loadEs5(file: string, deps: Record<string, Exports>): Exports {
  const source = readFileSync(join(packages, file), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES5,
      module: ts.ModuleKind.CommonJS,
      lib: ['lib.es2015.d.ts'],
      downlevelIteration: true,
    },
  });
  const module = { exports: {} as Exports };
  const require = (id: string): Exports => {
    const dep = deps[id];
    if (dep === undefined) throw new Error(`unexpected import ${id} in ${file}`);
    return dep;
  };
  const factory = runInThisContext(`(function (exports, require, module) {
${outputText}
})`) as (
    e: Exports,
    r: typeof require,
    m: typeof module,
  ) => void;
  factory(module.exports, require, module);
  return module.exports;
}

const base = loadEs5('nookdb/src/error-base.ts', {});
const errors = loadEs5('nookdb/src/errors.ts', { './error-base.js': base });
const changes = loadEs5('nookdb/src/changes.ts', { './errors.js': errors });
const schemaEntry: Exports = { ...errors, ...changes };
const electron = loadEs5('electron/src/shared/errors.ts', { 'nookdb/schema': schemaEntry });
const tauri = loadEs5('tauri/src/errors.ts', { 'nookdb/schema': schemaEntry });
const studio = loadEs5('studio/src/source/errors.ts', { 'nookdb/schema': schemaEntry });

type Ctor = new (...args: unknown[]) => Error;
const NookError = base['NookError'] as Ctor;

function errorClasses(mod: Exports): [string, Ctor][] {
  return Object.entries(mod).filter(
    (e): e is [string, Ctor] =>
      typeof e[1] === 'function' && (e[1] === NookError || e[1].prototype instanceof NookError),
  );
}

const all = [base, errors, changes, electron, tauri, studio].flatMap(errorClasses);

function construct(Cls: Ctor): Error {
  // NookPlatformError takes a descriptor; NookChangeLogTrimmedError takes
  // two cursors. Every other class takes a message first.
  if (Cls.name === 'NookChangeLogTrimmedError') return new Cls(3, 7);
  return new Cls('boom', { platform: 'x', arch: 'y' });
}

describe('error classes transpiled to ES5', () => {
  it('finds every error class', () => {
    const names = all.map(([n]) => n);
    for (const n of [
      'NookError',
      'NookPlatformError',
      'NookStorageError',
      'NookEncryptionError',
      'NookUndoConflictError',
      'NookChangeLogTrimmedError',
      'NookForbiddenError',
      'NookTimeoutError',
      'StudioReadOnlyError',
    ]) {
      expect(names).toContain(n);
    }
  });

  it.each(all)('%s keeps instanceof, name and message', (exportName, Cls) => {
    const e = construct(Cls);
    expect(e).toBeInstanceOf(Cls);
    expect(e).toBeInstanceOf(NookError);
    expect(e).toBeInstanceOf(Error);
    let proto = Object.getPrototypeOf(Cls.prototype) as { constructor: Ctor } | null;
    while (proto !== null && proto !== (Error.prototype as unknown)) {
      expect(e).toBeInstanceOf(proto.constructor);
      proto = Object.getPrototypeOf(proto) as { constructor: Ctor } | null;
    }
    expect(e.name).toBe(exportName);
    expect(typeof e.message).toBe('string');
    expect(e.message.length).toBeGreaterThan(0);
  });
});
