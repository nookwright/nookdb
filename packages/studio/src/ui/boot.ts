import type { SchemaShape } from 'nookdb/schema';
import { parseDescriptor } from '../source/describe.js';
import { schemaFromDescriptor } from '../source/descriptor-schema.js';
import type { StudioInfo, StudioSource } from '../source/types.js';
import { bridgeSource, type StudioBridge } from './sources/bridge.js';
import { httpSource } from './sources/http.js';

/** What the UI starts with. */
export interface Booted {
  source: StudioSource;
  info: StudioInfo;
  schema: SchemaShape;
}

/**
 * Picks the source: the Electron bridge when the Studio window's preload is
 * there, the local server otherwise (the page's own path holds the token).
 */
export async function boot(win: Window & { nookStudio?: StudioBridge }): Promise<Booted> {
  const source =
    win.nookStudio !== undefined
      ? await bridgeSource(win.nookStudio)
      : httpSource(new URL('./', win.location.href));
  const info = await source.info();
  const schema = schemaFromDescriptor(parseDescriptor(info.descriptor));
  return { source, info, schema };
}
