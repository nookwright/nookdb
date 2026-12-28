import { Bench, type Task } from 'tinybench';

export function createBench(time: number) {
  return new Bench({ time, warmup: false, iterations: 10 });
}

export function benchmarkRow({ name, result }: Task) {
  if (result.state === 'errored') throw result.error;
  if (result.state !== 'completed') throw new Error(`${name}: ${result.state}`);

  // Preserve the original rate (operations / elapsed time) for historical comparisons.
  const { mean, samplesCount } = result.latency;
  return { name, hz: 1000 / mean, meanMs: mean, samples: samplesCount };
}
