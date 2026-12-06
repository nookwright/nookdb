import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Node resolves solid-js to its server build, where signals do not react.
  // Load the reactive browser build (development flavour) instead.
  // Tests run in the node environment, which resolves through the SSR options.
  resolve: {
    conditions: ['development', 'browser'],
  },
  ssr: {
    resolve: {
      conditions: ['development', 'browser'],
      externalConditions: ['development', 'browser'],
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/__tests__/**/*.test.ts'],
    server: {
      deps: {
        inline: [/solid-js/],
      },
    },
  },
});
