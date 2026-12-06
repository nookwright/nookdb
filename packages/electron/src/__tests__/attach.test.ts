import { describe, it, expect, vi, type Mock } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { s } from 'nookdb';
import type { BrowserWindow } from 'electron';
import {
  attachWindow,
  PORT_CHANNEL,
  type AttachableWebContents,
  type AttachableWindow,
} from '../main/attach.js';
import { openHost } from '../main/index.js';
import type { SenderInfo } from '../shared/authorizer.js';

// Compile-time check: a real BrowserWindow can be passed to attach().
const _acceptsBrowserWindow = (w: BrowserWindow): AttachableWindow => w;
void _acceptsBrowserWindow;

type Listener = () => void;

class FakePort {
  closed = false;
  constructor(readonly name: string) {}
  close(): void {
    this.closed = true;
  }
}

class FakeWebContents implements AttachableWebContents {
  readonly id = 7;
  url = '';
  loading = true;
  destroyed = false;
  posted: { channel: string; message: unknown; transfer: unknown[] | undefined }[] = [];
  #listeners = new Map<string, Set<Listener>>();

  getURL(): string {
    return this.url;
  }
  isLoading(): boolean {
    return this.loading;
  }
  isDestroyed(): boolean {
    return this.destroyed;
  }
  postMessage(channel: string, message: unknown, transfer?: unknown[]): void {
    this.posted.push({ channel, message, transfer });
  }
  on(event: 'did-finish-load' | 'destroyed', listener: Listener): this {
    let set = this.#listeners.get(event);
    if (set === undefined) {
      set = new Set();
      this.#listeners.set(event, set);
    }
    set.add(listener);
    return this;
  }
  removeListener(event: 'did-finish-load' | 'destroyed', listener: Listener): this {
    this.#listeners.get(event)?.delete(listener);
    return this;
  }
  listenerCount(event: string): number {
    return this.#listeners.get(event)?.size ?? 0;
  }

  /** Simulates a page finishing loading at `url`. */
  finishLoad(url: string): void {
    this.url = url;
    this.loading = false;
    for (const l of [...(this.#listeners.get('did-finish-load') ?? [])]) l();
  }
  destroy(): void {
    for (const l of [...(this.#listeners.get('destroyed') ?? [])]) l();
    this.destroyed = true;
  }
}

function setup() {
  const wc = new FakeWebContents();
  const win: AttachableWindow = { webContents: wc };
  let n = 0;
  const connections: { port: FakePort; sender: SenderInfo; drop: Mock<() => void> }[] = [];
  const onDetach = vi.fn();
  const deps = {
    newChannel: () => {
      n += 1;
      return { port1: new FakePort(`main-${n}`), port2: new FakePort(`page-${n}`) };
    },
    connect: (port: FakePort, sender: SenderInfo) => {
      const drop = vi.fn(() => port.close());
      connections.push({ port, sender, drop });
      return drop;
    },
    onDetach,
  };
  return { wc, win, deps, connections, onDetach };
}

describe('attachWindow', () => {
  it('connects when the page finishes loading and posts the other end on nook:port', () => {
    const { wc, win, deps, connections } = setup();
    attachWindow(win, deps);
    expect(connections).toHaveLength(0);
    expect(wc.posted).toHaveLength(0);

    wc.finishLoad('file:///C:/app/dist/index.html');

    expect(connections).toHaveLength(1);
    expect(connections[0]?.port.name).toBe('main-1');
    expect(connections[0]?.sender).toEqual({
      frameUrl: 'file:///C:/app/dist/index.html',
      origin: null,
      webContentsId: 7,
    });
    expect(wc.posted).toHaveLength(1);
    expect(wc.posted[0]?.channel).toBe(PORT_CHANNEL);
    expect(PORT_CHANNEL).toBe('nook:port');
    expect((wc.posted[0]?.transfer as FakePort[])[0]?.name).toBe('page-1');
  });

  it('reports the origin for http pages', () => {
    const { wc, win, deps, connections } = setup();
    attachWindow(win, deps);
    wc.finishLoad('http://localhost:5173/settings');
    expect(connections[0]?.sender.origin).toBe('http://localhost:5173');
  });

  it('connects at once when the page has already loaded', () => {
    const { wc, win, deps, connections } = setup();
    wc.url = 'file:///app/index.html';
    wc.loading = false;
    attachWindow(win, deps);
    expect(connections).toHaveLength(1);
    expect(wc.posted).toHaveLength(1);
  });

  it('does not connect a window that has not loaded anything yet', () => {
    const { wc, win, deps, connections } = setup();
    wc.loading = false; // a fresh BrowserWindow: not loading, no URL
    attachWindow(win, deps);
    expect(connections).toHaveLength(0);
  });

  it('gives a reloaded page a fresh port and drops the old one', () => {
    const { wc, win, deps, connections } = setup();
    attachWindow(win, deps);
    wc.finishLoad('file:///app/index.html');
    wc.finishLoad('file:///app/index.html');

    expect(connections).toHaveLength(2);
    expect(connections[0]?.drop).toHaveBeenCalledTimes(1);
    expect(connections[0]?.port.closed).toBe(true);
    expect(connections[1]?.drop).not.toHaveBeenCalled();
    expect(wc.posted.map((p) => (p.transfer as FakePort[])[0]?.name)).toEqual(['page-1', 'page-2']);
  });

  it('drops the port and stops listening when the window is destroyed', () => {
    const { wc, win, deps, connections, onDetach } = setup();
    attachWindow(win, deps);
    wc.finishLoad('file:///app/index.html');
    wc.destroy();

    expect(connections[0]?.drop).toHaveBeenCalledTimes(1);
    expect(onDetach).toHaveBeenCalledTimes(1);
  });

  it('detach() disconnects, removes its listeners, and is safe to call twice', () => {
    const { wc, win, deps, connections, onDetach } = setup();
    const detach = attachWindow(win, deps);
    wc.finishLoad('file:///app/index.html');

    detach();
    detach();

    expect(connections[0]?.drop).toHaveBeenCalledTimes(1);
    expect(onDetach).toHaveBeenCalledTimes(1);
    expect(wc.listenerCount('did-finish-load')).toBe(0);
    expect(wc.listenerCount('destroyed')).toBe(0);

    wc.finishLoad('file:///app/other.html');
    expect(connections).toHaveLength(1);
  });

  it('refuses a window that is already destroyed', () => {
    const { wc, win, deps } = setup();
    wc.destroyed = true;
    expect(() => attachWindow(win, deps)).toThrow(/already been destroyed/);
  });
});

describe('HostHandle.attach outside Electron', () => {
  it('throws a clear error instead of failing later', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nook-attach-'));
    const host = await openHost(join(dir, 'app.db'), {
      schema: { todos: s.collection({ id: s.id(), title: s.string() }) },
    });
    try {
      const { win } = setup();
      expect(() => host.attach(win)).toThrow(/Electron main process/);
    } finally {
      await host.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
