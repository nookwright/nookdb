import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

// The preload of the Studio window, bundled into one CommonJS file so it
// runs in a sandboxed renderer (which can only require 'electron').
export default defineConfig({
  build: {
    outDir: fileURLToPath(new URL('./dist/electron', import.meta.url)),
    emptyOutDir: false,
    target: 'node18',
    minify: false,
    lib: {
      entry: fileURLToPath(new URL('./src/electron/preload.ts', import.meta.url)),
      formats: ['cjs'],
      fileName: () => 'preload.cjs',
    },
    rollupOptions: { external: ['electron'] },
  },
});
