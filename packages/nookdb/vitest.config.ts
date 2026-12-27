import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // Reopening on-disk databases during migrations can exceed 5s on Windows runners.
    ...(process.platform === 'win32' && process.env.GITHUB_ACTIONS === 'true'
      ? { testTimeout: 15_000 }
      : {}),
    include: ['src/**/__tests__/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'lcov'],
      thresholds: {
        lines: 80,
        functions: 80,
        branches: 75,
        statements: 80,
      },
      exclude: ['**/__tests__/**', '**/dist/**', '**/node_modules/**'],
    },
  },
});
