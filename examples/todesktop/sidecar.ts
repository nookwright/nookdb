import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { configFor } from './config.js';

test(
  'unsigned Tauri helper refuses update checks without a build identity',
  { timeout: 10000 },
  async () => {
    const { mac, windows, linux } = configFor('tauri-todo', 'local-check');
    const win = process.platform === 'win32';
    const dir =
      process.platform === 'darwin'
        ? join(mac.apps.arm64, 'Contents/MacOS')
        : win
          ? windows.apps.x64
          : linux.apps.x64;
    const helper = resolve(
      import.meta.dirname,
      '../tauri-todo',
      dir,
      win ? 'todesktop-updater.exe' : 'todesktop-updater',
    );
    const child = spawn(helper, ['serve', '--pid', String(process.pid)], {
      windowsHide: true,
      timeout: 8000,
    });
    const closed = once(child, 'close');
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    async function request(id: number, method: string, params = {}) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      const line = await lines.next();
      assert.ok(!line.done);
      const reply = JSON.parse(line.value);
      assert.equal(reply.id, id);
      return reply;
    }
    try {
      const hello = await request(1, 'hello', { protocol: 1, args: [] });
      assert.equal(hello.result.updates, false);
      assert.equal(hello.result.runtime, '0.10.0');
      assert.equal((await request(2, 'state')).result.status, 'idle');
      assert.equal((await request(3, 'check')).error.code, -32001);
    } finally {
      child.stdin.end();
      await closed;
    }
  },
);
