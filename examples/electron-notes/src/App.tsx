import React, { useMemo, useState } from 'react';
import { useLive } from '@nookdb/react';
import type { RemoteDatabase } from '@nookdb/electron/renderer';
import type { schema } from './schema.js';
import { NoteList } from './components/NoteList.js';
import { NoteEditor } from './components/NoteEditor.js';

type DB = RemoteDatabase<typeof schema>;
type Note = (typeof schema)['notes']['$type'];

export function App({ db }: { db: DB }) {
  const notes = useLive(() => db.notes.live(), [db]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  // Full-text search over title, body and tags, best match first. An empty
  // query matches nothing, so the sidebar falls back to every note.
  const hits = useLive(() => db.notes.liveSearch(query, { limit: 50 }), [db, query]);
  const searching = query.trim().length > 0;

  const sorted = useMemo(
    () =>
      searching
        ? hits.map((h) => h.doc)
        : notes.slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [searching, hits, notes],
  );

  const selected = sorted.find((n) => n.id === selectedId) ?? sorted[0] ?? null;

  async function updateNote(n: Note, patch: Partial<Note>): Promise<void> {
    await db.notes.update({ id: n.id }, { ...patch, updatedAt: new Date().toISOString() });
  }

  return (
    <main className="app">
      <aside className="sidebar">
        <input
          type="search"
          className="search"
          aria-label="Search notes"
          placeholder="Search notes"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
          }}
        />
        <NoteList
          notes={sorted}
          selectedId={selected?.id ?? null}
          onSelect={setSelectedId}
          onNew={async () => {
            await db.notes.insert({ title: 'Untitled' });
          }}
        />
        <LaunchHistory db={db} />
      </aside>
      <section className="content">
        {selected === null ? (
          <p className="empty">
            {searching ? 'No matching notes.' : 'No note selected. Create one from the sidebar.'}
          </p>
        ) : (
          <NoteEditor
            key={selected.id}
            note={selected}
            onChange={(patch) => {
              void updateNote(selected, patch);
            }}
            onDelete={async () => {
              await db.notes.delete({ id: selected.id });
              setSelectedId(null);
            }}
          />
        )}
      </section>
    </main>
  );
}

function LaunchHistory({ db }: { db: DB }) {
  const [latest] = useLive(
    () => db.launches.live({}, { sort: { openedAt: 'desc' }, limit: 1 }),
    [db],
  );
  const count = useLive(() => db.launches.liveCount(), [db]);
  if (!latest) return null;
  return (
    <footer className="launches">
      Version {latest.version}, opened {count} {count === 1 ? 'time' : 'times'}
    </footer>
  );
}
