import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const host = process.env.TAURI_DEV_HOST;

// Tauri expects a fixed dev server port and serves `dist` in production.
export default defineConfig({
  plugins: [react()],
  // Resolve the workspace client's peer against the app being built.
  resolve: { dedupe: ['@tauri-apps/api'] },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    ...(host ? { host, hmr: { host, port: 1421, protocol: 'ws' } } : {}),
  },
  build: { outDir: 'dist', target: 'es2022' },
});
