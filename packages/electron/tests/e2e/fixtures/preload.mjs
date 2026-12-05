import { ipcRenderer } from 'electron';
import { exposeNookBridge } from '@nookdb/electron/preload';

exposeNookBridge(ipcRenderer);
