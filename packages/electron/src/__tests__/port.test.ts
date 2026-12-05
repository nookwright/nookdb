// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MessageChannel, type MessagePort as NodeMessagePort } from 'node:worker_threads';
import { electronPortTransport, type PortWindow } from '../renderer/port.js';
import { exposeNookBridge, type IpcRendererLike } from '../preload/index.js';
import { PORT_MESSAGE, PORT_REQUEST } from '../shared/channel.js';
import type { Envelope } from '../shared/wire.js';
import { eventually } from './helpers/wait.js';

interface Posted {
  data: unknown;
  targetOrigin: string;
  ports: unknown[];
}

interface EventLike {
  data: unknown;
  source: unknown;
  ports: readonly unknown[];
}

/**
 * A stand-in for the renderer `window`: listeners registered on it receive
 * whatever `dispatch` hands them, and `postMessage` records the call and
 * delivers it to the listeners with this window as the source (what a
 * same-window postMessage does).
 */
class FakeWindow {
  readonly location: { origin: string };
  posted: Posted[] = [];
  #listeners = new Set<(e: EventLike) => void>();
  constructor(origin = 'app://renderer') {
    this.location = { origin };
  }
  addEventListener(_type: 'message', l: (e: EventLike) => void): void {
    this.#listeners.add(l);
  }
  removeEventListener(_type: 'message', l: (e: EventLike) => void): void {
    this.#listeners.delete(l);
  }
  postMessage(data: unknown, targetOrigin: string, ports: unknown[] = []): void {
    this.posted.push({ data, targetOrigin, ports });
    this.dispatch({ data, source: this, ports });
  }
  dispatch(e: EventLike): void {
    for (const l of [...this.#listeners]) l(e);
  }
  get listenerCount(): number {
    return this.#listeners.size;
  }
}

const asWindow = (w: FakeWindow): PortWindow => w as unknown as PortWindow;
const open: NodeMessagePort[] = [];
function channel(): { port1: NodeMessagePort; port2: NodeMessagePort } {
  const c = new MessageChannel();
  open.push(c.port1, c.port2);
  return c;
}
afterEach(() => {
  for (const p of open.splice(0)) p.close();
});

describe('electronPortTransport (renderer port pickup)', () => {
  it('asks for the port and takes it from its own window', async () => {
    const win = new FakeWindow();
    const pending = electronPortTransport(asWindow(win));
    expect(win.posted[0]).toEqual({
      data: PORT_REQUEST,
      targetOrigin: 'app://renderer',
      ports: [],
    });
    const { port1 } = channel();
    win.dispatch({ data: PORT_MESSAGE, source: win, ports: [port1] });
    await expect(pending).resolves.toBeDefined();
    expect(win.listenerCount).toBe(0);
  });

  it('ignores a port posted by another window or frame', async () => {
    const win = new FakeWindow();
    const iframe = new FakeWindow('https://evil.example');
    const pending = electronPortTransport(asWindow(win));
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    const evil = channel();
    win.dispatch({ data: PORT_MESSAGE, source: iframe, ports: [evil.port1] });
    win.dispatch({ data: PORT_MESSAGE, source: null, ports: [evil.port1] });
    await new Promise((r) => setTimeout(r, 10));
    expect(settled).toBe(false);

    const real = channel();
    win.dispatch({ data: PORT_MESSAGE, source: win, ports: [real.port1] });
    const transport = await pending;
    // The transport is wired to the real port, not the hijacker's.
    const got = new Promise<Envelope>((resolve) => transport.onmessage(resolve));
    real.port2.postMessage({ type: 'bye', reason: 'x' } satisfies Envelope);
    await expect(got).resolves.toEqual({ type: 'bye', reason: 'x' });
  });

  it('uses "*" as the target origin only for opaque origins', () => {
    const win = new FakeWindow('null');
    void electronPortTransport(asWindow(win));
    expect(win.posted[0]?.targetOrigin).toBe('*');
  });

  it('reports a close of the other end through onclose', async () => {
    const win = new FakeWindow();
    const pending = electronPortTransport(asWindow(win));
    const { port1, port2 } = channel();
    win.dispatch({ data: PORT_MESSAGE, source: win, ports: [port1] });
    const transport = await pending;
    const closed = vi.fn();
    transport.onclose(closed);
    port2.close();
    await eventually(() => expect(closed).toHaveBeenCalledTimes(1));
  });
});

class FakeIpc implements IpcRendererLike {
  #listener: ((event: { ports: readonly unknown[] }) => void) | undefined;
  on(channel: string, listener: (event: { ports: readonly unknown[] }) => void): this {
    expect(channel).toBe('nook:port');
    this.#listener = listener;
    return this;
  }
  deliver(port: unknown): void {
    this.#listener?.({ ports: [port] });
  }
}

describe('exposeNookBridge (preload)', () => {
  it('hands the port over once the page asks, with the page origin as target', () => {
    const win = new FakeWindow();
    const ipc = new FakeIpc();
    exposeNookBridge(ipc as unknown as Parameters<typeof exposeNookBridge>[0], asWindow(win));
    const { port1 } = channel();
    ipc.deliver(port1);
    expect(win.posted).toEqual([]);
    win.postMessage(PORT_REQUEST, 'app://renderer');
    expect(win.posted.at(-1)).toEqual({
      data: PORT_MESSAGE,
      targetOrigin: 'app://renderer',
      ports: [port1],
    });
  });

  it('hands the port over as soon as it arrives when the page already asked', () => {
    const win = new FakeWindow();
    const ipc = new FakeIpc();
    exposeNookBridge(ipc as unknown as Parameters<typeof exposeNookBridge>[0], asWindow(win));
    win.postMessage(PORT_REQUEST, 'app://renderer');
    const { port1 } = channel();
    ipc.deliver(port1);
    expect(win.posted.at(-1)).toEqual({
      data: PORT_MESSAGE,
      targetOrigin: 'app://renderer',
      ports: [port1],
    });
  });

  it('ignores requests from other windows or frames', () => {
    const win = new FakeWindow();
    const ipc = new FakeIpc();
    exposeNookBridge(ipc as unknown as Parameters<typeof exposeNookBridge>[0], asWindow(win));
    const { port1 } = channel();
    ipc.deliver(port1);
    win.dispatch({ data: PORT_REQUEST, source: new FakeWindow('https://evil.example'), ports: [] });
    expect(win.posted).toEqual([]);
  });

  it('end to end: connect picks up the port the preload relays', async () => {
    const win = new FakeWindow();
    const ipc = new FakeIpc();
    exposeNookBridge(ipc as unknown as Parameters<typeof exposeNookBridge>[0], asWindow(win));
    const pending = electronPortTransport(asWindow(win));
    const { port1, port2 } = channel();
    ipc.deliver(port1);
    const transport = await pending;
    const got = new Promise<Envelope>((resolve) => transport.onmessage(resolve));
    port2.postMessage({ type: 'bye', reason: 'y' } satisfies Envelope);
    await expect(got).resolves.toEqual({ type: 'bye', reason: 'y' });
  });

  it('without an ipcRenderer outside Electron it throws a clear error', () => {
    expect(() => exposeNookBridge(undefined, asWindow(new FakeWindow()))).toThrow(
      /exposeNookBridge\(ipcRenderer\)/,
    );
  });
});
