import { describe, it, expect, expectTypeOf, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  open,
  s,
  toDescriptor,
  relationName,
  relationsOf,
  NookInvalidArgError,
  NookReferenceError,
  NookSchemaError,
} from '../index.js';

const schema = {
  users: s.collection({ id: s.id(), name: s.string() }),
  posts: s.collection({
    id: s.id(),
    title: s.string(),
    authorId: s.ref('users'),
    editorId: s.ref('users', { onDelete: 'setNull' }).nullable().optional(),
    reviewer: s.ref('users', { as: 'reviewedBy' }).optional(),
  }),
  comments: s.collection({
    id: s.id(),
    body: s.string(),
    postId: s.ref('posts', { onDelete: 'cascade' }),
    parentId: s.ref('comments', { onDelete: 'cascade' }).optional(),
  }),
};

/** Flattens an intersection, as the result types of `include` are. */
type Flat<T> = { [K in keyof T]: T[K] };

interface User {
  id: string;
  name: string;
}
interface Post {
  id: string;
  title: string;
  authorId: string;
  editorId?: string | null;
  reviewer?: string;
}

async function openBlog() {
  const db = await open(':memory:', { schema });
  await db.users.insertMany([
    { id: 'u1', name: 'Ada' },
    { id: 'u2', name: 'Bob' },
  ]);
  await db.posts.insertMany([
    { id: 'p1', title: 'one', authorId: 'u1', editorId: 'u2' },
    { id: 'p2', title: 'two', authorId: 'u1' },
  ]);
  return db;
}

describe('s.ref: schema', () => {
  it('infers the id type and emits the reference in the descriptor', () => {
    expectTypeOf<(typeof schema)['posts']['$type']>().toEqualTypeOf<Post>();
    const d = JSON.parse(toDescriptor(schema)) as Record<
      string,
      { fields: { name: string; type: string; ref?: unknown; nullable?: true }[] }
    >;
    const fields = d.posts?.fields ?? [];
    expect(fields).toContainEqual({ name: 'authorId', type: 'ref', ref: { collection: 'users' } });
    expect(fields).toContainEqual({
      name: 'editorId',
      type: 'ref',
      nullable: true,
      optional: true,
      ref: { collection: 'users', onDelete: 'setNull' },
    });
    expect(fields).toContainEqual({
      name: 'reviewer',
      type: 'ref',
      optional: true,
      ref: { collection: 'users', as: 'reviewedBy' },
    });
  });

  it('derives relation names like the core', () => {
    expect(relationName('authorId')).toBe('author');
    expect(relationName('owner_id')).toBe('owner');
    expect(relationName('parent')).toBe('parent');
    expect(relationName('Id')).toBe('Id');
    expectTypeOf(relationName('authorId')).toEqualTypeOf<'author'>();
    expect([...relationsOf(schema.posts)]).toEqual([
      ['author', { field: 'authorId', collection: 'users' }],
      ['editor', { field: 'editorId', collection: 'users' }],
      ['reviewedBy', { field: 'reviewer', collection: 'users' }],
    ]);
  });

  it('rejects bad arguments at build time', () => {
    expect(() => s.ref('')).toThrow(NookSchemaError);
    // @ts-expect-error not an onDelete rule
    expect(() => s.ref('users', { onDelete: 'nuke' })).toThrow(/onDelete/);
    expect(() => s.ref('users', { as: '' })).toThrow(/as must be/);
  });

  it('rejects an unknown target collection at open, naming both', async () => {
    const bad = {
      posts: s.collection({ id: s.id(), authorId: s.ref('users') }),
    };
    const err = await open(':memory:', { schema: bad }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NookSchemaError);
    expect((err as Error).message).toMatch(/"authorId".*"posts".*"users"/);
  });

  it('rejects setNull on a reference that is not nullable', async () => {
    const bad = {
      users: s.collection({ id: s.id() }),
      posts: s.collection({ id: s.id(), authorId: s.ref('users', { onDelete: 'setNull' }) }),
    };
    await expect(open(':memory:', { schema: bad })).rejects.toThrow(/nullable/);
  });

  it('validates a reference as a string in the Standard Schema validator', async () => {
    const field = schema.posts._fields.authorId;
    expect(await field['~standard'].validate('anything')).toEqual({ value: 'anything' });
    const bad = await field['~standard'].validate(42);
    expect('issues' in bad && bad.issues?.[0]?.message).toBe('Expected a string');
  });
});

