import {
  NookInvalidArgError,
  toDescriptor,
  type AggregatePlan,
  type QueryPlan,
  type SchemaShape,
  type SearchPlan,
} from 'nookdb/schema';
import { describeCollections, parseDescriptor } from './describe.js';
import { StudioReadOnlyError } from './errors.js';
import {
  MAX_PAGE_SIZE,
  type AggregateResult,
  type AggregateSpecJson,
  type ChangeFeed,
  type CollectionInfo,
  type Doc,
  type ExplainResult,
  type StudioChange,
  type StudioInfo,
  type StudioSource,
  type TablePage,
  type TableQuery,
} from './types.js';

/** The part of a `LiveQuery` the source uses. */
export interface LiveLike<V> {
  ready?(): Promise<void>;
  subscribe(next: (value: V) => void, onError?: (err: unknown) => void): () => void;
  dispose(): void;
}

/** Query options as the collection API takes them. */
interface QueryOptionsJson {
  sort?: readonly (readonly [string, 'asc' | 'desc'])[];
  limit?: number;
  offset?: number;
}

/** Search options as the collection API takes them. */
interface SearchOptionsJson {
  filter?: Doc;
  limit?: number;
  offset?: number;
}

/**
 * The collection API the source reads and writes through: a main-process
 * `Collection` (from `open(path, { schema })`) or a renderer
 * `RemoteCollection` (from `connectNook`) both have it.
 */
export interface CollectionLike {
  find(filter: Doc, options?: QueryOptionsJson): Promise<Doc[]>;
  findOne(filter: Doc, options?: QueryOptionsJson): Promise<Doc | null>;
  count(filter?: Doc): Promise<number>;
  insertMany(docs: Doc[]): Promise<string[]>;
  update(filter: Doc, ops: Doc): Promise<number>;
  delete(filter: Doc): Promise<number>;
  search(query: string, options?: SearchOptionsJson): Promise<{ doc: Doc; score: number }[]>;
  aggregate(spec: Doc): Promise<Doc[]>;
  live(filter: Doc, options?: QueryOptionsJson): LiveLike<Doc[]>;
  liveCount(filter: Doc): LiveLike<number>;
  liveSearch(query: string, options?: SearchOptionsJson): LiveLike<unknown[]>;
  explain?(filter: Doc, options?: QueryOptionsJson): Promise<QueryPlan>;
  explainSearch?(query: string, options?: SearchOptionsJson): Promise<SearchPlan>;
  explainAggregate?(spec: Doc): Promise<AggregatePlan>;
}

/** A change log entry, as `db.changes()` yields it. */
interface LogEntry {
  seq: number;
  tx: number;
  at: number;
  collection: string;
  op: 'insert' | 'update' | 'delete' | 'reset';
  id: string | null;
  before: unknown;
  after: unknown;
}

/** The change log members of a handle (main process or renderer). */
interface HistoryLike {
  changes(options?: { since?: number }): AsyncIterator<LogEntry> & { close(): void };
  changeLog: {
    read(options?: {
      since?: number;
      limit?: number;
    }): Promise<{ entries: LogEntry[]; next: number }>;
    seq(): Promise<number>;
  };
}

/** Runs explain in the main process for a handle that cannot (a renderer). */
export interface Explainer {
  explain(collection: string, filter: Doc, options: QueryOptionsJson): Promise<QueryPlan>;
  explainSearch(collection: string, query: string, options: SearchOptionsJson): Promise<SearchPlan>;
  explainAggregate(collection: string, spec: Doc): Promise<AggregatePlan>;
}

/** Options of {@link createStudioSource}. */
export interface StudioSourceOptions {
  /** The schema the handle was opened (or connected) with. */
  schema: SchemaShape;
  /** `offline` for the CLI server, `electron` next to a running app. */
  mode: StudioInfo['mode'];
  /** Title bar label: the file or app name. */
  title: string;
  /** Allow `insert`, `update` and `remove`. Default `false`. */
  write?: boolean;
  /**
   * Runs explain for a handle without `explain` (a renderer handle). When
   * neither is available, `info().explain` is `false`.
   */
  explainer?: Explainer;
  /**
   * Where changes come from: the change log when the database records one
   * (`auto`, the default) or always from live queries (`live`).
   */
  changeFeed?: 'auto' | 'live';
  /**
   * Collections with at most this many documents are diffed document by
   * document when changes come from live queries; bigger ones only report
   * their count. Default 5000.
   */
  liveDiffLimit?: number;
  /** Change log entries shown from before Studio started. Default 100. */
  backlog?: number;
}

const DEFAULT_LIVE_DIFF_LIMIT = 5000;
const DEFAULT_BACKLOG = 100;

