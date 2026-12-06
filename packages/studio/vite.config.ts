import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

// The Studio UI: a static bundle served by `nookdb studio` and loaded by
// `openStudio()` from the package. `base: './'` keeps every asset URL
// relative, so the page works under the per-session token path of the
// local server and from a file:// URL in Electron.
export default defineConfig({
  root: fileURLToPath(new URL('./src/ui', import.meta.url)),
  base: './',
  oxc: { jsx: { runtime: 'automatic', importSource: 'preact' } },
  build: {
    outDir: fileURLToPath(new URL('./dist/ui', import.meta.url)),
    emptyOutDir: true,
    target: 'es2022',
    assetsInlineLimit: 0,
    reportCompressedSize: true,
  },
});
