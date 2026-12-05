import { describe, expect, expectTypeOf, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { open } from '../index.js';
import { s } from '../schema/s.js';

const schema = {
  events: s.collection({
    id: s.id(),
    at: s.date(),
    endsAt: s.date().optional(),
    created: s.date().default(() => new Date('2026-01-02T03:04:05.000Z')),
  }),
};

describe('s.date() fields', () => {
  it('are typed as ISO-8601 strings', () => {
    expectTypeOf<(typeof schema)['events']['$type']>().toEqualTypeOf<{
      id: string;
      at: string;
      created: string;
      endsAt?: string;
    }>();
  });

  it('read back as ISO-8601 strings', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nookdb-date-'));
    const db = await open(join(dir, 'app.db'), { schema });
    try {
      await db.events.insert({ id: 'e1', at: '2026-05-06T07:08:09.000Z' });
      const found = await db.events.find({ id: 'e1' });
      expect(found).toHaveLength(1);
      const ev = found[0]!;
      expectTypeOf(ev.at).toEqualTypeOf<string>();
      expect(typeof ev.at).toBe('string');
      expect(ev.at).toBe('2026-05-06T07:08:09.000Z');
      expect(ev.created).toBe('2026-01-02T03:04:05.000Z');
      expect(new Date(ev.at).getTime()).toBe(Date.UTC(2026, 4, 6, 7, 8, 9));
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
