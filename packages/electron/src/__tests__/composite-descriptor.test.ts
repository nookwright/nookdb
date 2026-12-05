import { describe, expect, it } from 'vitest';
import { s, toDescriptor } from 'nookdb/schema';

import { canonicalize } from '../shared/canonical.js';

const build = () => ({
  posts: s
    .collection({ id: s.id(), author: s.string(), at: s.date(), slug: s.string() })
    .index(['author', 'at'])
    .uniqueIndex(['author', 'slug'])
    .index('at'),
});

describe('composite index descriptors', () => {
  it('canonicalize to the same string on both sides of the handshake', () => {
    const a = canonicalize(JSON.parse(toDescriptor(build())));
    const b = canonicalize(JSON.parse(toDescriptor(build())));
    expect(a).toBe(b);
    expect(a).toContain('"indexes":[{"fields":["author","at"],"unique":false}');
  });

  it('distinguish field order and uniqueness', () => {
    const swapped = {
      posts: s
        .collection({ id: s.id(), author: s.string(), at: s.date(), slug: s.string() })
        .index(['at', 'author'])
        .uniqueIndex(['author', 'slug'])
        .index('at'),
    };
    expect(canonicalize(JSON.parse(toDescriptor(swapped)))).not.toBe(
      canonicalize(JSON.parse(toDescriptor(build()))),
    );
  });
});
