import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Runs the same suite against Svelte 4's store implementation.
export default defineConfig({
  resolve: {
    alias: {
      'svelte/store': fileURLToPath(new URL('./tests/fixtures/svelte4/store.mjs', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/__tests__/**/*.test.ts'],
  },
});
