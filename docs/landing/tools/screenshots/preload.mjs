// Preload for the capture: the real nookdb bridge, from the repo build
// (run `pnpm build` at the repo root first). exposeNookBridge holds the port
// host.attach() sends and hands it to the page when connectNook() asks.
import { ipcRenderer } from 'electron';
import { exposeNookBridge } from '../../../../packages/electron/dist/preload/index.js';

exposeNookBridge(ipcRenderer);
