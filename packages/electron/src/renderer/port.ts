import {
  PORT_MESSAGE,
  PORT_REQUEST,
  selfTargetOrigin,
  type PortWindow,
} from '../shared/channel.js';
import { NookTimeoutError } from '../shared/errors.js';
import type { Envelope, Transport } from '../shared/wire.js';

export type { PortWindow };

/**
 * How long {@link electronPortTransport} waits for the bridge port by
 * default before rejecting with `NookTimeoutError`.
 */
export const DEFAULT_PORT_TIMEOUT_MS = 10_000;

/**
 * The default Electron transport: asks the preload (`exposeNookBridge`)
 * for the bridge port and wraps it.
 *
 * Only a `nook:port` message whose `source` is this very window is
 * accepted; a port posted by an iframe, another window or an extension
 * frame is ignored. The request is posted before waiting, so the port is
 * picked up whether it reached the preload before or after this call.
 *
 * When no port arrives within `timeoutMs` (the preload does not call
 * `exposeNookBridge`, or no host attached the window) the promise rejects
 * with `NookTimeoutError`. `0` waits forever.
 *
 * Closing: Electron fires a `close` event on a renderer `MessagePort` when
 * the other end closes (the window was detached, the host closed, or the
 * main process went away). That, an explicit `transport.close()`, or the
 * host's `bye` envelope (handled by the dispatcher) ends the connection.
 */
export function electronPortTransport(
  win: PortWindow = window,
  timeoutMs: number = DEFAULT_PORT_TIMEOUT_MS,
): Promise<Transport> {
  return new Promise<Transport>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const handler = (event: MessageEvent): void => {
      if (event.source !== win || event.data !== PORT_MESSAGE) return;
      const port = event.ports[0];
      if (port === undefined) return;
      win.removeEventListener('message', handler);
      if (timer !== undefined) clearTimeout(timer);
      resolve(wrapPort(port));
    };
    win.addEventListener('message', handler);
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        win.removeEventListener('message', handler);
        reject(
          new NookTimeoutError(
            `connectNook: no bridge port arrived within ${String(timeoutMs)} ms. Check that the ` +
              `preload script calls exposeNookBridge() (and is set as the window's ` +
              `webPreferences.preload), and that the main process attached this window to a ` +
              `host (host.attach(win)). Pass portTimeoutMs to wait longer, or 0 to wait forever.`,
          ),
        );
      }, timeoutMs);
    }
    win.postMessage(PORT_REQUEST, selfTargetOrigin(win.location.origin));
  });
}

function wrapPort(port: MessagePort): Transport {
  let onMessageHandler: ((env: Envelope) => void) | null = null;
  let onCloseHandler: (() => void) | null = null;
  let closed = false;
  const fireClose = (): void => {
    if (closed) return;
    closed = true;
    onCloseHandler?.();
  };
  port.addEventListener('message', (e: MessageEvent) => {
    onMessageHandler?.(e.data as Envelope);
  });
  // Electron-specific: emitted when the other end of the channel closes.
  port.addEventListener('close', fireClose);
  port.start();
  return {
    // `transfer` is not passed on: a message whose transfer list holds an
    // ArrayBuffer never reaches Electron's MessagePortMain. Attachment
    // parts are structured-cloned instead (one binary copy, no encoding).
    postMessage: (env) => {
      if (!closed) port.postMessage(env);
    },
    onmessage: (h) => {
      onMessageHandler = h;
    },
    onclose: (h) => {
      onCloseHandler = h;
    },
    close: () => {
      port.close();
      fireClose();
    },
  };
}
