import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import type { ChangeFeed, CollectionInfo, Doc, StudioChange } from '../../source/types.js';
import { changeSummary, clock, diffFields } from '../util.js';
import { Op } from './bits.js';

function Json({ doc, changed }: { doc: Doc | null; changed: Set<string> }) {
  if (doc === null) return <pre class="code faint">null</pre>;
  const keys = Object.keys(doc);
  return (
    <pre class="code">
      {'{\n'}
      {keys.map((k, i) => (
        <span key={k} class={changed.has(k) ? 'chg' : ''}>
          {`  ${JSON.stringify(k)}: ${JSON.stringify(doc[k])}${i < keys.length - 1 ? ',' : ''}\n`}
        </span>
      ))}
      {'}'}
    </pre>
  );
}

interface Props {
  changes: StudioChange[];
  feed: ChangeFeed;
  mode: 'offline' | 'electron';
  coll: CollectionInfo;
  collections: CollectionInfo[];
  freshSeq: number;
  paused: boolean;
  setPaused: (p: boolean) => void;
  clear: () => void;
  openDoc: (collection: string, id: string) => void;
  error: string | null;
}

export function ChangesView({
  changes,
  feed,
  mode,
  coll,
  collections,
  freshSeq,
  paused,
  setPaused,
  clear,
  openDoc,
  error,
}: Props): JSX.Element {
  const [scope, setScope] = useState<'all' | 'this'>('all');
  const [open, setOpen] = useState<string | null>(null);
  const idFields = new Map(collections.map((c) => [c.name, c.idField]));
  const shown = (scope === 'all' ? changes : changes.filter((c) => c.collection === coll.name))
    .slice()
    .reverse();

  return (
    <div class="view">
      <div class="feedbar">
        <div class="seg" role="group" aria-label="Scope">
          <button aria-pressed={scope === 'all'} onClick={() => setScope('all')}>
            all collections
          </button>
          <button aria-pressed={scope === 'this'} onClick={() => setScope('this')}>
            {coll.name}
          </button>
        </div>
        <button class="btn ghost sm" onClick={() => setPaused(!paused)}>
          {paused ? '▶ resume' : '❚❚ pause'}
        </button>
        <button class="btn ghost sm" onClick={clear}>
          clear
        </button>
        <span class="src">
          {feed === 'log' ? (
            <>
              from the <b>change log</b> · history included
            </>
          ) : (
            <>
              <span class="hand">from live queries</span> · open the database with{' '}
              <code>changeLog: true</code>
              {mode === 'offline' ? ' (or pass --change-log)' : ''} for history
            </>
          )}
        </span>
      </div>
      {error !== null && (
        <div class="err" style={{ marginBottom: '12px' }}>
          {error}
        </div>
      )}
      {shown.length === 0 ? (
        <div class="feed">
          <div class="empty">
            <span class="hand">waiting for a change…</span>
            Write to the database from the app and it shows up here.
          </div>
        </div>
      ) : (
        <ul class="feed">
          {shown.map((c) => {
            const key = `${String(c.seq)}:${String(c.at)}`;
            const changed = new Set(diffFields(c.before, c.after).map((d) => d.field));
            return (
              <li key={key} class={c.seq > freshSeq ? 'new' : ''}>
                <button
                  class="entry"
                  onClick={() => setOpen(open === key ? null : key)}
                  aria-expanded={open === key}
                >
                  <time>{clock(c.at)}</time>
                  <span>
                    <Op op={c.op} />
                  </span>
                  <span class="coll">{c.collection}</span>
                  <span class="eid">{c.id ?? '—'}</span>
                  <span class="sum">{changeSummary(c, idFields.get(c.collection))}</span>
                </button>
                {open === key && (
                  <div class="detail">
                    <div>
                      <h4>before</h4>
                      <Json doc={c.before} changed={changed} />
                    </div>
                    <div>
                      <h4>
                        after
                        {c.after !== null && c.id !== null && (
                          <>
                            {' · '}
                            <a
                              href="#"
                              onClick={(e) => {
                                e.preventDefault();
                                openDoc(c.collection, c.id!);
                              }}
                            >
                              open
                            </a>
                          </>
                        )}
                      </h4>
                      <Json doc={c.after} changed={changed} />
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
