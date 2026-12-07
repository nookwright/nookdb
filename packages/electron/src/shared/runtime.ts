/**
 * Whether this code runs inside an Electron process (main, preload,
 * utility or renderer).
 *
 * Inside Electron, `require('electron')` returns Electron's built-in module.
 * Outside it (plain Node, a test runner) the same call resolves the
 * `electron` npm package instead, whose entry point only computes the path
 * of the Electron executable — and synchronously downloads the whole
 * Electron binary first when it is missing. Callers check this before
 * loading `electron`, so code running outside Electron fails fast with a
 * clear error instead of blocking on a download.
 */
export function inElectron(): boolean {
  const proc = (globalThis as { process?: { versions?: Record<string, string | undefined> } })
    .process;
  return typeof proc?.versions?.['electron'] === 'string';
}
