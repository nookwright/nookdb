/**
 * `host.attach(win)`: give one BrowserWindow its line to the database.
 *
 * Without it, every app repeats the same block for every window: create a
 * MessageChannelMain, hand one end to `connectPort`, and post the other end
 * to the page once it has loaded. `attach` does that, and also covers what
 * the hand-written block usually misses:
 *
 * - a reload or navigation gets a fresh port (the old page's port is
 *   dropped, so its live subscriptions do not leak);
 * - a window that is already loaded is connected straight away;
 * - when the window goes away, its port is dropped and the listeners
 *   are removed.
 *
 * The Electron pieces are passed in (structural types plus a channel
 * factory), so this file never imports `electron` and can be tested in
 * plain Node.
 */

import type { SenderInfo } from '../shared/authorizer.js';
import { PORT_CHANNEL } from '../shared/channel.js';

/** The channel the preload's `exposeNookBridge()` listens on. */
export { PORT_CHANNEL };

/** The parts of an Electron `MessagePortMain` that `attach` hands around. */
export interface AttachPort {
  close(): void;
}

/** The parts of an Electron `WebContents` that `attach` uses. */
export interface AttachableWebContents {
  readonly id: number;
  getURL(): string;
  isLoading(): boolean;
  isDestroyed(): boolean;
  postMessage(channel: string, message: unknown, transfer?: unknown[]): void;
  on(event: 'did-finish-load' | 'destroyed', listener: () => void): this;
  removeListener(event: 'did-finish-load' | 'destroyed', listener: () => void): this;
}

/** Anything with `webContents`, which a `BrowserWindow` is. */
export interface AttachableWindow {
  readonly webContents: AttachableWebContents;
}

export interface AttachDeps<P extends AttachPort> {
  /** Makes a new Electron `MessageChannelMain`. */
  newChannel(): { port1: P; port2: P };
  /**
   * Registers `port` with the Host. Returns a function that drops the
   * connection: it closes the port and releases the Host's state for it.
   */
  connect(port: P, sender: SenderInfo): () => void;
  /** Runs once when the window is detached, by the caller or because it was destroyed. */
  onDetach?: () => void;
}

function senderOf(wc: AttachableWebContents): SenderInfo {
  const url = wc.getURL();
  let origin: string | null = null;
  try {
    const o = new URL(url).origin;
    // file:// and other opaque origins serialise as the string "null".
    origin = o === 'null' ? null : o;
  } catch {
    origin = null;
  }
  return { frameUrl: url === '' ? null : url, origin, webContentsId: wc.id };
}

/**
 * Connects `win` now if its page is already loaded, and again after every
 * load. Returns a function that disconnects the window and stops watching it.
 */
export function attachWindow<P extends AttachPort>(
  win: AttachableWindow,
  deps: AttachDeps<P>,
): () => void {
  return attachWindowControl(win, deps).detach;
}

/** An attached window, as {@link attachWindowControl} returns it. */
export interface AttachedWindow {
  /** Disconnects the window and stops watching it. */
  detach: () => void;
  /**
   * Gives the loaded page a fresh port now, dropping the current one (used
   * after the database process restarted). Does nothing once detached.
   */
  reconnect: () => void;
}

/** {@link attachWindow}, also able to reconnect the window on demand. */
export function attachWindowControl<P extends AttachPort>(
  win: AttachableWindow,
  deps: AttachDeps<P>,
): AttachedWindow {
  const wc = win.webContents;
  if (wc.isDestroyed()) {
    throw new Error('[invalid_arg] attach: the window has already been destroyed');
  }

  let drop: (() => void) | null = null;
  let detached = false;

  const hookUp = (): void => {
    drop?.();
    drop = null;
    if (detached || wc.isDestroyed()) return;
    const { port1, port2 } = deps.newChannel();
    drop = deps.connect(port1, senderOf(wc));
    wc.postMessage(PORT_CHANNEL, null, [port2]);
  };

  const detach = (): void => {
    if (detached) return;
    detached = true;
    if (!wc.isDestroyed()) {
      wc.removeListener('did-finish-load', hookUp);
      wc.removeListener('destroyed', detach);
    }
    drop?.();
    drop = null;
    deps.onDetach?.();
  };

  wc.on('did-finish-load', hookUp);
  wc.on('destroyed', detach);
  // Attached after the page finished loading: no did-finish-load is coming.
  if (!wc.isLoading() && wc.getURL() !== '') hookUp();

  return {
    detach,
    reconnect: () => {
      if (!detached && !wc.isDestroyed() && !wc.isLoading()) hookUp();
    },
  };
}
