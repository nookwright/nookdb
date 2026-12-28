import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/__tests__/**/*.test.ts'],
    projects: [
      { extends: true, test: { name: 'tauri-2' } },
      {
        extends: true,
        resolve: { alias: { '@tauri-apps/api': '@tauri-apps/api-v3' } },
        test: { name: 'tauri-3-alpha' },
      },
    ],
  },
});
