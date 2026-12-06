import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { open, s } from 'nookdb';
import { cli, FIXTURES } from './helpers.js';

const SCHEMA = join(FIXTURES, 'attachments-schema.mjs');

/** The fixture's schema, for typing (the CLI loads the module itself). */
const schema = {
  docs: s.collection({
    id: s.id(),
    title: s.string(),
    file: s.attachment().nullable().optional(),
  }),
};

function openDocs(path: string) {
  return open(path, { schema });
}

describe('CLI: attachments', () => {
  let dir: string;
  const content = Buffer.alloc(200_000, 7);
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'nook-cli-att-'));
    const db = await openDocs(join(dir, 'src.db'));
    try {
      await db.docs.insert({ id: 'a', title: 'with file' });
      await db.docs.insert({ id: 'b', title: 'without' });
      await db.docs.putAttachment('a', 'file', content, { name: 'x.bin' });
    } finally {
      db.close();
    }
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  for (const format of ['json', 'csv'] as const) {
    it(`exports attachment metadata, not content, as ${format}`, async () => {
      const out = join(dir, `docs.${format}`);
      const r = await cli([
        'export',
        join(dir, 'src.db'),
        '--collection',
        'docs',
        '--out',
        out,
        '--schema',
        SCHEMA,
      ]);
      expect(r.code, r.err).toBe(0);
      const text = await readFile(out, 'utf8');
      expect(text).toContain('x.bin');
      expect(text.length).toBeLessThan(2_000);

      // Into a database that holds the content (restored from a backup),
      // the metadata imports; into an empty one it is refused.
      const fresh = join(dir, `fresh-${format}.db`);
      const bad = await cli(['import', fresh, out, '--collection', 'docs', '--schema', SCHEMA]);
      expect(bad.code).not.toBe(0);
      expect(bad.err).toMatch(/not stored/);
    });
  }

  it('imports metadata whose content the target database holds', async () => {
    const out = join(dir, 'docs.json');
    const r = await cli([
      'export',
      join(dir, 'src.db'),
      '--collection',
      'docs',
      '--out',
      out,
      '--schema',
      SCHEMA,
    ]);
    expect(r.code, r.err).toBe(0);
    // Copies of the exported documents under new ids.
    const copies = join(dir, 'copies.json');
    const docs = JSON.parse(await readFile(out, 'utf8')) as { id: string }[];
    await writeFile(copies, JSON.stringify(docs.map((d) => ({ ...d, id: `${d.id}2` }))));

    // A database restored from a backup holds the content.
    const backup = join(dir, 'src.nbkp');
    expect((await cli(['backup', join(dir, 'src.db'), backup])).code).toBe(0);
    const restored = join(dir, 'restored.db');
    expect((await cli(['restore', backup, restored, '--create'])).code).toBe(0);
    const ok = await cli(['import', restored, copies, '--collection', 'docs', '--schema', SCHEMA]);
    expect(ok.code, ok.err).toBe(0);
    const db = await openDocs(restored);
    try {
      expect((await db.docs.getAttachment('a2', 'file'))?.data.equals(content)).toBe(true);
      expect((await db.docs.findOne({ id: 'b2' }))?.file).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('documents the behaviour in the export help', async () => {
    const r = await cli(['export', '--help']);
    expect(r.out + r.err).toMatch(/metadata/);
  });
});
