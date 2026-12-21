import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';
import { readNote } from './sync.js';

test('Void responds over HTTP and the next client reads offline after shutdown', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'void-orpc-'));
  const path = join(dir, 'notes.db');
  try {
    await assert.rejects(readNote(path, false), /offline cache miss/i);
    const server = await createServer({ server: { host: '127.0.0.1', port: 0 } });
    try {
      await server.listen();
      const origin = server.resolvedUrls?.local[0];
      assert.ok(origin);
      assert.equal(await readNote(path, true, new URL(origin).origin), 'Pack the offline map');
    } finally {
      await server.close();
    }
    assert.equal(await readNote(path, false), 'Pack the offline map');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
