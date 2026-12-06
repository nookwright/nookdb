import { defineConfig } from 'vitest/config';

export default defineConfig({
  oxc: { jsx: { runtime: 'automatic', importSource: 'preact' } },
  test: {
    environment: 'node',
    include: ['src/**/__tests__/**/*.test.{ts,tsx}'],
    testTimeout: 30_000,
    // forks pool prevents the Windows NAPI teardown crash (0xC0000005) that
    // kills the process before the reporter can write its output.
    pool: 'forks',
  },
});
