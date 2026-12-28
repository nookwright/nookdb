# Svelte 4 store compatibility fixture

The second Vitest run uses the store functions from Svelte 4.2.20. The full
Svelte 4 package also installs a compiler and rendering code with no patched
4.x release. The adapter only imports `svelte/store`. This fixture is outside
the published files and does not change the consumer's peer dependency.

To reproduce the fixture in a temporary directory, verify the npm tarball
for `svelte@4.2.20` against its original integrity value
`sha512-eeEgGc2DtiUil5ANdtd8vPwt9AgaMdnuUFnPft9F5oMvU/FHu5IHFic+p1dR/UOB7XU2mX2yHW+NcTch4DCh5Q==`.
Extract `package/LICENSE.md`, `package/src/runtime/store/index.js` and
`package/src/runtime/internal/utils.js`. In the store module, replace
`../internal/index.js` with `../internal/utils.js` so the bundle contains
only the required utilities. Keep the upstream license alongside the fixture.

```sh
echo "export { get, readable, writable, derived } from './package/src/runtime/store/index.js';" > entry.js
npx --yes esbuild@0.28.2 entry.js --bundle --format=esm --outfile=store.mjs --banner:js="// Svelte 4.2.20 store test fixture. See README.md and LICENSE.md."
```

Format `store.mjs` with the repository's Prettier before comparing.
