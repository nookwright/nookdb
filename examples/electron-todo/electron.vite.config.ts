import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  main: {
    // nookdb and @nookdb/electron stay in node_modules: nookdb loads its
    // native binding from there.
    plugins: [externalizeDepsPlugin()],
    build: { outDir: 'dist-electron', lib: { entry: 'electron/main.ts' } },
  },
  preload: {
    // Same folder as the main bundle: keep it (the default empties the
    // folder first, which deletes main.js). With "type": "module" the
    // preload is built as preload.mjs.
    build: { outDir: 'dist-electron', emptyOutDir: false, lib: { entry: 'electron/preload.ts' } },
  },
  renderer: {
    root: '.',
    build: {
      outDir: 'dist',
      rollupOptions: {
        input: 'index.html',
        // nookdb uses node:module / node:crypto (native binding loader).
        // In the renderer the database is accessed via the IPC bridge
        // (@nookdb/electron/renderer), not directly — but the schema DSL
        // (s.*) and connectNook transitively import nookdb. Externalizing
        // keeps nookdb as a Node.js require() call, which works in
        // Electron renderer when sandbox:false.
        external: ['nookdb'],
      },
    },
    plugins: [react()],
  },
});
