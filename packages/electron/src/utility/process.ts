/**
 * Entry point of the database utility process. `openUtilityHost` forks
 * this file with Electron's `utilityProcess.fork`; it is not meant to be
 * imported.
 */

import type { ParentPortLike } from './protocol.js';
import { runUtilityWorker } from './worker.js';

const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort;
if (parentPort === undefined) {
  throw new Error(
    '@nookdb/electron/utility: this file runs inside an Electron utility process started by openUtilityHost()',
  );
}
runUtilityWorker(parentPort, {
  exit: (code) => {
    process.exit(code);
  },
});
