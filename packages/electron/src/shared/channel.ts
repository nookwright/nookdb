/**
 * Names used to hand the bridge port from the preload to the page.
 *
 * The main process sends the port to the preload on the `nook:port` IPC
 * channel. The page asks for it with `window.postMessage(PORT_REQUEST)`;
 * the preload answers with `window.postMessage(PORT_MESSAGE, origin,
 * [port])`. Both sides only accept messages whose `source` is their own
 * window, so another frame can neither take the port nor plant its own.
 */
export const PORT_CHANNEL = 'nook:port';
export const PORT_MESSAGE = 'nook:port';
export const PORT_REQUEST = 'nook:port-request';

/**
 * The `targetOrigin` for a same-window `postMessage`: the page's own
 * origin, or `'*'` for opaque origins (`file://`, custom schemes without
 * a registered origin), which cannot be named as a target.
 */
export function selfTargetOrigin(origin: string): string {
  return origin === 'null' || origin === '' ? '*' : origin;
}

/** The parts of `window` the port handoff uses. */
export interface PortWindow {
  readonly location: { readonly origin: string };
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  postMessage(message: unknown, targetOrigin: string, transfer?: Transferable[]): void;
}