function isRecord(v: unknown): v is Doc {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function checkPage(query: TableQuery): void {
  const { limit, offset } = query;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
    throw new NookInvalidArgError(
      `limit must be an integer from 1 to ${String(MAX_PAGE_SIZE)}, got ${String(limit)}`,
    );
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw new NookInvalidArgError(`offset must be a non-negative integer, got ${String(offset)}`);
  }
  if (query.filter !== undefined && !isRecord(query.filter)) {
    throw new NookInvalidArgError('filter must be an object');
  }
}

function searchText(query: TableQuery): string | null {
  const text = query.search?.trim() ?? '';
  return text === '' ? null : text;
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Builds a {@link StudioSource} over a database handle: the main-process
 * handle of `open(path, { schema })` (the CLI server) or the renderer
 * handle of `connectNook` (in an Electron app, with an `explainer` that runs
 * explain in the main process).
 *
 * Reads go straight to the handle. Writes are refused with
 * {@link StudioReadOnlyError} unless `options.write` is set. Live updates
 * use live queries; the change stream uses the change log when the database
 * records one, live queries otherwise.
 */
export async function createStudioSource(
  handle: object,
  options: StudioSourceOptions,
): Promise<StudioSource> {
  const descriptor = toDescriptor(options.schema as never);
  const collections = describeCollections(parseDescriptor(descriptor));
  const byName = new Map<string, CollectionInfo>(collections.map((c) => [c.name, c]));
  const write = options.write === true;
  const liveDiffLimit = options.liveDiffLimit ?? DEFAULT_LIVE_DIFF_LIMIT;
  const backlog = options.backlog ?? DEFAULT_BACKLOG;
  const history = handle as Partial<HistoryLike>;

  const coll = (name: string): CollectionLike => {
    if (!byName.has(name)) {
      const known = collections.map((c) => c.name).join(', ') || '(none)';
      throw new NookInvalidArgError(
        `unknown collection ${JSON.stringify(name)}; collections: ${known}`,
      );
    }
    return (handle as Record<string, CollectionLike>)[name]!;
  };
  const infoOf = (name: string): CollectionInfo => {
    coll(name);
    return byName.get(name)!;
  };
  const requireWrite = (): void => {
    if (!write) throw new StudioReadOnlyError();
  };
  const first = collections[0];
  const nativeExplain = first !== undefined && typeof coll(first.name).explain === 'function';
  const explainer: Explainer | undefined =
    options.explainer ??
    (nativeExplain
      ? {
          explain: (c, f, o) => coll(c).explain!(f, o),
          explainSearch: (c, q, o) => coll(c).explainSearch!(q, o),
          explainAggregate: (c, s) => coll(c).explainAggregate!(s),
        }
      : undefined);

  let feed: ChangeFeed = 'live';
  if (options.changeFeed !== 'live' && typeof history.changeLog?.seq === 'function') {
    try {
      await history.changeLog.seq();
      feed = 'log';
    } catch {
      // The database records no change log (or the host refuses it).
    }
  }

  const info: StudioInfo = {
    mode: options.mode,
    title: options.title,
    write,
    explain: explainer !== undefined,
    changes: feed,
    descriptor,
    collections,
  };

  const disposers = new Set<() => void>();
  const track = (dispose: () => void): (() => void) => {
    let done = false;
    const once = (): void => {
      if (done) return;
      done = true;
      disposers.delete(once);
      dispose();
    };
    disposers.add(once);
    return once;
  };

  const getDoc = async (name: string, id: string): Promise<Doc | null> =>
    coll(name).findOne({ [infoOf(name).idField]: id });

  // ── Change stream: from the log ──────────────────────────────────────────
  const logChanges = (
    onChange: (c: StudioChange) => void,
    onError: (err: unknown) => void,
  ): (() => void) => {
    const h = history as HistoryLike;
    let stopped = false;
    let stream: (AsyncIterator<LogEntry> & { close(): void }) | undefined;
    const emit = (e: LogEntry): void => {
      onChange({
        seq: e.seq,
        tx: e.tx,
        at: e.at,
        collection: e.collection,
        op: e.op,
        id: e.id,
        before: isRecord(e.before) ? e.before : null,
        after: isRecord(e.after) ? e.after : null,
      });
    };
    void (async () => {
      try {
        const head = await h.changeLog.seq();
        const page = await h.changeLog.read({ since: Math.max(0, head - backlog), limit: backlog });
        if (stopped) return;
        for (const e of page.entries) emit(e);
        stream = h.changes({ since: page.next });
        if (stopped) {
          stream.close();
          return;
        }
        for (;;) {
          const r = await stream.next();
          if (r.done === true || stopped) break;
          emit(r.value);
        }
      } catch (err) {
        if (!stopped) onError(err);
      }
    })();
    return () => {
      stopped = true;
      stream?.close();
    };
  };

  // ── Change stream: from live queries ─────────────────────────────────────
  // A delete can cascade into other collections. Establish every live
  // baseline before a Studio write can become part of the initial state.
  const pendingFeeds = new Set<Promise<void>>();

  const liveChanges = (onChange: (c: StudioChange) => void, onError: (err: unknown) => void) => {
    let seq = 0;
    let stopped = false;
    const stops: (() => void)[] = [];
    const pending = new Set(collections);
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    if (pending.size === 0) release();
    else pendingFeeds.add(ready);
    const settled = (c: CollectionInfo): void => {
      if (pending.delete(c) && pending.size === 0) {
        pendingFeeds.delete(ready);
        release();
      }
    };

    const watchOne = async (c: CollectionInfo): Promise<void> => {
      const failed = (err: unknown): void => {
        settled(c);
        if (!stopped) onError(err);
      };
      const follow = <T>(query: LiveLike<T>, accept: (value: T) => void): void => {
        const done = (): void => settled(c);
        const unsubscribe = query.subscribe((value) => {
          if (stopped) return;
          accept(value);
          done();
        }, failed);
        // Closing the handle can dispose a query without a value or error.
        void query.ready?.().then(done, done);
        const dispose = (): void => {
          unsubscribe();
          query.dispose();
        };
        if (stopped) dispose();
        else stops.push(dispose);
      };
      const target = coll(c.name);
      const n = await target.count({});
      if (stopped) return;
      if (n > liveDiffLimit) {
        let previous: number | undefined;
        follow(target.liveCount({}), (count) => {
          if (previous !== undefined && count !== previous) {
            onChange({
              seq: ++seq,
              at: Date.now(),
              collection: c.name,
              op: 'count',
              id: null,
              before: null,
              after: null,
              count,
              previous,
            });
          }
          previous = count;
        });
        return;
      }
      let known: Map<string, Doc> | undefined;
      follow(target.live({}), (docs) => {
        const next = new Map<string, Doc>();
        for (const d of docs) next.set(String(d[c.idField]), d);
        if (known !== undefined) {
          const at = Date.now();
          for (const [id, after] of next) {
            const before = known.get(id);
            if (before === undefined) {
              onChange({
                seq: ++seq,
                at,
                collection: c.name,
                op: 'insert',
                id,
                before: null,
                after,
              });
            } else if (!sameJson(before, after)) {
              onChange({ seq: ++seq, at, collection: c.name, op: 'update', id, before, after });
            }
          }
          for (const [id, before] of known) {
            if (!next.has(id)) {
              onChange({
                seq: ++seq,
                at,
                collection: c.name,
                op: 'delete',
                id,
                before,
                after: null,
              });
            }
          }
        }
        known = next;
      });
    };
    for (const c of collections) {
      watchOne(c).catch((err: unknown) => {
        settled(c);
        if (!stopped) onError(err);
      });
    }
    const stop = track(() => {
      stopped = true;
      pendingFeeds.delete(ready);
      release();
      for (const s of stops.splice(0)) s();
    });
    return Object.assign(stop, { ready });
  };

  return {
    info: () => Promise.resolve(info),

    async counts(): Promise<Record<string, number>> {
      const entries = await Promise.all(
        collections.map(async (c) => [c.name, await coll(c.name).count({})] as const),
      );
      return Object.fromEntries(entries);
    },

    async find(name: string, query: TableQuery): Promise<TablePage> {
      checkPage(query);
      const target = coll(name);
      const filter = query.filter ?? {};
      const text = searchText(query);
      if (text !== null) {
        if (infoOf(name).searchable.length === 0) {
          throw new NookInvalidArgError(`collection '${name}' has no searchable field`);
        }
        const hits = await target.search(text, {
          filter,
          limit: query.limit + 1,
          offset: query.offset,
        });
        const page = hits.slice(0, query.limit);
        return {
          rows: page.map((h) => h.doc),
          scores: page.map((h) => h.score),
          total: null,
          more: hits.length > query.limit,
        };
      }
      const options: QueryOptionsJson = { limit: query.limit + 1, offset: query.offset };
      if (query.sort !== undefined && query.sort.length > 0) options.sort = query.sort;
      const [rows, total] = await Promise.all([target.find(filter, options), target.count(filter)]);
      return { rows: rows.slice(0, query.limit), total, more: rows.length > query.limit };
    },

    get: getDoc,

    async explain(name: string, query: TableQuery): Promise<ExplainResult> {
      checkPage(query);
      if (explainer === undefined) {
        throw new NookInvalidArgError('explain is not available here');
      }
      infoOf(name);
      const filter = query.filter ?? {};
      const text = searchText(query);
      if (text !== null) {
        const plan = await explainer.explainSearch(name, text, {
          filter,
          limit: query.limit,
          offset: query.offset,
        });
        return { kind: 'search', plan };
      }
      const options: QueryOptionsJson = { limit: query.limit, offset: query.offset };
      if (query.sort !== undefined && query.sort.length > 0) options.sort = query.sort;
      return { kind: 'find', plan: await explainer.explain(name, filter, options) };
    },

    async aggregate(name: string, spec: AggregateSpecJson): Promise<AggregateResult> {
      if (!isRecord(spec)) throw new NookInvalidArgError('the aggregation must be an object');
      const target = coll(name);
      const rows = await target.aggregate(spec);
      if (explainer === undefined) {
        throw new NookInvalidArgError('explain is not available here');
      }
      return { rows, plan: await explainer.explainAggregate(name, spec) };
    },

    async insert(name: string, doc: Doc): Promise<Doc> {
      requireWrite();
      if (!isRecord(doc)) throw new NookInvalidArgError('a document must be an object');
      if (pendingFeeds.size) await Promise.all(pendingFeeds);
      const [id] = await coll(name).insertMany([doc]);
      const stored = id === undefined ? null : await getDoc(name, id);
      return stored ?? doc;
    },

    async update(name: string, id: string, doc: Doc): Promise<Doc> {
      requireWrite();
      if (!isRecord(doc)) throw new NookInvalidArgError('a document must be an object');
      const { idField } = infoOf(name);
      if (doc[idField] !== undefined && doc[idField] !== id) {
        throw new NookInvalidArgError(`the id field '${idField}' cannot be changed`);
      }
      if (pendingFeeds.size) await Promise.all(pendingFeeds);
      const current = await getDoc(name, id);
      if (current === null) {
        throw new NookInvalidArgError(
          `no document with ${idField} ${JSON.stringify(id)} in '${name}'`,
        );
      }
      const $set: Doc = {};
      const $unset: Record<string, true> = {};
      for (const [key, value] of Object.entries(doc)) {
        if (key === idField) continue;
        if (!sameJson(current[key], value)) $set[key] = value;
      }
      for (const key of Object.keys(current)) {
        if (key !== idField && !Object.hasOwn(doc, key)) $unset[key] = true;
      }
      const ops: Doc = {};
      if (Object.keys($set).length > 0) ops.$set = $set;
      if (Object.keys($unset).length > 0) ops.$unset = $unset;
      if (Object.keys(ops).length === 0) return current;
      await coll(name).update({ [idField]: id }, ops);
      return (await getDoc(name, id)) ?? current;
    },

    async remove(name: string, id: string): Promise<boolean> {
      requireWrite();
      if (pendingFeeds.size) await Promise.all(pendingFeeds);
      const deleted = await coll(name).delete({ [infoOf(name).idField]: id });
      return deleted > 0;
    },

    watch(name: string, query: TableQuery, onChange: () => void): () => void {
      checkPage(query);
      const target = coll(name);
      const filter = query.filter ?? {};
      const text = searchText(query);
      const queries: LiveLike<unknown>[] = [];
      if (text !== null) {
        queries.push(
          target.liveSearch(text, { filter, limit: query.limit + 1, offset: query.offset }),
        );
      } else {
        const options: QueryOptionsJson = { limit: query.limit + 1, offset: query.offset };
        if (query.sort !== undefined && query.sort.length > 0) options.sort = query.sort;
        queries.push(target.live(filter, options), target.liveCount(filter));
      }
      const unsubs = queries.map((lq) => {
        let seen = false;
        return lq.subscribe(
          () => {
            // The first value is the state the caller already fetched.
            if (seen) onChange();
            seen = true;
          },
          () => {
            // A failed live query stops; the table keeps its last page.
          },
        );
      });
      return track(() => {
        for (const u of unsubs) u();
        for (const lq of queries) lq.dispose();
      });
    },

    watchCounts(onCounts: (counts: Record<string, number>) => void): () => void {
      const counts: Record<string, number> = {};
      const queries = collections.map((c) => {
        const lq = coll(c.name).liveCount({});
        const unsub = lq.subscribe(
          (n) => {
            counts[c.name] = n;
            if (Object.keys(counts).length === collections.length) onCounts({ ...counts });
          },
          () => {
            // Counts stay at their last value.
          },
        );
        return { lq, unsub };
      });
      return track(() => {
        for (const { lq, unsub } of queries) {
          unsub();
          lq.dispose();
        }
      });
    },

    changes(onChange: (c: StudioChange) => void, onError?: (err: unknown) => void) {
      const fail = onError ?? (() => undefined);
      return feed === 'log' ? track(logChanges(onChange, fail)) : liveChanges(onChange, fail);
    },

    close(): void {
      for (const dispose of [...disposers]) dispose();
    },
  };
}
