import assert from 'node:assert/strict';
import { test } from 'node:test';
import { benchmarkRow, createBench } from './result.js';

test('preserves sample counts and rates without warming up the database', async () => {
  let calls = 0;
  const bench = createBench(0);
  bench.add('write', async () => {
    calls++;
    await Promise.resolve();
  });
  await bench.run();
  const [row] = bench.tasks.map(benchmarkRow);
  assert.ok(row);
  assert.equal(calls, 10);
  assert.equal(row.samples, calls);
  assert.equal(row.name, 'write');
  assert.ok(row.meanMs > 0);
  assert.equal(row.hz, 1000 / row.meanMs);
});
