/**
 * Preload of the Studio window (bundled to `dist/electron/preload.cjs`, so
 * it runs sandboxed). Hands the host's bridge port to the page, like any
 * app window, and gives the page one call into the main process for what
 * the bridge does not carry: the schema descriptor and explain.
 */
import { contextBridge, ipcRenderer } from 'electron';
import { exposeNookBridge } from '@nookdb/electron/preload';

exposeNookBridge(ipcRenderer);

contextBridge.exposeInMainWorld('nookStudio', {
  invoke: (msg: unknown): Promise<unknown> => ipcRenderer.invoke('nookdb-studio', msg),
});
