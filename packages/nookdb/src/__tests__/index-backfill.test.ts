import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open, s, NookConflictError } from '../index.js';

// An index declared on a collection that already holds documents must cover
// those documents from the moment the database is opened.
describe('index added to a collection that already has data', () => {
  const fields = {
    id: s.id(),
    name: s.string(),
    n: s.number().optional(),
  };
  const plain = { t: s.collection(fields) };
  const indexed = { t: s.collection(fields).index('name') };
  const unique = { t: s.collection(fields).uniqueIndex('name') };

  async function seeded(): Promise<string> {
    const path = join(mkdtempSync(join(tmpdir(), 'backfill-')), 'app.db');
    const db = await open(path, { schema: plain });
    await db.t.insert({ name: 'one', n: 1 });
    await db.t.insert({ name: 'two' });
    await db.t.insert({ name: 'two' });
    db.close();
    return path;
  }

  it('finds and counts the existing documents through the new index', async () => {
    const db = await open(await seeded(), { schema: indexed });
    const ones = await db.t.find({ name: 'one' });
    expect(ones).toHaveLength(1);
    expect(ones[0]!.n).toBe(1);
    expect(await db.t.count({ name: 'two' })).toBe(2);
    expect(await db.t.findOne({ name: 'one' })).not.toBeNull();
    db.close();
  });

  it('enforces a new unique index against existing values', async () => {
    const path = await seeded();
    let db = await open(path, { schema: plain });
    await db.t.delete({ name: 'two' });
    await db.t.insert({ name: 'two' });
    db.close();

    db = await open(path, { schema: unique });
    await expect(db.t.insert({ name: 'one' })).rejects.toBeInstanceOf(NookConflictError);
    await db.t.insert({ name: 'three' });
    db.close();
  });

  it('refuses to open with a unique index over duplicate values, leaving the file usable', async () => {
    const path = await seeded();
    const failed = open(path, { schema: unique });
    await expect(failed).rejects.toBeInstanceOf(NookConflictError);
    await expect(failed).rejects.toThrow(/t\.name duplicate.*"two"/);

    // The failed open released the file and changed nothing.
    const db = await open(path, { schema: indexed });
    expect(await db.t.count({ name: 'two' })).toBe(2);
    db.close();
  });
});
