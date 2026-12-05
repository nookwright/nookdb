import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as v from 'valibot';
import * as z from 'zod';

import { NookConflictError, NookSchemaError, open } from '../index.js';
import type { SchemaDatabase } from '../database.js';
import { s } from '../schema/s.js';

const Todo = z.object({
  id: z.string(),
  title: z.string().min(1).max(100),
  done: z.boolean().default(false),
  priority: z.enum(['low', 'normal', 'high']).default('normal'),
  dueAt: z.date().optional(),
  tags: z.array(z.string()).default([]),
});

const Note = v.object({
  id: v.string(),
  slug: v.pipe(v.string(), v.regex(/^[a-z-]+$/)),
  body: v.nullable(v.string()),
  stars: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(5))),
});

const schema = {
  todos: s.from(Todo).index(['done', 'priority']),
  notes: s.from(Note).uniqueIndex('slug'),
};

let dir: string;
let db: SchemaDatabase<typeof schema>;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'nookdb-from-'));
  db = await open(join(dir, 'app.db'), { schema });
});

afterAll(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('collections derived with s.from', () => {
  it('insert fills Zod defaults and stores dates as ISO strings', async () => {
    await db.todos.insert({ id: 't1', title: 'Ship', dueAt: '2026-01-02T00:00:00.000Z' });
    const t = await db.todos.findOne({ id: 't1' });
    expect(t).toEqual({
      id: 't1',
      title: 'Ship',
      done: false,
      priority: 'normal',
      tags: [],
      dueAt: '2026-01-02T00:00:00.000Z',
    });
  });

  it('a stored document parses with the original schema (dates aside)', async () => {
    const t = await db.todos.findOne({ id: 't1' });
    expect(
      Todo.omit({ dueAt: true })
        .strip()
        .safeParse({ ...t, dueAt: undefined }).success,
    ).toBe(true);
  });

  it('the core enforces the mapped constraints', async () => {
    await expect(db.todos.insert({ title: '' })).rejects.toBeInstanceOf(NookSchemaError);
    await expect(
      db.todos.insert({ title: 'x', priority: 'urgent' as never }),
    ).rejects.toBeInstanceOf(NookSchemaError);
    await expect(db.notes.insert({ slug: 'Bad Slug', body: null })).rejects.toBeInstanceOf(
      NookSchemaError,
    );
    await expect(db.notes.insert({ slug: 'ok', body: null, stars: 6 })).rejects.toBeInstanceOf(
      NookSchemaError,
    );
  });

  it('indexes declared on the derived collection work', async () => {
    await db.notes.insert({ slug: 'hello', body: 'hi' });
    await expect(db.notes.insert({ slug: 'hello', body: null })).rejects.toBeInstanceOf(
      NookConflictError,
    );
    await db.todos.insert({ title: 'Later', priority: 'low' });
    const plan = await db.todos.explain({ done: false, priority: 'low' });
    expect(plan.index).toEqual(['done', 'priority']);
    expect(plan.returned).toBe(1);
  });

  it('documents the source schema accepts are accepted by the derived collection', async () => {
    const docs: unknown[] = [
      { id: 'a', title: 'A' },
      { id: 'b', title: 'B', done: true, priority: 'high', tags: ['x'] },
      { id: 'c', title: 'C', dueAt: new Date(0) },
      { id: 'd', title: '' },
      { id: 'e', title: 'E', priority: 'none' },
      { id: 'f', title: 'F', tags: [1] },
    ];
    for (const doc of docs) {
      const zodOk = Todo.safeParse(doc).success;
      const nook = await schema.todos['~standard'].validate(doc);
      expect(nook.issues === undefined, JSON.stringify(doc)).toBe(zodOk);
    }
  });
});
