import { WRITE_METHODS } from '../../source/rpc.js';
import { fromWireError, type WireError } from '../../source/errors.js';
import type {
  AggregateResult,
  AggregateSpecJson,
  Doc,
  ExplainResult,
  StudioChange,
  StudioInfo,
  StudioSource,
  TablePage,
  TableQuery,
} from '../../source/types.js';

type Reply = { ok: true; value: unknown } | { ok: false; error: WireError };

/** Most change entries kept for listeners that subscribe late. */
const REPLAY = 500;

/**
 * The source of the offline mode: calls the Studio server's JSON API at
 * `<base>api` and listens to `<base>events` (server-sent events) for commits
 * and changes. `base` is the token path the page was loaded from.
 */
export function httpSource(base: URL): StudioSource {
  const apiUrl = new URL('api', base).href;
  const eventsUrl = new URL('events', base).href;

  let opening: Promise<void> | undefined;
  let finishOpening: (() => void) | undefined;

  const call = async <T>(method: string, ...params: unknown[]): Promise<T> => {
    // The server registers the change feed when it handles the event request.
    if (opening && WRITE_METHODS.has(method)) await opening;
    const res = await fetch(apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method, params }),
      cache: 'no-store',
      credentials: 'omit',
    });
    let reply: Reply;
    try {
      reply = (await res.json()) as Reply;
    } catch {
      throw new Error(`the Studio server answered ${String(res.status)} ${res.statusText}`);
    }
    if (!reply.ok) throw fromWireError(reply.error);
    return reply.value as T;
  };

  // One event stream for the page, shared by every listener.
  const commitListeners = new Set<() => void>();
  const changeListeners = new Set<(c: StudioChange) => void>();
  const errorListeners = new Set<(err: unknown) => void>();
  const replay: StudioChange[] = [];
  let es: EventSource | undefined;
  const ensureEvents = (): void => {
    if (es !== undefined) return;
    const stream = new EventSource(eventsUrl);
    es = stream;
    opening = new Promise<void>((resolve) => {
      const finish = (): void => {
        stream.removeEventListener('open', finish);
        stream.removeEventListener('error', finish);
        opening = undefined;
        finishOpening = undefined;
        resolve();
      };
      finishOpening = finish;
      stream.addEventListener('open', finish);
      stream.addEventListener('error', finish);
    });
    es.addEventListener('commit', () => {
      for (const l of [...commitListeners]) l();
    });
    es.addEventListener('change', (e: MessageEvent<string>) => {
      const change = JSON.parse(e.data) as StudioChange;
      // A reconnect replays the backlog: skip what was already seen.
      if (replay.some((c) => c.seq === change.seq && c.at === change.at)) return;
      replay.push(change);
      if (replay.length > REPLAY) replay.shift();
      for (const l of [...changeListeners]) l(change);
    });
    es.addEventListener('changes-error', (e: MessageEvent<string>) => {
      const err = fromWireError(JSON.parse(e.data) as WireError);
      for (const l of [...errorListeners]) l(err);
    });
  };

  return {
    info: () => call<StudioInfo>('info'),
    counts: () => call<Record<string, number>>('counts'),
    find: (collection: string, query: TableQuery) => call<TablePage>('find', collection, query),
    get: (collection: string, id: string) => call<Doc | null>('get', collection, id),
    explain: (collection: string, query: TableQuery) =>
      call<ExplainResult>('explain', collection, query),
    aggregate: (collection: string, spec: AggregateSpecJson) =>
      call<AggregateResult>('aggregate', collection, spec),
    insert: (collection: string, doc: Doc) => call<Doc>('insert', collection, doc),
    update: (collection: string, id: string, doc: Doc) => call<Doc>('update', collection, id, doc),
    remove: (collection: string, id: string) => call<boolean>('remove', collection, id),

    watch(_collection: string, _query: TableQuery, onChange: () => void): () => void {
      ensureEvents();
      commitListeners.add(onChange);
      return () => commitListeners.delete(onChange);
    },

    watchCounts(onCounts: (counts: Record<string, number>) => void): () => void {
      ensureEvents();
      let stopped = false;
      const refresh = (): void => {
        call<Record<string, number>>('counts')
          .then((c) => {
            if (!stopped) onCounts(c);
          })
          .catch(() => undefined);
      };
      commitListeners.add(refresh);
      refresh();
      return () => {
        stopped = true;
        commitListeners.delete(refresh);
      };
    },

    changes(onChange: (c: StudioChange) => void, onError?: (err: unknown) => void): () => void {
      ensureEvents();
      for (const c of replay) onChange(c);
      changeListeners.add(onChange);
      if (onError !== undefined) errorListeners.add(onError);
      return () => {
        changeListeners.delete(onChange);
        if (onError !== undefined) errorListeners.delete(onError);
      };
    },

    close(): void {
      finishOpening?.();
      es?.close();
      es = undefined;
      commitListeners.clear();
      changeListeners.clear();
      errorListeners.clear();
    },
  };
}
