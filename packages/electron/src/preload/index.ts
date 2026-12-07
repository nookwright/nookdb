/**
 * Preload-side bridge installer.
 *
 * Call it once from the window's preload script:
 *
 *     import { ipcRenderer } from 'electron';
 *     import { exposeNookBridge } from '@nookdb/electron/preload';
 *
 *     exposeNookBridge(ipcRenderer);
 *
 * The main process sends the bridge port with `host.attach(win)` (or by
 * hand: `webContents.postMessage('nook:port', null, [port2])`). The preload
 * keeps the port until the page's `connectNook()` asks for it, then
 * transfers it to the page. Only requests posted by the page's own window
 * are answered, and the port is posted to the page's own origin.
 *
 * `ipcRenderer` may be omitted where a CommonJS `require` is available
 * (CommonJS or bundled preloads, sandboxed or not); an unbundled ES module
 * preload must pass it.
 */

import {
  PORT_CHANNEL,
  PORT_MESSAGE,
  PORT_REQUEST,
  selfTargetOrigin,
  type PortWindow,
} from '../shared/channel.js';
import { inElectron } from '../shared/runtime.js';

/** The part of Electron's `ipcRenderer` the bridge uses. */
export interface IpcRendererLike {
  on(channel: string, listener: (event: { ports: readonly MessagePort[] }) => void): unknown;
}

function ipcFromRequire(): IpcRendererLike | undefined {
  if (typeof require !== 'function' || !inElectron()) return undefined;
  let mod: unknown;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- a sandboxed preload has require() but no import
    mod = require('electron');
  } catch {
    return undefined;
  }
  const ipc = (mod as { ipcRenderer?: IpcRendererLike } | null)?.ipcRenderer;
  return typeof ipc?.on === 'function' ? ipc : undefined;
}

export function exposeNookBridge(ipcRenderer?: IpcRendererLike, win: PortWindow = window): void {
  const ipc = ipcRenderer ?? ipcFromRequire();
  if (ipc === undefined) {
    throw new Error(
      '[invalid_arg] exposeNookBridge: ipcRenderer is not available. Call it from an Electron preload as exposeNookBridge(ipcRenderer), passing the ipcRenderer of the electron module',
    );
  }

  let held: MessagePort | null = null;
  let requested = false;
  const deliver = (): void => {
    if (held === null || !requested) return;
    const port = held;
    held = null;
    requested = false;
    win.postMessage(PORT_MESSAGE, selfTargetOrigin(win.location.origin), [port]);
  };

  ipc.on(PORT_CHANNEL, (event) => {
    const port = event.ports[0];
    if (port === undefined) return;
    // A newer port (the main process reconnected) replaces one not yet taken.
    held?.close();
    held = port;
    deliver();
  });

  win.addEventListener('message', (event: MessageEvent) => {
    if (event.source !== win || event.data !== PORT_REQUEST) return;
    requested = true;
    deliver();
  });
}
