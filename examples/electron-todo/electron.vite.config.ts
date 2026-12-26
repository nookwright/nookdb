import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  main: {
    // nookdb and @nookdb/electron stay in node_modules: nookdb loads its
    // native binding from there.
    build: { outDir: 'dist-electron', lib: { entry: 'electron/main.ts' } },
  },
  preload: {
    // Sandbox preloads can require Electron but cannot load npm packages.
    build: {
      outDir: 'dist-electron',
      emptyOutDir: false,
      externalizeDeps: false,
      lib: { entry: 'electron/preload.ts', formats: ['cjs'] },
      rollupOptions: { output: { entryFileNames: 'preload.cjs' } },
    },
  },
  renderer: {
    root: '.',
    build: { outDir: 'dist', rollupOptions: { input: 'index.html' } },
    plugins: [
      react(),
      {
        name: 'renderer-csp',
        apply: 'build',
        transformIndexHtml: () => [
          {
            tag: 'meta',
            attrs: {
              'http-equiv': 'Content-Security-Policy',
              content:
                "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-src 'none'; form-action 'none'",
            },
            injectTo: 'head-prepend',
          },
        ],
      },
    ],
  },
});