describe('s.ref: integrity', () => {
  it('rejects a write whose reference names no document', async () => {
    const db = await openBlog();
    const err = await db.posts
      .insert({ id: 'p9', title: 'x', authorId: 'ghost' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NookReferenceError);
    expect((err as Error).message).toContain(
      'posts "p9": field "authorId" references users "ghost"',
    );
    await expect(db.posts.update({ id: 'p1' }, { authorId: 'ghost' })).rejects.toThrow(
      NookReferenceError,
    );
    await expect(db.posts.upsert({ id: 'p1', title: 'x', authorId: 'ghost' })).rejects.toThrow(
      NookReferenceError,
    );
    db.close();
  });

  it('reports the failing document of an insertMany batch', async () => {
    const db = await openBlog();
    const err = await db.comments
      .insertMany([
        { id: 'c2', body: 'reply', postId: 'p1', parentId: 'c1' },
        { id: 'c1', body: 'root', postId: 'p1' },
        { id: 'c3', body: 'lost', postId: 'nope' },
      ])
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NookReferenceError);
    expect((err as NookReferenceError).index).toBe(2);
    expect(await db.comments.count()).toBe(0);
    db.close();
  });

  it('sees targets written earlier in the same transaction', async () => {
    const db = await open(':memory:', { schema });
    await db.transaction(async (tx) => {
      await tx.users.insert({ id: 'u1', name: 'Ada' });
      await tx.posts.insert({ id: 'p1', title: 't', authorId: 'u1' });
      const [post] = await tx.posts.find({}, { include: ['author'] });
      expectTypeOf(post).toEqualTypeOf<Flat<Post & { author: User }> | undefined>();
      expect(post?.author.name).toBe('Ada');
    });
    expect(await db.posts.count()).toBe(1);
    db.close();
  });
});

