import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

// One build serves the whole site. The landing page is plain HTML in public/
// (index.html, tr/index.html, site.css, site.js, img/, llms.txt; see
// landing/README.md) and is copied to / and /tr/ as it is. Starlight renders the
// docs at /quick-start/ and below, and its site title links back to / .
export default defineConfig({
  site: 'https://nookdb.pages.dev',
  integrations: [
    starlight({
      title: 'nookdb',
      description: 'Schema-first, reactive, local-first database for Electron.',
      logo: { src: './src/assets/logo.png' },
      head: [
        { tag: 'meta', attrs: { property: 'og:image', content: 'https://nookdb.pages.dev/img/og.png' } },
        { tag: 'meta', attrs: { property: 'og:image:width', content: '1200' } },
        { tag: 'meta', attrs: { property: 'og:image:height', content: '630' } },
        { tag: 'meta', attrs: { name: 'twitter:card', content: 'summary_large_image' } },
      ],
      social: {
        github: 'https://github.com/nookwright/nookdb',
      },
      sidebar: [
        { label: 'Quick start', link: '/quick-start/' },
        {
          label: 'Guides',
          items: [
            { label: 'Schema DSL', link: '/guides/schema-dsl/' },
            { label: 'Zod, Valibot, Standard Schema', link: '/guides/standard-schema/' },
            { label: 'Queries', link: '/guides/queries/' },
            { label: 'Relations', link: '/guides/relations/' },
            { label: 'Full-text search', link: '/guides/full-text-search/' },
            { label: 'Attachments', link: '/guides/attachments/' },
            { label: 'Reactive: live()', link: '/guides/reactive-live/' },
            { label: 'Vue: useLive', link: '/guides/vue/' },
            { label: 'Svelte: liveStore', link: '/guides/svelte/' },
            { label: 'Solid: createLive', link: '/guides/solid/' },
            { label: 'Migrations', link: '/guides/migrations/' },
            { label: 'Change log and undo', link: '/guides/change-log-undo/' },
            { label: 'CLI', link: '/guides/cli/' },
            { label: 'MCP server', link: '/guides/mcp/' },
            { label: 'Studio', link: '/guides/studio/' },
            { label: 'Electron bridge', link: '/guides/electron-bridge/' },
            { label: 'Tauri', link: '/guides/tauri/' },
            { label: 'Backup / restore', link: '/guides/backup-restore/' },
            { label: 'Encryption at rest', link: '/guides/encryption/' },
            { label: 'Testing your app', link: '/guides/testing/' },
            { label: 'Migrating from sehawq.db v5', link: '/guides/migrating-from-sehawq-v5/' },
          ],
        },
        {
          label: 'Reference',
          items: [
            { label: 'Errors', link: '/reference/errors/' },
            { label: 'API', link: '/reference/api/' },
            { label: '.nbkp format', link: '/reference/nbkp-format/' },
          ],
        },
        {
          label: 'Architecture',
          items: [
            { label: 'Overview', link: '/architecture/overview/' },
          ],
        },
        {
          label: 'Compare',
          items: [
            { label: 'vs RxDB', link: '/compare/rxdb/' },
            { label: 'vs Jazz', link: '/compare/jazz/' },
            { label: 'vs Dexie', link: '/compare/dexie/' },
            { label: 'vs better-sqlite3', link: '/compare/better-sqlite3/' },
          ],
        },
      ],
      customCss: ['./src/styles/starlight-overrides.css'],
      // The site's own 404 (src/pages/404.astro) covers the landing and the docs.
      disable404Route: true,
    }),
  ],
});
