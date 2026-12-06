import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import sitemap from '@astrojs/sitemap';

// One build serves the whole site. The landing page is plain HTML in public/
// (index.html, tr/index.html, site.css, site.js, img/, llms.txt; see
// landing/README.md) and is copied to / and /tr/ as it is. Starlight renders the
// docs at /quick-start/ and below, and its site title links back to / .
const site = 'https://nookdb.pages.dev';

export default defineConfig({
  site,
  integrations: [
    // Starlight adds a sitemap of its own pages unless one is configured here.
    // This one also lists the static landing pages in public/, which Astro
    // copies as they are and so never sees as routes.
    sitemap({ customPages: [`${site}/`, `${site}/tr/`] }),
    starlight({
      title: 'nookdb',
      description: 'Schema-first, reactive, local-first database for Electron and Tauri apps.',
      logo: { src: './src/assets/logo.png' },
      head: [
        {
          tag: 'meta',
          attrs: { property: 'og:image', content: 'https://nookdb.pages.dev/img/og.png' },
        },
        { tag: 'meta', attrs: { property: 'og:image:width', content: '1200' } },
        { tag: 'meta', attrs: { property: 'og:image:height', content: '630' } },
        { tag: 'meta', attrs: { name: 'twitter:card', content: 'summary_large_image' } },
      ],
      social: [{ icon: 'github', label: 'GitHub', href: 'https://github.com/nookwright/nookdb' }],
      sidebar: [
        {
          label: 'Start',
          items: [
            { label: 'Quick start', link: '/quick-start/' },
            { label: 'Upgrading from 1.x', link: '/guides/upgrading-to-2/' },
            { label: 'Migrating from sehawq.db v5', link: '/guides/migrating-from-sehawq-v5/' },
          ],
        },
        {
          label: 'Core concepts',
          items: [
            { label: 'Schema DSL', link: '/guides/schema-dsl/' },
            { label: 'Zod, Valibot, Standard Schema', link: '/guides/standard-schema/' },
            { label: 'Migrations', link: '/guides/migrations/' },
            { label: 'Backup / restore', link: '/guides/backup-restore/' },
            { label: 'Testing your app', link: '/guides/testing/' },
          ],
        },
        {
          label: 'Querying',
          items: [{ label: 'Queries, updates, transactions', link: '/guides/queries/' }],
        },
        {
          label: 'Reactivity',
          items: [
            { label: 'Live queries and React', link: '/guides/reactive-live/' },
            { label: 'Vue: useLive', link: '/guides/vue/' },
            { label: 'Svelte: liveStore', link: '/guides/svelte/' },
            { label: 'Solid: createLive', link: '/guides/solid/' },
          ],
        },
        {
          label: 'Electron',
          items: [{ label: 'Electron bridge', link: '/guides/electron-bridge/' }],
        },
        {
          label: 'Tauri',
          items: [{ label: 'Tauri plugin', link: '/guides/tauri/' }],
        },
        {
          label: 'Features',
          items: [
            { label: 'Relations', link: '/guides/relations/' },
            { label: 'Aggregations', link: '/guides/aggregations/' },
            { label: 'Full-text search', link: '/guides/full-text-search/' },
            { label: 'Change log and undo', link: '/guides/change-log-undo/' },
            { label: 'Attachments', link: '/guides/attachments/' },
            { label: 'Encryption at rest', link: '/guides/encryption/' },
          ],
        },
        {
          label: 'Tools',
          items: [
            { label: 'CLI', link: '/guides/cli/' },
            { label: 'Studio', link: '/guides/studio/' },
            { label: 'MCP server', link: '/guides/mcp/' },
          ],
        },
        {
          label: 'Reference',
          items: [
            { label: 'API', link: '/reference/api/' },
            { label: 'Errors', link: '/reference/errors/' },
            { label: '.nbkp format', link: '/reference/nbkp-format/' },
          ],
        },
        {
          label: 'Architecture',
          items: [
            { label: 'Overview', link: '/architecture/overview/' },
            { label: 'Storage, indexes and queries', link: '/architecture/storage/' },
            { label: 'Live queries, change log and undo', link: '/architecture/reactivity/' },
            { label: 'Processes: Electron, Tauri, tools', link: '/architecture/processes/' },
          ],
        },
        {
          label: 'Compare',
          items: [
            { label: 'vs RxDB', link: '/compare/rxdb/' },
            { label: 'vs Dexie', link: '/compare/dexie/' },
            { label: 'vs better-sqlite3', link: '/compare/better-sqlite3/' },
            { label: 'vs Jazz', link: '/compare/jazz/' },
          ],
        },
      ],
      customCss: ['./src/styles/starlight-overrides.css'],
      // The site's own 404 (src/pages/404.astro) covers the landing and the docs.
      disable404Route: true,
    }),
  ],
});
