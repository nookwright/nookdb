import { open, s } from 'nookdb';
import { expect, test, vi } from 'vitest';
import { createNookStorage, fateSchema } from '../index.js';

const schema = { ...fateSchema, notes: s.collection({ id: s.id() }) };

test('round trips JSON, applies repeated keys in order and deletes with undefined', async ({
  onTestFinished,
}) => {
  const db = await open(':memory:', { schema });
  onTestFinished(() => db.close());
  const storage = createNookStorage(db);
  const value = { data: [false, null, 'hi', 42] };
  await storage.writeBatch([
    ['', 0],
    ['', value],
    ['b', null],
  ]);
  expect(await storage.read('')).toEqual(value);
  expect(await storage.read('b')).toBeNull();
  await storage.writeBatch([
    ['', undefined],
    ['b', undefined],
    ['b', false],
  ]);
  expect(await storage.read('')).toBeUndefined();
  expect(await storage.read('b')).toBe(false);
});

test('scan orders UTF-16 keys and resumes strictly after the cursor', async ({
  onTestFinished,
}) => {
  const db = await open(':memory:', { schema });
  onTestFinished(() => db.close());
  const storage = createNookStorage(db);
  const keys = ['', 'a', 'a\0', 'a\ud800', 'a\ud83d\ude00', 'a\ue000', 'b'];
  await storage.writeBatch([...keys].reverse().map((key) => [key, 1] as const));
  expect(await storage.scan('')).toEqual(keys.map((key) => ({ key, value: 1 })));
  expect(await storage.scan('a', 'a', 2)).toEqual(
    keys.slice(2, 4).map((key) => ({ key, value: 1 })),
  );
  expect(await storage.scan('a', 'b')).toEqual([]);
  expect(await storage.scan('', '', 0)).toEqual([]);
  await storage.writeBatch(Array.from({ length: 65 }, (_, i) => ['z' + i, i] as const));
  expect(await storage.scan('z')).toHaveLength(64);
});

test('a failed batch rolls back earlier writes and releases the writer', async ({
  onTestFinished,
}) => {
  const db = await open(':memory:', { schema });
  onTestFinished(() => db.close());
  const storage = createNookStorage(db);
  await storage.writeBatch([['a', 1]]);
  await expect(
    storage.writeBatch([
      ['a', undefined],
      ['b', 2],
      ['c', 1n],
    ]),
  ).rejects.toThrow();
  expect(await storage.scan('')).toEqual([{ key: 'a', value: 1 }]);
  await Promise.all([storage.writeBatch([['a', 2]]), createNookStorage(db).writeBatch([['b', 3]])]);
  expect(await storage.read('a')).toBe(2);
  expect(await storage.read('b')).toBe(3);
});

test.for(['default', 'fallback'])(
  '%s clients serialize the same lock through errors and allow nested independent locks',
  async (mode, { onTestFinished }) => {
    const db = await open(':memory:', { schema });
    onTestFinished(() => db.close());
    if (mode === 'fallback') {
      vi.stubGlobal('navigator', undefined);
      onTestFinished(() => {
        vi.unstubAllGlobals();
      });
    }
    const one = createNookStorage(db);
    const two = createNookStorage(db);
    const order: string[] = [];
    const first = one.exclusive('x', async () => {
      await two.exclusive('y', async () => {
        await one.writeBatch([['saved', 1]]);
        order.push('inner');
      });
      throw new Error('failed');
    });
    const second = two.exclusive('x', async () => {
      order.push('second');
      return two.read('saved');
    });
    await Promise.all([expect(first).rejects.toThrow('failed'), expect(second).resolves.toBe(1)]);
    expect(order).toEqual(['inner', 'second']);
  },
);
