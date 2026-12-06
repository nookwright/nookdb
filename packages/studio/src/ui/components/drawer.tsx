import type { JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { SchemaShape } from 'nookdb/schema';
import { describeError } from '../../source/errors.js';
import type { CollectionInfo, Doc, StudioSource } from '../../source/types.js';
import { newDocTemplate, validateText, type Issue } from '../util.js';
import { Label } from './bits.js';

interface Props {
  source: StudioSource;
  schema: SchemaShape;
  coll: CollectionInfo;
  /** The document id, or `null` for a new document. */
  id: string | null;
  write: boolean;
  /** How to get write access, shown when read-only. */
  roHint: string;
  onClose: () => void;
  onSaved: (id: string) => void;
  openRef: (collection: string, id: string) => void;
}

/** The document as JSON, its fields in schema order (stored documents come back sorted). */
function prettyIn(coll: CollectionInfo, doc: Doc): string {
  const ordered: Doc = {};
  for (const f of coll.fields) if (Object.hasOwn(doc, f.name)) ordered[f.name] = doc[f.name];
  for (const k of Object.keys(doc)) if (!Object.hasOwn(ordered, k)) ordered[k] = doc[k];
  return JSON.stringify(ordered, null, 2);
}

export function DocDrawer({
  source,
  schema,
  coll,
  id,
  write,
  roHint,
  onClose,
  onSaved,
  openRef,
}: Props): JSX.Element {
  const [stored, setStored] = useState<Doc | null | undefined>(undefined);
  const [text, setText] = useState('');
  const [issues, setIssues] = useState<Issue[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [armed, setArmed] = useState(false);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const isNew = id === null;
  const pretty = (doc: Doc): string => prettyIn(coll, doc);

  useEffect(() => {
    let live = true;
    setError(null);
    setArmed(false);
    if (id === null) {
      setStored(null);
      setText(pretty(newDocTemplate(coll)));
      return;
    }
    setStored(undefined);
    source
      .get(coll.name, id)
      .then((doc) => {
        if (!live) return;
        setStored(doc);
        setText(doc === null ? '' : pretty(doc));
      })
      .catch((err: unknown) => {
        if (live) setError(describeError(err));
      });
    return () => {
      live = false;
    };
  }, [source, coll, id]);

  useEffect(() => {
    if (!write || text === '') {
      setIssues(null);
      return;
    }
    let live = true;
    const t = setTimeout(() => {
      void validateText(text, schema, coll.name).then((r) => {
        if (live) setIssues(r.issues);
      });
    }, 120);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [text, schema, coll.name, write]);

  useEffect(() => {
    if (write) areaRef.current?.focus();
  }, [write, stored]);

  const dirty = stored !== undefined && (stored === null ? true : text !== pretty(stored));
  const valid = issues !== null && issues.length === 0;

  const save = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const { doc, issues: found } = await validateText(text, schema, coll.name);
      if (doc === null || found.length > 0) {
        setIssues(found);
        return;
      }
      const result = isNew
        ? await source.insert(coll.name, doc)
        : await source.update(coll.name, id, doc);
      setStored(result);
      setText(pretty(result));
      onSaved(String(result[coll.idField]));
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (): Promise<void> => {
    if (id === null) return;
    if (!armed) {
      setArmed(true);
      return;
    }
    setBusy(true);
    try {
      await source.remove(coll.name, id);
      onClose();
    } catch (err) {
      setError(describeError(err));
      setArmed(false);
    } finally {
      setBusy(false);
    }
  };

  const refs = coll.fields.filter(
    (f) => f.ref !== undefined && typeof stored?.[f.name] === 'string',
  );

  return (
    <aside
      class="drawer"
      aria-label="Document"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          onClose();
        } else if (e.key === 's' && (e.ctrlKey || e.metaKey) && write) {
          e.preventDefault();
          if (valid && dirty && !busy) void save();
        }
      }}
    >
      <header>
        <Label>{isNew ? `new document · ${coll.name}` : `${coll.name} · ${coll.idField}`}</Label>
        <h2>{isNew ? 'untitled' : id}</h2>
        <button class="icon-btn close" onClick={onClose} title="Close (Esc)">
          ✕
        </button>
        {refs.length > 0 && (
          <div class="refs">
            {refs.map((f) => (
              <span key={f.name}>
                {f.ref!.as} →{' '}
                <button onClick={() => openRef(f.ref!.collection, String(stored![f.name]))}>
                  {f.ref!.collection} {String(stored![f.name])}
                </button>
              </span>
            ))}
          </div>
        )}
      </header>
      <div class="editor">
        {stored === null && !isNew ? (
          <div class="err">This document no longer exists.</div>
        ) : (
          <textarea
            ref={areaRef}
            value={stored === undefined ? 'loading…' : text}
            readOnly={!write || stored === undefined}
            spellcheck={false}
            aria-label="Document JSON"
            onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
            onKeyDown={(e) => {
              if (e.key === 'Tab' && write) {
                e.preventDefault();
                const el = e.target as HTMLTextAreaElement;
                const { selectionStart: a, selectionEnd: b } = el;
                el.setRangeText('  ', a, b, 'end');
                setText(el.value);
              }
            }}
          />
        )}
        {write && issues !== null && (
          <ul class="issues" aria-live="polite">
            {issues.length === 0 ? (
              <li class="ok">valid against the schema</li>
            ) : (
              issues.map((i, n) => (
                <li key={n}>
                  <code>{i.path}</code>
                  <span>{i.message}</span>
                </li>
              ))
            )}
          </ul>
        )}
        {error !== null && <div class="err">{error}</div>}
      </div>
      <footer>
        {write ? (
          <>
            <button
              class="btn"
              disabled={!valid || !dirty || busy}
              onClick={() => void save()}
              title="Save (Ctrl+S)"
            >
              {isNew ? 'Insert' : 'Save'}
            </button>
            {!isNew && (
              <button
                class={`btn danger${armed ? ' armed' : ''}`}
                disabled={busy}
                onClick={() => void remove()}
              >
                {armed ? 'Click again to delete' : 'Delete'}
              </button>
            )}
            <span class="spacer" />
            {dirty && !isNew && (
              <button class="btn ghost sm" onClick={() => stored && setText(pretty(stored))}>
                Revert
              </button>
            )}
          </>
        ) : (
          <span class="ro-note">read-only · {roHint}</span>
        )}
      </footer>
    </aside>
  );
}
