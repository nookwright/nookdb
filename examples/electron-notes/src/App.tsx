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
    <main
      style={{
        display: 'grid',
        gridTemplateColumns: '240px 1fr',
        height: '100vh',
        fontFamily: 'ui-sans-serif, system-ui',
      }}
    >
      <aside style={{ borderRight: '1px solid #ddd', overflow: 'auto' }}>
        <input
          type="search"
          placeholder='Search notes (try nook* or "exact phrase")'
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
          }}
          style={{
            width: '100%',
            boxSizing: 'border-box',
            padding: '8px 12px',
            border: 0,
            borderBottom: '1px solid #ddd',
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
      </aside>
      <section style={{ padding: 16, overflow: 'auto' }}>
        {selected === null ? (
          <p style={{ color: '#888' }}>No note selected. Create one from the sidebar.</p>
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
