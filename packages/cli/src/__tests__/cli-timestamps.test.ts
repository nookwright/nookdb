import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open, type SchemaShape } from 'nookdb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cli, FIXTURES, type Doc } from './helpers.js';

const SCHEMA = join(FIXTURES, 'timestamps-schema.mjs');
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const DOCS: Doc[] = [
  {
    id: 'p1',
    title: 'Old post',
    createdAt: '2021-03-04T05:06:07.008Z',
    updatedAt: '2022-01-01T00:00:00.000Z',
  },
  {
    id: 'p2',
    title: 'Newer post',
    createdAt: '2024-07-08T09:10:11.012Z',
    updatedAt: '2024-07-08T09:10:11.012Z',
  },
];

async function posts<T>(
  path: string,
  fn: (c: { find(): Promise<Doc[]>; insert(d: Doc): Promise<void> }) => Promise<T>,
): Promise<T> {
  const { schema } = (await import(SCHEMA)) as { schema: SchemaShape };
  const db = await open(path, { schema });
  try {
    return await fn((db as unknown as { posts: Parameters<typeof fn>[0] }).posts);
  } finally {
    db.close();
  }
}

describe('CLI: collections with timestamps', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'nook-cli-ts-'));
    await posts(join(dir, 'src.db'), async (c) => {
      for (const d of DOCS) await c.insert(d);
    });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  for (const format of ['json', 'jsonl', 'csv'] as const) {
    it(`keeps the timestamps through ${format}`, async () => {
      const out = join(dir, `posts.${format}`);
      const args = ['--collection', 'posts', '--schema', SCHEMA];
      const exp = await cli(['export', join(dir, 'src.db'), '--out', out, ...args]);
      expect(exp.code, exp.err).toBe(0);
      const dest = join(dir, 'dest.db');
      const imp = await cli(['import', dest, out, ...args]);
      expect(imp.code, imp.err).toBe(0);
      expect(await posts(dest, (c) => c.find())).toEqual(DOCS);
    });
  }

  it('stamps records that carry no timestamps, also from a CSV without the columns', async () => {
    const csv = join(dir, 'new.csv');
    await writeFile(csv, 'id,title\nn1,Fresh\n');
    const json = join(dir, 'new.json');
    await writeFile(json, JSON.stringify([{ id: 'n2', title: 'Also fresh' }]));
    const dest = join(dir, 'dest.db');
    for (const file of [csv, json]) {
      const r = await cli(['import', dest, file, '--collection', 'posts', '--schema', SCHEMA]);
      expect(r.code, r.err).toBe(0);
    }
    const docs = await posts(dest, (c) => c.find());
    expect(docs).toHaveLength(2);
    for (const d of docs) {
      expect(d['createdAt']).toMatch(ISO);
      expect(d['updatedAt']).toBe(d['createdAt']);
    }
  });

  it('--mode upsert replaces in place: createdAt kept, unchanged records untouched', async () => {
    const src = join(dir, 'src.db');
    const file = join(dir, 'update.json');
    await writeFile(
      file,
      JSON.stringify([
        { id: 'p1', title: 'Old post, edited' },
        { id: 'p2', title: 'Newer post' },
        { id: 'p3', title: 'Brand new' },
      ]),
    );
    const r = await cli([
      'import',
      src,
      file,
      '--collection',
      'posts',
      '--schema',
      SCHEMA,
      '--mode',
      'upsert',
    ]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toBe('imported 3 documents into posts (1 inserted, 2 replaced)\n');
    const byId: Record<string, Doc> = Object.fromEntries(
      (await posts(src, (c) => c.find())).map((d) => [d['id'], d]),
    );
    // A replacing upsert keeps the document's createdAt and stamps updatedAt.
    expect(byId['p1']).toMatchObject({ title: 'Old post, edited', createdAt: DOCS[0]?.createdAt });
    expect(byId['p1']?.['updatedAt']).not.toBe(DOCS[0]?.updatedAt);
    // A record equal to the stored document changes nothing, not even updatedAt.
    expect(byId['p2']).toEqual(DOCS[1]);
    expect(byId['p3']?.['createdAt']).toMatch(ISO);
  });
});
