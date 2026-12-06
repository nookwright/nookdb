import type { SchemaShape } from 'nookdb/schema';
import type { CollectionInfo, Doc, FieldInfo, StudioChange } from '../source/types.js';

/** `14:02:09` for a timestamp in ms. */
export function clock(ms: number): string {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
}

/** `3s ago`, `5m ago`, ... */
export function ago(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 5) return 'just now';
  if (s < 60) return `${String(s)}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${String(m)}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${String(h)}h ago`;
  return `${String(Math.round(h / 24))}d ago`;
}

/** `1 204` with thin grouping, the way the landing prints numbers. */
export function num(n: number): string {
  return n.toLocaleString('en-US').replace(/,/g, ' ');
}

/** A short, one-line JSON preview of a value. */
export function preview(value: unknown, max = 60): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text === undefined) return '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** `2026-12-06 14:02` (local time) for an ISO date string; the string itself if not a date. */
export function shortDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${String(d.getFullYear())}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** The fields that differ between two documents, with their values. */
export function diffFields(
  before: Doc | null,
  after: Doc | null,
): { field: string; from: unknown; to: unknown }[] {
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  const out: { field: string; from: unknown; to: unknown }[] = [];
  for (const k of keys) {
    const from = before?.[k];
    const to = after?.[k];
    if (JSON.stringify(from) !== JSON.stringify(to)) out.push({ field: k, from, to });
  }
  return out;
}

/** One line describing a change: `name: "Ada" → "Ada L."`. */
export function changeSummary(c: StudioChange, idField?: string): string {
  if (c.op === 'count') return `${String(c.previous ?? '?')} → ${String(c.count ?? '?')} documents`;
  if (c.op === 'reset') return 'restored: every document may have changed';
  if (c.op === 'insert') return preview(c.after, 90);
  if (c.op === 'delete') return preview(c.before, 90);
  const diffs = diffFields(c.before, c.after).filter((d) => d.field !== idField);
  if (diffs.length === 0) return 'no field changed';
  return diffs
    .slice(0, 3)
    .map((d) => `${d.field}: ${preview(d.from, 24)} → ${preview(d.to, 24)}`)
    .join('  ·  ')
    .concat(diffs.length > 3 ? `  · +${String(diffs.length - 3)}` : '');
}

/** The id of a document, as a string. */
export function idOf(doc: Doc, coll: CollectionInfo): string {
  return String(doc[coll.idField]);
}

function templateValue(f: FieldInfo): unknown {
  if (f.nullable) return null;
  switch (f.type) {
    case 'number':
      return 0;
    case 'boolean':
      return false;
    case 'enum':
      return f.variants?.[0] ?? '';
    case 'date':
      return new Date().toISOString();
    case 'array':
      return [];
    default:
      return '';
  }
}

/** A new document with every required field set to a placeholder of its type. */
export function newDocTemplate(coll: CollectionInfo): Doc {
  const doc: Doc = {};
  for (const f of coll.fields) {
    if (f.type === 'id' || f.timestamp !== undefined || f.optional) continue;
    doc[f.name] = templateValue(f);
  }
  return doc;
}

/** A validation issue for the document editor. */
export interface Issue {
  path: string;
  message: string;
}

interface Standard {
  '~standard': {
    validate(
      value: unknown,
    ):
      | { issues?: readonly { message: string; path?: readonly unknown[] }[] }
      | Promise<{ issues?: readonly { message: string; path?: readonly unknown[] }[] }>;
  };
}

function pathText(path: readonly unknown[] | undefined): string {
  if (path === undefined || path.length === 0) return '(document)';
  return path
    .map((seg) =>
      typeof seg === 'object' && seg !== null && 'key' in seg ? (seg as { key: unknown }).key : seg,
    )
    .map((k) => (typeof k === 'number' ? `[${String(k)}]` : String(k)))
    .join('.')
    .replace(/\.\[/g, '[');
}

/**
 * Checks the editor text: valid JSON, an object, and a valid document of
 * the collection by its Standard Schema validator (the rules the core
 * applies on write).
 */
export async function validateText(
  text: string,
  schema: SchemaShape,
  collection: string,
): Promise<{ doc: Doc | null; issues: Issue[] }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return {
      doc: null,
      issues: [{ path: '(json)', message: err instanceof Error ? err.message : String(err) }],
    };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { doc: null, issues: [{ path: '(json)', message: 'a document is a JSON object' }] };
  }
  const builder = (schema as unknown as Record<string, Standard | undefined>)[collection];
  if (builder === undefined) return { doc: parsed as Doc, issues: [] };
  const result = await builder['~standard'].validate(parsed);
  const issues = (result.issues ?? []).map((i) => ({ path: pathText(i.path), message: i.message }));
  return { doc: parsed as Doc, issues };
}

/** `true` when the keyboard event comes from a text field. */
export function typingIn(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
}
