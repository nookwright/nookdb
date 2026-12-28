import React from 'react';

interface Note {
  id: string;
  title: string;
  updatedAt: string;
}

export function NoteList(props: {
  notes: Note[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onNew: () => void;
}) {
  const { notes, selectedId, onSelect, onNew } = props;
  return (
    <div className="notes">
      <header className="notes-header">
        <h1>Notes</h1>
        <button className="new-note" onClick={onNew}>
          + New
        </button>
      </header>
      <ul>
        {notes.map((n) => (
          <li key={n.id}>
            <button
              className="note"
              aria-current={n.id === selectedId}
              onClick={() => {
                onSelect(n.id);
              }}
            >
              <span className="note-title">{n.title.length > 0 ? n.title : '(untitled)'}</span>
              <time dateTime={n.updatedAt}>{new Date(n.updatedAt).toLocaleString()}</time>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
