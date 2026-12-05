import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NookInvalidArgError } from 'nookdb';
import { loadSchemaModule, parseServerArgs } from '../index.js';

describe('parseServerArgs', () => {
  it('parses the database path and every option', () => {
    expect(
      parseServerArgs(['./app.db', '--schema', './schema.mjs', '--write', '--max-results', '25']),
    ).toEqual({
      kind: 'run',
      dbPath: './app.db',
      schemaModule: './schema.mjs',
      write: true,
      maxResults: 25,
    });
  });

  it('defaults to read-only without a schema module', () => {
    expect(parseServerArgs(['app.db'])).toEqual({ kind: 'run', dbPath: 'app.db', write: false });
  });

  it('returns help for --help', () => {
    expect(parseServerArgs(['--help']).kind).toBe('help');
  });

  it.each([
    [[], /database path/],
    [['a.db', 'b.db'], /one database path/],
    [['a.db', '--max-results', 'many'], /--max-results/],
    [['a.db', '--max-results', '0'], /--max-results/],
    [['a.db', '--bogus'], /bogus/],
    [[':memory:'], /in-memory database .* database file/],
  ])('%j is a usage error', (argv, message) => {
    expect(() => parseServerArgs(argv)).toThrow(message);
  });
});

describe('loadSchemaModule', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'nook-mcp-mod-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  // The temporary module lives outside the workspace, so it imports nookdb by URL.
  const nookdbUrl = new URL('../../node_modules/nookdb/dist/index.js', import.meta.url).href;

  it('loads a named `schema` export', async () => {
    const file = join(dir, 'schema.mjs');
    await writeFile(
      file,
      `import { s } from ${JSON.stringify(nookdbUrl)};\nexport const schema = { notes: s.collection({ id: s.id() }) };\n`,
    );
    const schema = await loadSchemaModule(file);
    expect(Object.keys(schema)).toEqual(['notes']);
  });

  it('loads `schema` from the default export', async () => {
    const file = join(dir, 'schema.mjs');
    await writeFile(
      file,
      `import { s } from ${JSON.stringify(nookdbUrl)};\nexport default { schema: { notes: s.collection({ id: s.id() }) } };\n`,
    );
    expect(Object.keys(await loadSchemaModule(file))).toEqual(['notes']);
  });

  it('rejects a module without `schema`', async () => {
    const file = join(dir, 'empty.mjs');
    await writeFile(file, 'export const other = 1;\n');
    const err: unknown = await loadSchemaModule(file).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NookInvalidArgError);
    expect(String(err)).toMatch(/must export `schema`/);
  });

  it('rejects a module that cannot be loaded', async () => {
    const err: unknown = await loadSchemaModule(join(dir, 'absent.mjs')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NookInvalidArgError);
    expect(String(err)).toMatch(/cannot load schema module/);
  });
});
