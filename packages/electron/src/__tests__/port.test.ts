// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MessageChannel, type MessagePort as NodeMessagePort } from 'node:worker_threads';
import {
  DEFAULT_PORT_TIMEOUT_MS,
  electronPortTransport,
  type PortWindow,
} from '../renderer/port.js';
import { connectNook, NookTimeoutError } from '../renderer/index.js';
import { s } from 'nookdb/schema';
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
  #listener: ((event: { ports: readonly MessagePort[] }) => void) | undefined;
  on(channel: string, listener: (event: { ports: readonly MessagePort[] }) => void): this {
    expect(channel).toBe('nook:port');
    this.#listener = listener;
    return this;
  }
  deliver(port: unknown): void {
    this.#listener?.({ ports: [port as MessagePort] });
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

  it("the preload's error text does not look like an import statement", () => {
    // Bundlers that inject code after the last `import … from '…'` (the
    // CommonJS shims of electron-vite) find such text inside a string too,
    // and break the preload bundle by injecting into the string.
    let message = '';
    try {
      exposeNookBridge(undefined, asWindow(new FakeWindow()));
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).not.toBe('');
    expect(message).not.toMatch(/import[\s\S]*?from\s*['"]/);
  });
});

describe('waiting for the bridge port', () => {
  it('rejects with an actionable NookTimeoutError when no port arrives', async () => {
    const win = new FakeWindow();
    const err: unknown = await electronPortTransport(asWindow(win), 20).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NookTimeoutError);
    expect((err as Error).message).toMatch(/no bridge port arrived within 20 ms/);
    expect((err as Error).message).toMatch(/exposeNookBridge\(\)/);
    expect((err as Error).message).toMatch(/host\.attach\(win\)/);
    // The listener is removed, so a late port is not picked up by a dead promise.
    expect(win.listenerCount).toBe(0);
  });

  it('a port arriving in time clears the timer', async () => {
    const win = new FakeWindow();
    const cleared = vi.spyOn(globalThis, 'clearTimeout');
    const pending = electronPortTransport(asWindow(win), 60_000);
    const { port1 } = channel();
    win.dispatch({ data: PORT_MESSAGE, source: win, ports: [port1] });
    const transport = await pending;
    expect(cleared).toHaveBeenCalledTimes(1);
    cleared.mockRestore();
    transport.close();
  });

  it('0 waits forever (no timer)', () => {
    const win = new FakeWindow();
    const spy = vi.spyOn(globalThis, 'setTimeout');
    void electronPortTransport(asWindow(win), 0);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    expect(win.listenerCount).toBe(1);
  });

  it('connectNook passes portTimeoutMs to the default transport', async () => {
    const win = new FakeWindow();
    const g = globalThis as { window?: unknown };
    const previous = g.window;
    g.window = win;
    try {
      const err: unknown = await connectNook({
        schema: { items: s.collection({ id: s.id() }) },
        portTimeoutMs: 20,
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NookTimeoutError);
      expect(win.listenerCount).toBe(0);
    } finally {
      g.window = previous;
    }
  });

  it('the default port timeout is finite', () => {
    expect(DEFAULT_PORT_TIMEOUT_MS).toBe(10_000);
  });
});
