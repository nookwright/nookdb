/**
 * `@nookdb/studio`: nookdb Studio, a development tool to look inside a
 * nookdb database.
 *
 * - `startStudioServer({ path, schema })` opens a closed database file and
 *   serves the Studio UI on 127.0.0.1 (what `nookdb studio` runs).
 * - `serveStudio(source)` serves any {@link StudioSource}.
 * - `openStudio(host)` in `@nookdb/studio/electron` opens Studio next to a
 *   running Electron app.
 */
export {
  defaultUiDir,
  LOOPBACK,
  serveStudio,
  startStudioServer,
  type ServeStudioOptions,
  type StudioServer,
  type StudioServerOptions,
} from './server/server.js';
export { openBrowser } from './server/open-browser.js';
export * from './source/index.js';
