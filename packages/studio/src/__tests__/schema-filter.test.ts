import { describe, expect, it } from 'vitest';
import { s, toDescriptor } from 'nookdb';
import { describeCollection, parseDescriptor } from '../source/describe.js';
import { canonicalJson, schemaFromDescriptor } from '../source/descriptor-schema.js';
import { parseAggregateSpec, parseFilter } from '../source/filter.js';
import { fromWireError, StudioReadOnlyError, toWireError } from '../source/errors.js';
import { schema } from './fixtures/schema.js';

describe('schemaFromDescriptor', () => {
  it('rebuilds a schema with the same descriptor', () => {
    const descriptor = toDescriptor(schema);
    const rebuilt = schemaFromDescriptor(parseDescriptor(descriptor));
    expect(canonicalJson(JSON.parse(toDescriptor(rebuilt as never)))).toBe(
      canonicalJson(JSON.parse(descriptor)),
    );
  });

  it('rebuilds renamed timestamps, composite unique indexes, nested arrays and enums', () => {
    const tricky = {
      events: s
        .collection({
          key: s.id(),
          kind: s.enum(['a', 'b']).nullable(),
          grid: s.array(s.array(s.number().int())).optional(),
          labels: s.array(s.string()).searchable(),
          picks: s.array(s.enum(['x', 'y'])),
          parent: s.ref('events', { onDelete: 'setNull', as: 'up' }).nullable(),
        })
        .timestamps({ createdAt: 'made', updatedAt: false })
        .uniqueIndex(['kind', 'made']),
    };
    const descriptor = toDescriptor(tricky);
    const rebuilt = schemaFromDescriptor(parseDescriptor(descriptor));
    expect(toDescriptor(rebuilt as never)).toBe(descriptor);
  });

  it('rebuilds attachment fields with their size limit and accepted types', () => {
    const files = {
      files: s.collection({
        id: s.id(),
        photo: s.attachment().accept(['image/*']).maxSize(1024).nullable().optional(),
        doc: s.attachment().optional(),
      }),
    };
    const descriptor = toDescriptor(files);
    const rebuilt = schemaFromDescriptor(parseDescriptor(descriptor));
    expect(toDescriptor(rebuilt as never)).toBe(descriptor);
    const info = describeCollection('files', parseDescriptor(descriptor).files!);
    const photo = info.fields.find((f) => f.name === 'photo');
    expect(photo).toMatchObject({ type: 'attachment', optional: true, nullable: true });
    expect(photo?.constraints).toEqual(['max 1024 bytes', 'accept image/*']);
  });

  it('gives working Standard Schema validators', async () => {
    const rebuilt = schemaFromDescriptor(
      parseDescriptor(toDescriptor(schema)),
    ) as unknown as Record<string, { '~standard': { validate(v: unknown): unknown } }>;
    const ok = (await rebuilt.users!['~standard'].validate({
      id: 'u1',
      name: 'Ada',
      email: 'ada@example.com',
      role: 'admin',
      tags: [],
      code: 'ab/12',
    })) as { issues?: unknown[] };
    expect(ok.issues).toBeUndefined();
    const bad = (await rebuilt.users!['~standard'].validate({
      id: 'u1',
      name: '',
      email: 'nope',
      role: 'root',
      tags: [],
      code: 'AB',
    })) as { issues: { path: unknown[] }[] };
    expect(bad.issues.map((i) => i.path[0])).toEqual(
      expect.arrayContaining(['name', 'email', 'role', 'code']),
    );
  });

  it('refuses a descriptor it cannot rebuild', () => {
    expect(() =>
      schemaFromDescriptor({
        x: {
          idField: 'id',
          fields: [
            { name: 'id', type: 'id' },
            { name: 'o', type: 'object' },
          ],
          indexes: [],
        },
      }),
    ).toThrow(/unknown field type 'object'/);
  });
});

describe('parseFilter', () => {
  const users = describeCollection(
    'users',
    (JSON.parse(toDescriptor(schema)) as Record<string, Parameters<typeof describeCollection>[1]>)
      .users!,
  );

  it('accepts blank text as every document', () => {
    expect(parseFilter('  ', users)).toEqual({ ok: true, filter: {} });
  });

  it('accepts equality, operators and $or / $and', () => {
    const r = parseFilter(
      '{"role":"admin","age":{"$gte":18,"$lt":65},"$or":[{"name":{"$startsWith":"A"}},{"tags":{"$contains":"x"}}]}',
      users,
    );
    expect(r.ok).toBe(true);
  });

  it('explains what is wrong', () => {
    const cases: [string, RegExp][] = [
      ['{"role":', /not valid JSON/],
      ['[1]', /must be an object/],
      ['{"nmae":"x"}', /unknown field 'nmae'/],
      ['{"age":{"$gtt":1}}', /unknown operator \$gtt/],
      ['{"role":{"$in":"admin"}}', /\$in takes an array/],
      ['{"age":{"$exists":1}}', /\$exists takes true or false/],
      ['{"name":{"$contains":"a"}}', /works on array fields/],
      ['{"$where":"x"}', /unknown operator \$where/],
      ['{"$or":[]}', /non-empty array/],
      ['{"name":{"first":"a"}}', /nested fields are not supported/],
    ];
    for (const [text, why] of cases) {
      const r = parseFilter(text, users);
      expect(r.ok, text).toBe(false);
      if (!r.ok) expect(r.error, text).toMatch(why);
    }
  });

  it('checks aggregation specs', () => {
    expect(parseAggregateSpec('{"groupBy":"role","count":true}', users).ok).toBe(true);
    const bad = parseAggregateSpec('{"group":"role"}', users);
    expect(bad.ok).toBe(false);
    const badFilter = parseAggregateSpec('{"filter":{"x":1}}', users);
    expect(badFilter.ok).toBe(false);
  });
});

describe('wire errors', () => {
  it('keeps unexpected errors and thrown values off the wire', () => {
    for (const err of [new Error('private path'), 'sensitive details']) {
      expect(toWireError(err)).toEqual({ kind: 'internal', message: 'Internal error' });
    }
  });

  it('round-trips the kind', () => {
    const wire = toWireError(new StudioReadOnlyError());
    expect(wire.kind).toBe('forbidden');
    expect(fromWireError(wire)).toBeInstanceOf(StudioReadOnlyError);
    expect(fromWireError({ kind: 'schema', message: 'm' }).name).toBe('NookSchemaError');
  });
});
