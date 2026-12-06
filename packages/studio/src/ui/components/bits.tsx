import type { ComponentChildren, JSX } from 'preact';
import type { FieldInfo, StudioChange } from '../../source/types.js';
import { preview, shortDate } from '../util.js';

/** The nookdb mark: a wall plan with a nook. */
export function Logo(): JSX.Element {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path
        d="M3 3H21V21H15V17A3 3 0 0 0 9 17V21H3Z"
        fill="none"
        stroke="currentColor"
        stroke-width="2.4"
      />
    </svg>
  );
}

/** A hand-drawn pencil ring around its parent, drawn in once. */
export function Ring(): JSX.Element {
  return (
    <svg class="ring" viewBox="0 0 200 60" preserveAspectRatio="none" aria-hidden="true">
      <path d="M14,33 C9,15 58,5 104,6 C152,7 193,15 190,32 C187,50 138,57 94,55 C50,53 13,49 12,35 C11,24 26,17 40,13" />
    </svg>
  );
}

/** A section label with a ruled line, like the landing's. */
export function Label({ n, children }: { n?: string; children: ComponentChildren }): JSX.Element {
  return (
    <p class="label">
      {n !== undefined && <b>{n}</b>}
      {children}
    </p>
  );
}

/** The op stamp of a change. */
export function Op({ op }: { op: StudioChange['op'] }): JSX.Element {
  return <span class={`op ${op}`}>{op}</span>;
}

/** A table cell value, rendered by its field type. */
export function Value({
  value,
  field,
  onRef,
}: {
  value: unknown;
  field: FieldInfo | undefined;
  onRef?: (collection: string, id: string) => void;
}): JSX.Element {
  if (value === undefined) return <span class="v-missing">—</span>;
  if (value === null) return <span class="v-null">null</span>;
  if (typeof value === 'boolean')
    return <span class={value ? 'v-true' : 'v-false'}>{value ? '✓ true' : '✗ false'}</span>;
  if (Array.isArray(value)) {
    return (
      <span class="v-arr" title={JSON.stringify(value)}>
        <b>[{value.length}]</b>
        {preview(value.map((v) => (typeof v === 'string' ? v : JSON.stringify(v))).join(', '), 48)}
      </span>
    );
  }
  if (field?.ref !== undefined && typeof value === 'string' && onRef !== undefined) {
    const target = field.ref.collection;
    return (
      <a
        class="v-ref"
        href="#"
        title={`open ${target} ${value}`}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onRef(target, value);
        }}
      >
        {value}
      </a>
    );
  }
  // eslint-disable-next-line @typescript-eslint/no-base-to-string -- enum values are strings
  if (field?.type === 'enum') return <span class="v-enum">{String(value)}</span>;
  if (field?.type === 'attachment' && typeof value === 'object' && !Array.isArray(value)) {
    // The document holds the file's metadata; the content stays in the database.
    const meta = value as { name?: unknown; mime?: unknown; size?: unknown };
    const name = typeof meta.name === 'string' && meta.name !== '' ? meta.name : '(unnamed)';
    const size = typeof meta.size === 'number' ? `${String(meta.size)} B` : '';
    return (
      <span class="v-attachment" title={JSON.stringify(value)}>
        {[name, typeof meta.mime === 'string' ? meta.mime : '', size]
          .filter((p) => p !== '')
          .join(' · ')}
      </span>
    );
  }
  if (field?.type === 'date' && typeof value === 'string')
    return <span title={value}>{shortDate(value)}</span>;
  if (typeof value === 'object')
    return <span title={JSON.stringify(value)}>{preview(value, 60)}</span>;
  // eslint-disable-next-line @typescript-eslint/no-base-to-string -- objects are handled above
  const text = String(value);
  return <span title={text.length > 40 ? text : undefined}>{text}</span>;
}
