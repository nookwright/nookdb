import React from 'react';

interface Note {
  id: string;
  title: string;
  body: string;
  updatedAt: string;
}

export function NoteEditor(props: {
  note: Note;
  onChange: (patch: Partial<Note>) => void;
  onDelete: () => void | Promise<void>;
}) {
  const { note, onChange, onDelete } = props;

  return (
    <div className="editor">
      <div className="editor-header">
        <input
          className="title"
          aria-label="Title"
          value={note.title}
          onChange={(e) => {
            onChange({ title: e.target.value });
          }}
        />
        <button
          className="delete"
          onClick={() => {
            void onDelete();
          }}
        >
          Delete
        </button>
      </div>
      <textarea
        aria-label="Note"
        placeholder="Write something. The other window updates as you type."
        value={note.body}
        onChange={(e) => {
          onChange({ body: e.target.value });
        }}
      />
    </div>
  );
}
