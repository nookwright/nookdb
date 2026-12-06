import type { JSX } from 'preact';
import { Fragment } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { SchemaShape } from 'nookdb/schema';
import { describeError } from '../source/errors.js';
import type { CollectionInfo, StudioChange, StudioInfo, StudioSource } from '../source/types.js';
import { ago, changeSummary, num, typingIn } from './util.js';
import { Label, Logo, Op } from './components/bits.js';
import { ChangesView } from './components/changes.js';
import {
  DocumentsView,
  initialQuery,
  tableQuery,
  type KeyHandler,
  type QueryState,
} from './components/documents.js';
import { DocDrawer } from './components/drawer.js';
import { ExplainView } from './components/explain.js';
import { SchemaView } from './components/schema.js';

type Tab = 'docs' | 'explain' | 'schema' | 'changes';
const TABS: { id: Tab; label: string }[] = [
  { id: 'docs', label: 'Documents' },
  { id: 'explain', label: 'Explain' },
  { id: 'schema', label: 'Schema' },
  { id: 'changes', label: 'Changes' },
];

/** Most change entries kept in memory. */
const MAX_CHANGES = 1000;

interface Props {
  source: StudioSource;
  info: StudioInfo;
  schema: SchemaShape;
}

function initialCollection(info: StudioInfo): string {
  const fromHash = decodeURIComponent(location.hash.slice(1));
  if (info.collections.some((c) => c.name === fromHash)) return fromHash;
  return info.collections[0]?.name ?? '';
}

function Help({ onClose }: { onClose: () => void }) {
  const keys: [string[], string][] = [
    [['/'], 'focus the filter'],
    [['s'], 'focus search (searchable collections)'],
    [['j', 'k'], 'move through rows'],
    [['Enter'], 'open the selected document'],
    [['[', ']'], 'previous / next page'],
    [['n'], 'new document (with write access)'],
    [['Shift', 'J / K'], 'next / previous collection'],
    [['1', '–', '4'], 'documents · explain · schema · changes'],
    [['Ctrl', 'S'], 'save the open document'],
    [['Esc'], 'close the document, leave a field'],
  ];
  return (
    <div class="overlay" onClick={onClose}>
      <div
        class="sheet"
        role="dialog"
        aria-label="Keyboard shortcuts"
        onClick={(e) => e.stopPropagation()}
      >
        <h2>Keys</h2>
        <span class="hand">everything works without the mouse</span>
        <dl>
          {keys.map(([k, what]) => (
            <Fragment key={what}>
              <dt>
                {k.map((x) =>
                  x === '–' || x.includes('/') ? (
                    <span key={x}> {x} </span>
                  ) : (
                    <kbd key={x}>{x}</kbd>
                  ),
                )}
              </dt>
              <dd>{what}</dd>
            </Fragment>
          ))}
        </dl>
      </div>
    </div>
  );
}