describe('s.ref: onDelete', () => {
  it('restrict refuses to delete a referenced document', async () => {
    const db = await openBlog();
    const err = await db.users.delete({ id: 'u1' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NookReferenceError);
    expect((err as Error).message).toMatch(/cannot delete users "u1": posts "p\d" references it/);
    expect(await db.users.count()).toBe(2);
    db.close();
  });

  it('setNull clears the reference and cascade deletes down the chain', async () => {
    const db = await openBlog();
    await db.comments.insertMany([
      { id: 'c1', body: 'a', postId: 'p1' },
      { id: 'c2', body: 'b', postId: 'p2', parentId: 'c1' },
    ]);
    // u2 only edits p1: setNull.
    expect(await db.users.delete({ id: 'u2' })).toBe(1);
    expect((await db.posts.findOne({ id: 'p1' }))?.editorId).toBeNull();
    // p1 -> c1 (postId) -> c2 (parentId), in one transaction.
    expect(await db.posts.delete({ id: 'p1' })).toBe(1);
    expect(await db.comments.count()).toBe(0);
    db.close();
  });
});

describe('s.ref: include', () => {
  it('adds related documents, typed per relation', async () => {
    const db = await openBlog();
    const posts = await db.posts.find({}, { include: ['author', 'editor'], sort: { id: 'asc' } });
    expectTypeOf(posts).toEqualTypeOf<Flat<Post & { author: User; editor: User | null }>[]>();
    expect(posts[0]).toEqual({
      id: 'p1',
      title: 'one',
      authorId: 'u1',
      editorId: 'u2',
      author: { id: 'u1', name: 'Ada' },
      editor: { id: 'u2', name: 'Bob' },
    });
    expect(posts[1]?.editor).toBeNull();

    const one = await db.posts.findOne({ id: 'p2' }, { include: ['reviewedBy'] });
    expectTypeOf(one).toEqualTypeOf<Flat<Post & { reviewedBy: User | null }> | null>();
    expect(one?.reviewedBy).toBeNull();

    // Without include nothing changes, type included.
    const plain = await db.posts.find();
    expectTypeOf(plain).toEqualTypeOf<Post[]>();
    expect(plain[0]).not.toHaveProperty('author');
    db.close();
  });

  it('types a relation named like its field as the document', async () => {
    const tree = {
      nodes: s.collection({ id: s.id(), parent: s.ref('nodes').optional() }),
    };
    const db = await open(':memory:', { schema: tree });
    await db.nodes.insertMany([{ id: 'a' }, { id: 'b', parent: 'a' }]);
    const b = await db.nodes.findOne({ id: 'b' }, { include: ['parent'] });
    expectTypeOf(b).toEqualTypeOf<{
      id: string;
      parent: { id: string; parent?: string } | null;
    } | null>();
    expect(b).toEqual({ id: 'b', parent: { id: 'a' } });
    db.close();
  });

  it('rejects relations the collection does not have', async () => {
    const db = await openBlog();
    // @ts-expect-error not a relation of posts
    const err = await db.posts.find({}, { include: ['authorId'] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NookInvalidArgError);
    expect((err as Error).message).toContain('relations: author, editor, reviewedBy');
    // @ts-expect-error users has no relations
    await expect(db.users.find({}, { include: ['x'] })).rejects.toThrow(NookInvalidArgError);
    db.close();
  });

  it('live queries with include re-emit when an included document changes', async () => {
    const db = await openBlog();
    const lq = db.posts.live({ id: 'p2' }, { include: ['author'] });
    expectTypeOf(lq.value).toEqualTypeOf<Flat<Post & { author: User }>[]>();
    await lq.ready();
    expect(lq.value[0]?.author.name).toBe('Ada');
    const seen: string[] = [];
    lq.subscribe((v) => {
      seen.push(v[0]?.author.name ?? '');
    });
    await db.users.update({ id: 'u1' }, { name: 'Ada L.' });
    await vi.waitFor(() => {
      expect(seen).toContain('Ada L.');
    });

    const one = db.posts.liveOne('p1', { include: ['editor'] });
    expectTypeOf(one.value).toEqualTypeOf<Flat<Post & { editor: User | null }> | null>();
    await one.ready();
    expect(one.value?.editor?.name).toBe('Bob');
    await db.posts.update({ id: 'p1' }, { editorId: null });
    await vi.waitFor(() => {
      expect(one.value?.editor).toBeNull();
    });
    lq.dispose();
    one.dispose();
    db.close();
  });
});

describe('s.ref: existing data', () => {
  it('verifies a new reference at open, after the migrations', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nook-refs-'));
    const path = join(dir, 'app.db');
    const v1 = {
      users: s.collection({ id: s.id() }),
      posts: s.collection({ id: s.id(), authorId: s.string() }),
    };
    const db1 = await open(path, { schema: v1 });
    await db1.users.insert({ id: 'u1' });
    await db1.posts.insertMany([
      { id: 'p1', authorId: 'u1' },
      { id: 'p2', authorId: 'gone' },
    ]);
    db1.close();

    const v2 = {
      users: s.collection({ id: s.id() }),
      posts: s.collection({ id: s.id(), authorId: s.ref('users') }),
    };
    const err = await open(path, { schema: v2 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NookReferenceError);
    expect((err as Error).message).toContain(
      'posts "p2": field "authorId" references users "gone"',
    );

    // A migration repairs the data before the check runs.
    const db2 = await open(path, {
      schema: v2,
      migrations: [
        {
          version: 1,
          name: 'drop orphan posts',
          up: async (tx) => {
            await tx.posts.delete({ authorId: 'gone' });
          },
        },
      ],
    });
    expect(await db2.posts.count()).toBe(1);
    db2.close();
  });
});
