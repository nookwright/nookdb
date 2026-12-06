import type { JSX } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { describeError } from '../../source/errors.js';
import { parseFilter } from '../../source/filter.js';
import type {
  CollectionInfo,
  Doc,
  SortKey,
  StudioSource,
  TablePage,
  TableQuery,
} from '../../source/types.js';
import { idOf, num } from '../util.js';
import { Value } from './bits.js';

/** The table state of one collection, kept while switching collections. */
export interface QueryState {
  filterText: string;
  filter: Doc;
  searchText: string;
  search: string;
  sort: SortKey[];
  offset: number;
  limit: number;
}

export const initialQuery = (): QueryState => ({
  filterText: '',
  filter: {},
  searchText: '',
  search: '',
  sort: [],
  offset: 0,
  limit: 50,
});

/** The table query a state runs. */
export function tableQuery(q: QueryState): TableQuery {
  const out: TableQuery = { filter: q.filter, limit: q.limit, offset: q.offset };
  if (q.search.trim() !== '') out.search = q.search;
  else if (q.sort.length > 0) out.sort = q.sort;
  return out;
}

export type KeyHandler = (e: KeyboardEvent) => boolean;

interface Props {
  source: StudioSource;
  coll: CollectionInfo;
  query: QueryState;
  setQuery: (q: QueryState) => void;
  openDoc: (collection: string, id: string) => void;
  openRef: (collection: string, id: string) => void;
  newDoc: (() => void) | null;
  registerKeys: (handler: KeyHandler | null) => void;
  drawerOpen: boolean;
}

const PAGE_SIZES = [25, 50, 100, 200];

function leadsIndex(coll: CollectionInfo, field: string): boolean {
  return field === coll.idField || coll.indexes.some((ix) => ix.fields[0] === field);
}