export function App({ source, info, schema }: Props): JSX.Element {
  const [active, setActive] = useState(() => initialCollection(info));
  const [tab, setTab] = useState<Tab>('docs');
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [bumped, setBumped] = useState<Set<string>>(new Set());
  const [queries, setQueries] = useState<Record<string, QueryState>>({});
  const [drawer, setDrawer] = useState<{ collection: string; id: string | null } | null>(null);
  const [changes, setChanges] = useState<StudioChange[]>([]);
  const [changesError, setChangesError] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const [unseen, setUnseen] = useState(0);
  const [freshSeq, setFreshSeq] = useState(Number.MAX_SAFE_INTEGER);
  const [help, setHelp] = useState(false);
  const [version, setVersion] = useState(0);
  const [, setNow] = useState(Date.now());
  const keysRef = useRef<KeyHandler | null>(null);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const tabRef = useRef(tab);
  tabRef.current = tab;

  const byName = useMemo(() => new Map(info.collections.map((c) => [c.name, c])), [info]);
  const coll: CollectionInfo | undefined = byName.get(active);
  const query = queries[active] ?? initialQuery();
  const setQuery = useCallback(
    (q: QueryState) => setQueries((all) => ({ ...all, [active]: q })),
    [active],
  );

  useEffect(() => {
    history.replaceState(null, '', `#${encodeURIComponent(active)}`);
    document.title = `${active} · ${info.title} · nookdb studio`;
  }, [active, info.title]);

  // Live counts in the sidebar; a changed count bumps.
  useEffect(() => {
    let previous: Record<string, number> | undefined;
    return source.watchCounts((next) => {
      if (previous !== undefined) {
        const changed = new Set(Object.keys(next).filter((k) => next[k] !== previous![k]));
        if (changed.size > 0) setBumped(changed);
      }
      previous = next;
      setCounts(next);
      setVersion((v) => v + 1);
    });
  }, [source]);

  // The change stream, for the whole session.
  useEffect(() => {
    const startedAt = Date.now() - 1000;
    return source.changes(
      (c) => {
        if (pausedRef.current) return;
        setChanges((all) => (all.length >= MAX_CHANGES ? [...all.slice(1), c] : [...all, c]));
        // History from before Studio started is not news.
        if (tabRef.current !== 'changes' && c.at >= startedAt) setUnseen((n) => n + 1);
        setVersion((v) => v + 1);
      },
      (err) => setChangesError(describeError(err)),
    );
  }, [source]);

  // Refresh "3s ago" in the status bar.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(t);
  }, []);

  const selectTab = useCallback(
    (t: Tab) => {
      if (t === 'changes') {
        setUnseen(0);
        setFreshSeq(changes.length === 0 ? 0 : changes[changes.length - 1]!.seq);
      }
      setTab(t);
    },
    [changes],
  );

  const goTo = useCallback((name: string) => {
    setActive(name);
    setDrawer(null);
  }, []);

  const openDoc = useCallback(
    (collection: string, id: string) => setDrawer({ collection, id }),
    [],
  );
  const openRef = useCallback(
    (collection: string, id: string) => {
      if (!byName.has(collection)) return;
      setDrawer({ collection, id });
    },
    [byName],
  );

  const registerKeys = useCallback((h: KeyHandler | null) => {
    keysRef.current = h;
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (typingIn(e.target)) return;
      if (e.key === '?') {
        setHelp((h) => !h);
        e.preventDefault();
        return;
      }
      if (e.key === 'Escape') {
        if (help) setHelp(false);
        else if (drawer !== null) setDrawer(null);
        return;
      }
      if (help) return;
      if (/^[1-4]$/.test(e.key)) {
        selectTab(TABS[Number(e.key) - 1]!.id);
        e.preventDefault();
        return;
      }
      if (e.key === 'J' || e.key === 'K') {
        const names = info.collections.map((c) => c.name);
        const i = names.indexOf(active);
        const next = names[(i + (e.key === 'J' ? 1 : names.length - 1)) % names.length];
        if (next !== undefined) goTo(next);
        e.preventDefault();
        return;
      }
      if (tab === 'docs' && keysRef.current?.(e) === true) e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [help, drawer, tab, active, info, selectTab, goTo]);

  const last = changes[changes.length - 1];
  const drawerColl = drawer === null ? undefined : byName.get(drawer.collection);
  const roHint =
    info.mode === 'offline'
      ? 'start Studio with --write to edit'
      : 'open it with { write: true } to edit';

  return (
    <div class="app">
      <header class="top">
        <div class="brand">
          <Logo />
          <b>nookdb</b>
          <span class="hand">studio</span>
        </div>
        <div class="file" title={info.title}>
          <small>{info.mode === 'offline' ? 'file' : 'app'}</small>
          {info.title}
        </div>
        <div class="chips">
          <span
            class="chip"
            title={
              info.mode === 'offline'
                ? 'opened by the CLI; the file is closed to apps'
                : 'attached to the running app through its host'
            }
          >
            <span class="dot on" />
            {info.mode === 'offline' ? 'offline · file' : 'attached · live'}
          </span>
          <span class="chip" title="where the Changes tab gets its entries">
            {info.changes === 'log' ? 'change log' : 'live queries'}
          </span>
          {info.write ? <span class="chip rw">write</span> : <span class="chip ro">read-only</span>}
          <button class="icon-btn" onClick={() => setHelp(true)} title="Keyboard shortcuts (?)">
            ?
          </button>
        </div>
      </header>

      <div class="body">
        <nav class="side" aria-label="Collections">
          <Label>collections</Label>
          <ul class="colls">
            {info.collections.map((c) => (
              <li key={c.name}>
                <button aria-current={c.name === active} onClick={() => goTo(c.name)}>
                  <span class="name">{c.name}</span>
                  <span class="tags">
                    {c.searchable.length > 0 && (
                      <span class="tag" title="searchable">
                        fts
                      </span>
                    )}
                  </span>
                  <span
                    key={bumped.has(c.name) ? `b${String(version)}` : 'n'}
                    class={`n${bumped.has(c.name) ? ' bump' : ''}`}
                  >
                    {counts[c.name] === undefined ? '·' : num(counts[c.name]!)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <div class="side-note">
            <span class="hand">a development tool</span>
            {info.mode === 'offline' ? (
              <>Studio has the file open: the app cannot open it until you stop Studio.</>
            ) : (
              <>
                Opened next to the app; do not ship it. Guard with <code>!app.isPackaged</code>.
              </>
            )}
          </div>
        </nav>

        <main class="main">
          {coll === undefined ? (
            <div class="view">
              <div class="empty">
                <span class="hand">no collections</span>The schema declares none.
              </div>
            </div>
          ) : (
            <>
              <div class="head">
                <div class="head-row">
                  <h1>{coll.name}</h1>
                  <div class="meta">
                    <span>
                      <b>{counts[coll.name] === undefined ? '…' : num(counts[coll.name]!)}</b>{' '}
                      documents
                    </span>
                    <span>
                      id <b>{coll.idField}</b>
                    </span>
                    <span>
                      <b>{coll.indexes.length}</b> {coll.indexes.length === 1 ? 'index' : 'indexes'}
                    </span>
                  </div>
                </div>
                <div class="tabs" role="tablist">
                  {TABS.map((t, i) => (
                    <button
                      key={t.id}
                      role="tab"
                      aria-selected={tab === t.id}
                      onClick={() => selectTab(t.id)}
                    >
                      <b>0{i + 1}</b>
                      {t.label}
                      {t.id === 'changes' && unseen > 0 && (
                        <span class="badge">{unseen > 99 ? '99+' : unseen}</span>
                      )}
                    </button>
                  ))}
                </div>
              </div>
              {tab === 'docs' && (
                <DocumentsView
                  source={source}
                  coll={coll}
                  query={query}
                  setQuery={setQuery}
                  openDoc={openDoc}
                  openRef={openRef}
                  newDoc={info.write ? () => setDrawer({ collection: coll.name, id: null }) : null}
                  registerKeys={registerKeys}
                  drawerOpen={drawer !== null}
                />
              )}
              {tab === 'explain' && (
                <ExplainView
                  source={source}
                  coll={coll}
                  query={tableQuery(query)}
                  available={info.explain}
                  version={version}
                />
              )}
              {tab === 'schema' && <SchemaView coll={coll} all={info.collections} goTo={goTo} />}
              {tab === 'changes' && (
                <ChangesView
                  changes={changes}
                  feed={info.changes}
                  mode={info.mode}
                  coll={coll}
                  collections={info.collections}
                  freshSeq={freshSeq}
                  paused={paused}
                  setPaused={setPaused}
                  clear={() => setChanges([])}
                  openDoc={openDoc}
                  error={changesError}
                />
              )}
            </>
          )}
        </main>
      </div>

      <footer class="status">
        {last === undefined ? (
          <span class="tick faint">no change yet</span>
        ) : (
          <span class="tick" title={changeSummary(last)}>
            <Op op={last.op} />
            <b>{last.collection}</b>
            <span>{last.id ?? ''}</span>
            <span class="faint">{ago(last.at)}</span>
          </span>
        )}
        <span class="keys">
          <span>
            <kbd>/</kbd>filter
          </span>
          <span>
            <kbd>j</kbd>
            <kbd>k</kbd>rows
          </span>
          <span>
            <kbd>1-4</kbd>tabs
          </span>
          <span>
            <kbd>?</kbd>keys
          </span>
        </span>
      </footer>

      {drawer !== null && drawerColl !== undefined && (
        <DocDrawer
          key={`${drawer.collection}/${drawer.id ?? 'new'}`}
          source={source}
          schema={schema}
          coll={drawerColl}
          id={drawer.id}
          write={info.write}
          roHint={roHint}
          onClose={() => setDrawer(null)}
          onSaved={(id) => setDrawer({ collection: drawer.collection, id })}
          openRef={openRef}
        />
      )}
      {help && <Help onClose={() => setHelp(false)} />}
    </div>
  );
}
