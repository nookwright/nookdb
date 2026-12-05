import { describe, expect, expectTypeOf, it } from 'vitest';

import { open } from '../index.js';
import { NookSchemaError } from '../errors.js';
import { s, toDescriptor } from '../schema/s.js';

const schema = {
  notes: s.collection({
    id: s.id(),
    title: s.string(),
    tags: s.array(s.string()),
  }),
};

describe('s.array', () => {
  it('round-trips an array field through insert + find', async () => {
    const db = await open(':memory:', { schema });
    try {
      await db.notes.insert({ title: 'a', tags: ['rust', 'electron'] });
      const all = await db.notes.find();
      expect(all).toHaveLength(1);
      expect(all[0]?.tags).toEqual(['rust', 'electron']);
    } finally {
      db.close();
    }
  });

  it('handles empty array', async () => {
    const db = await open(':memory:', { schema });
    try {
      await db.notes.insert({ title: 'b', tags: [] });
      const all = await db.notes.find();
      expect(all[0]?.tags).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('rejects wrong item type (server-side validation)', async () => {
    const db = await open(':memory:', { schema });
    try {
      await expect(
        db.notes.insert({ title: 'c', tags: [123] as never }),
      ).rejects.toThrow();
    } finally {
      db.close();
    }
  });

  it('validates each item against the item constraints (s.array(s.enum(...)))', async () => {
    const enumSchema = {
      posts: s.collection({
        id: s.id(),
        tags: s.array(s.enum(['a', 'b'])),
      }),
    };
    const db = await open(':memory:', { schema: enumSchema });
    try {
      await db.posts.insert({ tags: ['a', 'b', 'a'] });
      expect(await db.posts.find()).toHaveLength(1);
      await expect(db.posts.insert({ tags: ['a', 'z' as 'a'] })).rejects.toThrow(
        NookSchemaError,
      );
      await expect(db.posts.insert({ tags: ['a', 'z' as 'a'] })).rejects.toThrow(/tags\[1\]/);
      expect(await db.posts.find()).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('infers tags: string[] at the TS type level', () => {
    type NoteDoc = typeof schema.notes.$type;
    expectTypeOf<NoteDoc['tags']>().toEqualTypeOf<string[]>();
  });

  it('emits the descriptor with nested items', () => {
    // Type the parsed shape so the `.find` callback below is not on `any`
    // (matches the ESLint flat-config rules for this package).
    interface DescField {
      name: string;
      type: string;
      items?: DescField;
    }
    interface DescCollection {
      fields: DescField[];
    }
    const desc = JSON.parse(toDescriptor(schema)) as Record<string, DescCollection>;
    const tagsField = desc.notes?.fields.find((f) => f.name === 'tags');
    expect(tagsField).toMatchObject({
      name: 'tags',
      type: 'array',
      items: { name: '__item__', type: 'string' },
    });
  });

  it('keeps the item descriptor through .optional() / .nullable() / .default()', () => {
    const chained = {
      c: s.collection({
        id: s.id(),
        a: s.array(s.string()).optional(),
        b: s.array(s.number()).nullable(),
        d: s.array(s.string()).default([]),
      }),
    };
    const desc = JSON.parse(toDescriptor(chained)) as Record<
      string,
      { fields: { name: string; items?: { type: string } }[] }
    >;
    const items = (name: string): string | undefined =>
      desc.c?.fields.find((f) => f.name === name)?.items?.type;
    expect([items('a'), items('b'), items('d')]).toEqual(['string', 'number', 'string']);
  });
});
