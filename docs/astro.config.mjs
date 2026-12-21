import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import sitemap from '@astrojs/sitemap';
import { ExpressiveCodeTheme } from '@astrojs/starlight/expressive-code';
import { readFileSync } from 'node:fs';

// One build serves the whole site. The landing page is plain HTML in public/
// (index.html, tr/index.html, site.css, site.js, img/, llms.txt; see
// landing/README.md) and is copied to / and /tr/ as it is. Starlight renders the
// docs at /quick-start/ and below, and its site title links back to / .
const site = 'https://nookdb.js.org';

// Code blocks: navy paper and cream ink, the same colours as the landing page's
// code samples. One theme serves both the light and the dark docs.
const codeTheme = ExpressiveCodeTheme.fromJSONString(
  readFileSync(new URL('./src/styles/nookdb-code-theme.json', import.meta.url), 'utf8'),
);
const fontStack = {
  text: "'IBM Plex Sans', 'Segoe UI', sans-serif",
  mono: "'IBM Plex Mono', 'Cascadia Mono', Consolas, monospace",
};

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
      logo: {
        light: './src/assets/logo-light.svg',
        dark: './src/assets/logo-dark.svg',
        alt: '',
      },
      favicon: '/favicon.svg',
      head: [
        // Brand fonts are self-hosted from public/fonts/ (no third-party requests).
        {
          tag: 'link',
          attrs: {
            rel: 'preload',
            href: '/fonts/ibm-plex-sans-latin.woff2',
            as: 'font',
            type: 'font/woff2',
            crossorigin: '',
          },
        },
        { tag: 'link', attrs: { rel: 'stylesheet', href: '/fonts/fonts.css' } },
        {
          tag: 'link',
          attrs: { rel: 'icon', href: '/favicon-32.png', sizes: '32x32', type: 'image/png' },
        },
        { tag: 'link', attrs: { rel: 'apple-touch-icon', href: '/apple-touch-icon.png' } },
        { tag: 'link', attrs: { rel: 'manifest', href: '/site.webmanifest' } },
        { tag: 'meta', attrs: { name: 'theme-color', content: '#f3efe3' } },
        // Share card: source is landing/tools/og-card.html (render-brand.cjs).
        { tag: 'meta', attrs: { property: 'og:image', content: `${site}/img/og.png` } },
        { tag: 'meta', attrs: { property: 'og:image:width', content: '1200' } },
        { tag: 'meta', attrs: { property: 'og:image:height', content: '630' } },
        {
          tag: 'meta',
          attrs: {
            property: 'og:image:alt',
            content:
              'Floor plan of an Electron or Tauri app: three windows as rooms, the database in a nook in the wall, with the words One database. Every window.',
          },
        },
        { tag: 'meta', attrs: { name: 'twitter:card', content: 'summary_large_image' } },
        { tag: 'meta', attrs: { name: 'twitter:image', content: `${site}/img/og.png` } },
      ],
      expressiveCode: {
        themes: [codeTheme],
        useStarlightUiThemeColors: false,
        useStarlightDarkModeSwitch: false,
        styleOverrides: {
          borderRadius: '0',
          borderWidth: '2px',
          borderColor: 'var(--nook-code-border)',
          codeBackground: 'var(--nook-code-bg)',
          codeFontFamily: fontStack.mono,
          uiFontFamily: fontStack.text,
          codeFontSize: '0.86rem',
          frames: {
            shadowColor: 'transparent',
            editorTabBarBackground: '#0f1f3f',
            editorActiveTabBackground: 'var(--nook-code-bg)',
            editorActiveTabForeground: '#f3efe3',
            editorActiveTabIndicatorTopColor: '#f0a08c',
            editorActiveTabIndicatorBottomColor: 'transparent',
            editorTabBarBorderBottomColor: 'rgba(233, 228, 212, 0.18)',
            editorTabBorderRadius: '0',
            terminalTitlebarBackground: '#0f1f3f',
            terminalTitlebarForeground: '#e9e4d4',
            terminalTitlebarDotsForeground: 'rgba(233, 228, 212, 0.45)',
            terminalTitlebarBorderBottomColor: 'rgba(233, 228, 212, 0.18)',
            terminalBackground: 'var(--nook-code-bg)',
            inlineButtonBackground: '#e9e4d4',
            inlineButtonForeground: '#e9e4d4',
            inlineButtonBorder: 'rgba(233, 228, 212, 0.5)',
            tooltipSuccessBackground: '#24603a',
          },
        },
      },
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
            { label: 'Offline data with Fate', link: '/guides/fate/' },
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
