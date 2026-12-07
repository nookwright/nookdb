// /llms-full.txt — the entire documentation concatenated into one plain-text
// markdown file, so a developer can paste it straight into their AI assistant
// (or point the assistant at this URL) and have full, correct context for
// building with nookdb. Generated from the docs content collection.

import type { APIRoute } from 'astro';
import { getCollection, type CollectionEntry } from 'astro:content';

type Doc = CollectionEntry<'docs'>;

// Sidebar order (astro.config.mjs) so the file reads top-to-bottom like the docs.
const ORDER = [
  'quick-start',
  'guides/upgrading-to-2',
  'guides/migrating-from-sehawq-v5',
  'guides/schema-dsl',
  'guides/standard-schema',
  'guides/migrations',
  'guides/backup-restore',
  'guides/testing',
  'guides/queries',
  'guides/reactive-live',
  'guides/vue',
  'guides/svelte',
  'guides/solid',
  'guides/electron-bridge',
  'guides/tauri',
  'guides/relations',
  'guides/aggregations',
  'guides/full-text-search',
  'guides/change-log-undo',
  'guides/attachments',
  'guides/encryption',
  'guides/cli',
  'guides/studio',
  'guides/mcp',
  'reference/api',
  'reference/errors',
  'reference/nbkp-format',
  'architecture/overview',
  'architecture/storage',
  'architecture/reactivity',
  'architecture/processes',
  'compare/rxdb',
  'compare/dexie',
  'compare/better-sqlite3',
  'compare/jazz',
];

const slugify = (id: string) => id.replace(/\.(md|mdx)$/, '');
const rank = (id: string) => {
  const i = ORDER.indexOf(slugify(id));
  return i === -1 ? ORDER.length : i;
};

// Strip MDX scaffolding that isn't useful as prose to an LLM: import statements
// and Starlight component tags (keeping their inner text content). Images
// point at source assets that are not served under those paths, so only their
// alt text is kept. Starlight asides (`:::note[Title]` ... `:::`) become a
// plain "Note: Title" line, and site-relative links become absolute so they
// still work when the file is read outside the site.
const ASIDE_LABELS: Record<string, string> = {
  note: 'Note',
  tip: 'Tip',
  caution: 'Caution',
  danger: 'Warning',
};

function toPlainMarkdown(raw: string, base: string): string {
  return raw
    .replace(/^import\s.+?;?\s*$/gm, '') // import lines
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '(Screenshot: $1)') // images: keep the description
    .replace(
      /<\/?(Steps|Aside|Tabs|TabItem|Card|CardGrid|LinkCard|Badge|FileTree|Icon)\b[^>]*>/g,
      '',
    )
    .replace(
      /^[ \t]*:::(note|tip|caution|danger)(?:\[([^\]\n]*)\])?[ \t]*$/gm,
      (_m: string, kind: string, title: string | undefined) => {
        const label = ASIDE_LABELS[kind] ?? 'Note';
        return title ? `${label}: ${title}` : `${label}:`;
      },
    )
    .replace(/^[ \t]*:::[ \t]*$/gm, '') // closing aside fence
    .replace(/\]\((\/(?!\/)[^)\s]*)\)/g, `](${base}$1)`) // site-relative links
    .replace(/\n{3,}/g, '\n\n') // collapse the blank lines those leave behind
    .trim();
}

export const GET: APIRoute = async ({ site }) => {
  const base = (site?.toString() ?? 'https://nookdb.js.org/').replace(/\/$/, '');
  const docs = (await getCollection('docs')).sort((a: Doc, b: Doc) => rank(a.id) - rank(b.id));

  const sections = docs.map((d: Doc) => {
    const url = `${base}/${slugify(d.id)}/`;
    const summary = d.data.description ? `> ${d.data.description}\n\n` : '';
    return `# ${d.data.title}\n\nSource: ${url}\n\n${summary}${toPlainMarkdown(d.body ?? '', base)}`;
  });

  const body = `# nookdb — full documentation

> Schema-first, reactive, local-first database for Electron and Tauri desktop apps, built on a Rust core (redb 2.x). This file concatenates the complete documentation for AI assistants. Paste it into your tool of choice, or point your assistant at ${base}/llms-full.txt.

${sections.join('\n\n---\n\n')}
`;

  return new Response(body, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
};
