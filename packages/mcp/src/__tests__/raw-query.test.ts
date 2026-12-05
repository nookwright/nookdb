import { describe, expect, it } from 'vitest';
import { matchesFilter, sortDocuments, validateFilter } from '../raw-query.js';

const doc = {
  id: 'a',
  n: 1,
  s: 'hello',
  arr: [1, 'x', 2],
  nil: null,
  obj: { k: 1 },
};

describe('matchesFilter (schema-less evaluation)', () => {
  it.each([
    [{}, true],
    [{ n: 1 }, true],
    [{ n: 2 }, false],
    [{ obj: { k: 1 } }, true],
    [{ missing: 1 }, false],
    [{ nil: null }, true],
    [{ n: { $ne: 2 } }, true],
    [{ missing: { $ne: 2 } }, true],
    [{ n: { $in: [0, 1] } }, true],
    [{ missing: { $in: [1] } }, false],
    [{ missing: { $nin: [1] } }, true],
    [{ n: { $nin: [1] } }, false],
    [{ missing: { $exists: false } }, true],
    [{ n: { $exists: true } }, true],
    [{ n: { $gt: 0, $lte: 1 } }, true],
    [{ n: { $gt: '0' } }, false],
    [{ s: { $gte: 'hello', $lt: 'help' } }, true],
    [{ s: { $startsWith: 'he' } }, true],
    [{ n: { $startsWith: '1' } }, false],
    [{ arr: { $contains: 'x' } }, true],
    [{ arr: { $all: [1, 2] } }, true],
    [{ arr: { $all: [1, 3] } }, false],
    [{ arr: [1, 'x', 2] }, true],
    [{ $or: [{ n: 2 }, { s: 'hello' }] }, true],
    [{ $and: [{ n: 1 }, { s: 'nope' }] }, false],
    [{ n: 1, $or: [{ s: 'x' }, { arr: { $contains: 2 } }] }, true],
  ])('%j → %s', (filter, expected) => {
    validateFilter(filter);
    expect(matchesFilter(doc, filter)).toBe(expected);
  });
});

describe('validateFilter', () => {
  it.each([
    [{ $nor: [] }, /unsupported top-level filter operator/],
    [{ n: { $foo: 1 } }, /unsupported filter operator "\$foo"/],
    [{ n: { $gt: 1, plain: 2 } }, /mixes operators/],
    [{ n: { $in: 1 } }, /expects an array/],
    [{ n: { $exists: 'yes' } }, /expects a boolean/],
    [{ n: { $gt: true } }, /expects a number or a string/],
    [{ n: { $startsWith: 1 } }, /expects a string/],
    [{ n: { $all: [] } }, /expects a non-empty array/],
    [{ n: { $contains: { a: 1 } } }, /not an object/],
    [{ $or: [] }, /non-empty array of filter objects/],
    [{ $and: [1] }, /non-empty array of filter objects/],
  ])('%j is rejected', (filter, message) => {
    expect(() => validateFilter(filter)).toThrow(message);
    expect(() => validateFilter(filter)).toThrow(/^\S/);
  });
});

describe('sortDocuments', () => {
  const docs = [
    { id: '1', a: 2, b: 'x' },
    { id: '2', a: null, b: 'y' },
    { id: '3', a: 1, b: 'y' },
    { id: '4', b: 'x' },
    { id: '5', a: 2, b: 'a' },
  ];

  it('sorts ascending with null and missing last', () => {
    expect(sortDocuments(docs, [['a', 'asc']]).map((d) => d.id)).toEqual(['3', '1', '5', '2', '4']);
  });

  it('keeps null and missing last when descending, and honours later keys', () => {
    expect(
      sortDocuments(docs, [
        ['a', 'desc'],
        ['b', 'asc'],
      ]).map((d) => d.id),
    ).toEqual(['5', '1', '3', '4', '2']);
  });

  it('does not mutate its input', () => {
    const copy = [...docs];
    sortDocuments(docs, [['b', 'desc']]);
    expect(docs).toEqual(copy);
  });
});