export function DocumentsView({
  source,
  coll,
  query,
  setQuery,
  openDoc,
  openRef,
  newDoc,
  registerKeys,
  drawerOpen,
}: Props): JSX.Element {
  const [page, setPage] = useState<TablePage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filterText, setFilterText] = useState(query.filterText);
  const [searchText, setSearchText] = useState(query.searchText);
  const [sel, setSel] = useState(-1);
  const [flash, setFlash] = useState<{ ids: Set<string>; tick: number }>({
    ids: new Set(),
    tick: 0,
  });
  const filterRef = useRef<HTMLInputElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const tbodyRef = useRef<HTMLTableSectionElement>(null);
  const seen = useRef<Map<string, string>>(new Map());
  const req = useRef(0);

  const tq = useMemo(() => tableQuery(query), [query]);
  const key = JSON.stringify([coll.name, tq]);
  const filterCheck = useMemo(() => parseFilter(filterText, coll), [filterText, coll]);
  const searching = tq.search !== undefined;

  useEffect(() => {
    setFilterText(query.filterText);
    setSearchText(query.searchText);
    setSel(-1);
    seen.current = new Map();
    setPage(null);
    // A new collection or query: start from its own state.
  }, [coll.name]);

  const load = useCallback(
    async (fromWatch: boolean) => {
      const id = ++req.current;
      try {
        const p = await source.find(coll.name, tq);
        if (id !== req.current) return;
        const next = new Map<string, string>();
        const changed = new Set<string>();
        for (const row of p.rows) {
          const rid = idOf(row, coll);
          const json = JSON.stringify(row);
          next.set(rid, json);
          if (fromWatch && seen.current.get(rid) !== json) changed.add(rid);
        }
        seen.current = next;
        if (changed.size > 0) setFlash((f) => ({ ids: changed, tick: f.tick + 1 }));
        setPage(p);
        setError(null);
      } catch (err) {
        if (id === req.current) setError(describeError(err));
      }
    },
    // `key` stands for the query.
    [source, key],
  );

  useEffect(() => {
    void load(false);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = source.watch(coll.name, tq, () => {
      clearTimeout(timer);
      timer = setTimeout(() => void load(true), 40);
    });
    return () => {
      clearTimeout(timer);
      stop();
    };
  }, [load]);

  const rows = page?.rows ?? [];
  const columns = useMemo(() => {
    const id = coll.fields.find((f) => f.name === coll.idField);
    return [
      ...(id === undefined ? [] : [id]),
      ...coll.fields.filter((f) => f.name !== coll.idField),
    ];
  }, [coll]);

  const apply = (patch: Partial<QueryState>): void => setQuery({ ...query, offset: 0, ...patch });
  const applyFilter = (): void => {
    if (filterCheck.ok) apply({ filterText, filter: filterCheck.filter });
  };
  const applySearch = (): void => apply({ searchText, search: searchText.trim() });
  const toggleSort = (field: string, add: boolean): void => {
    const current = query.sort.find(([f]) => f === field);
    const others = add ? query.sort.filter(([f]) => f !== field) : [];
    let next: SortKey[];
    if (current === undefined) next = [...others, [field, 'asc']];
    else if (current[1] === 'asc') next = [...others, [field, 'desc']];
    else next = others;
    apply({ sort: next });
  };
  const goPage = (delta: number): void => {
    const offset = Math.max(0, query.offset + delta * query.limit);
    if (delta > 0 && page !== null && !page.more) return;
    if (offset !== query.offset) setQuery({ ...query, offset });
  };

  // Keyboard: rows, pages, focus.
  const handlerRef = useRef<KeyHandler | null>(null);
  handlerRef.current = (e: KeyboardEvent): boolean => {
    if (drawerOpen) return false;
    switch (e.key) {
      case '/':
        filterRef.current?.focus();
        filterRef.current?.select();
        return true;
      case 's':
        if (searchRef.current === null) return false;
        searchRef.current.focus();
        searchRef.current.select();
        return true;
      case 'j':
      case 'ArrowDown':
        setSel((s) => Math.min(rows.length - 1, s + 1));
        return true;
      case 'k':
      case 'ArrowUp':
        setSel((s) => Math.max(0, s - 1));
        return true;
      case 'Enter': {
        const row = rows[sel];
        if (row === undefined) return false;
        openDoc(coll.name, idOf(row, coll));
        return true;
      }
      case ']':
        goPage(1);
        return true;
      case '[':
        goPage(-1);
        return true;
      case 'n':
        if (newDoc === null) return false;
        newDoc();
        return true;
      default:
        return false;
    }
  };
  useEffect(() => {
    registerKeys((e) => handlerRef.current?.(e) ?? false);
    return () => registerKeys(null);
  }, [registerKeys]);

  useEffect(() => {
    const tr = tbodyRef.current?.children[sel] as HTMLElement | undefined;
    tr?.scrollIntoView({ block: 'nearest' });
  }, [sel]);

  const from = page === null || rows.length === 0 ? 0 : query.offset + 1;
  const to = query.offset + rows.length;
  const filterDirty = filterText.trim() !== query.filterText.trim();

  return (
    <div class="view docs">
      <div class="toolbar">
        <label class={`field grow${filterCheck.ok ? '' : ' bad'}`}>
          <span>filter</span>
          <input
            ref={filterRef}
            value={filterText}
            spellcheck={false}
            placeholder='{ "role": "admin", "age": { "$gte": 18 } }'
            onInput={(e) => setFilterText((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                applyFilter();
              } else if (e.key === 'Escape') {
                (e.target as HTMLInputElement).blur();
              }
            }}
          />
          <kbd>/</kbd>
        </label>
        {coll.searchable.length > 0 && (
          <label class="field" style={{ width: '30%' }}>
            <span>search</span>
            <input
              ref={searchRef}
              value={searchText}
              spellcheck={false}
              placeholder={`${coll.searchable.join(', ')}…`}
              onInput={(e) => setSearchText((e.target as HTMLInputElement).value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  applySearch();
                } else if (e.key === 'Escape') {
                  setSearchText('');
                  apply({ searchText: '', search: '' });
                  (e.target as HTMLInputElement).blur();
                }
              }}
            />
            <kbd>s</kbd>
          </label>
        )}
        <button
          class="btn"
          disabled={!filterCheck.ok}
          onClick={() => {
            applyFilter();
            if (coll.searchable.length > 0) applySearch();
          }}
        >
          Run
        </button>
        {(query.filterText !== '' || query.search !== '' || query.sort.length > 0) && (
          <button
            class="btn ghost"
            onClick={() => {
              setFilterText('');
              setSearchText('');
              setQuery(initialQuery());
            }}
          >
            Clear
          </button>
        )}
        {newDoc !== null && (
          <button class="btn ghost" onClick={newDoc} title="New document (n)">
            + New
          </button>
        )}
      </div>

      <div class="hint-line">
        {!filterCheck.ok ? (
          <span class="hand">{filterCheck.error}</span>
        ) : error !== null ? (
          <span class="hand">{error}</span>
        ) : filterDirty ? (
          <span class="muted">
            <kbd>Enter</kbd> to run this filter
          </span>
        ) : searching ? (
          <span class="muted">
            ranked by relevance for <code>{tq.search}</code>
            {query.filterText !== '' && <> · filtered</>}
          </span>
        ) : (
          <span class="faint">
            {
              'operators: $ne $in $nin $exists $gt $gte $lt $lte $startsWith $contains $all · $or / $and'
            }
          </span>
        )}
      </div>

      <div class="table-wrap">
        <table class="grid">
          <thead>
            <tr>
              {searching && (
                <th>
                  <button disabled>score</button>
                </th>
              )}
              {columns.map((f) => {
                const s = query.sort.find(([name]) => name === f.name);
                return (
                  <th key={f.name} class={s === undefined ? '' : 'sorted'}>
                    <button
                      disabled={searching}
                      title={searching ? 'search results are ranked' : 'sort (shift: add a key)'}
                      onClick={(e) => toggleSort(f.name, e.shiftKey)}
                    >
                      {f.name}
                      <small>
                        {f.type === 'array'
                          ? `${f.items ?? ''}`
                          : f.type === 'ref'
                            ? `→${f.ref?.collection ?? ''}`
                            : f.type}
                      </small>
                      {leadsIndex(coll, f.name) && (
                        <span class="ix" title="indexed">
                          ⌗
                        </span>
                      )}
                      {s !== undefined && <span class="sort">{s[1] === 'asc' ? '↑' : '↓'}</span>}
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody ref={tbodyRef}>
            {rows.map((row, i) => {
              const rid = idOf(row, coll);
              const flashed = flash.ids.has(rid);
              return (
                <tr
                  key={flashed ? `${rid}~${String(flash.tick)}` : rid}
                  class={`${i === sel ? 'sel' : ''}${flashed ? ' flash' : ''}`}
                  onClick={() => {
                    setSel(i);
                    openDoc(coll.name, rid);
                  }}
                >
                  {searching && <td class="num score">{page?.scores?.[i]?.toFixed(2)}</td>}
                  {columns.map((f) => (
                    <td
                      key={f.name}
                      class={f.name === coll.idField ? 'id' : f.type === 'number' ? 'num' : ''}
                    >
                      <Value value={row[f.name]} field={f} onRef={openRef} />
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
        {page !== null && rows.length === 0 && (
          <div class="empty">
            <span class="hand">{query.offset > 0 ? 'past the last page' : 'nothing here'}</span>
            {query.filterText !== '' || searching
              ? 'No document matches.'
              : 'This collection is empty.'}
          </div>
        )}
        {page === null && error === null && <div class="empty">Loading…</div>}
      </div>

      <div class="pager">
        <span>
          {rows.length === 0 ? (
            '0 documents'
          ) : (
            <>
              <b>
                {num(from)}–{num(to)}
              </b>
              {page?.total !== null && page?.total !== undefined ? (
                <>
                  {' '}
                  of <b>{num(page.total)}</b>
                </>
              ) : page?.more ? (
                ' · more'
              ) : (
                ''
              )}
            </>
          )}
        </span>
        <span class="spacer" />
        <label>
          per page{' '}
          <select
            value={query.limit}
            onChange={(e) => apply({ limit: Number((e.target as HTMLSelectElement).value) })}
          >
            {PAGE_SIZES.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </label>
        <button
          class="btn ghost sm"
          disabled={query.offset === 0}
          onClick={() => goPage(-1)}
          title="Previous page ([)"
        >
          ← prev
        </button>
        <button
          class="btn ghost sm"
          disabled={!page?.more}
          onClick={() => goPage(1)}
          title="Next page (])"
        >
          next →
        </button>
      </div>
    </div>
  );
}
