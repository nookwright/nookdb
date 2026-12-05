# nookdb landing page

A static page, no build step: `index.html`, `site.css`, `site.js`. Open it with any static server:

```sh
npx serve site
```

## Languages

- `index.html` is English and is the source of truth.
- `tr/index.html` is Turkish and is **generated**. After any change to `index.html`, run:

  ```sh
  node site/tools/build-tr.cjs
  ```

  The script holds every `[English, Turkish]` pair. If an English phrase it expects is gone, it stops and names it, so a missing translation never ships silently. Write the Turkish the way a Turkish developer would say it, not word for word: "görev" for a to-do, "kayıt" for an item, "sen" throughout.
- A small inline script in `<head>` picks the language for a new visitor. An explicit choice from the globe menu (saved in `localStorage['nookdb-lang']`) always wins. Otherwise, if any of the browser's languages or the system locale is Turkish, the visitor goes to `/tr/`; everyone else stays on English. Crawlers are never redirected, and both pages declare `hreflang`.
- `site.js` has its own small EN/TR string table for the live demo and the speed chart.
- `llms.txt` and the AI briefing in the setup section stay in English on purpose.

## Look

A pencil-on-blueprint drawing: paper `#f3efe3` with a faint grid, ink `#1c3767`, pencil red `#bb3b27`, cards `#faf7ee`. Fonts: Big Shoulders Display (headings), IBM Plex Sans (text), IBM Plex Mono (labels, code), Architects Daughter (hand-written notes). Keep new parts in that language: 2px ink borders, flat offset shadows, red hand-written notes.

## Screenshots of the real app

`img/todo-*.png` (English) and `img/tr/todo-*.png` (Turkish) are real captures: the `examples/electron-todo` app with a stylesheet that matches this page, two windows on one nookdb host, in Electron. The page tilts them like taped photos and draws pencil rings over them.

To capture them again (Windows, after `pnpm install` and `pnpm build` at the repo root):

```sh
# 1. bundle the styled renderer into site/tools/screenshots/renderer/
esbuild site/tools/screenshots/app/src/renderer.tsx --bundle --format=esm --jsx=automatic \
  --define:process.env.NODE_ENV=\"production\" --outfile=site/tools/screenshots/renderer/app.js
#    then copy app/index.html to renderer/index.html, pointing it at ./app.js and ./app.css
# 2. capture both languages
node site/tools/screenshots/capture.cjs . out-en en
node site/tools/screenshots/capture.cjs . out-tr tr
```

`capture.cjs` also measures click-to-redraw latency into the second window and prints it. The figure on the page ("about 4 ms", slowest 7 ms) comes from that run.

`tools/og-card.html` is the source of `img/og.png`: open it at 1200×630 and take a screenshot.

## Not done yet

- **Deploy.** nookdb.pages.dev currently serves the Astro docs in `docs/`. This page is meant to replace the docs' landing page at `/`, with the docs staying at `/quick-start/` and below. That wiring, and the Cloudflare Pages deploy itself, are still open.
- **The real example.** The stylesheet lives only in `tools/screenshots/app`. `examples/electron-todo` in the repo is still unstyled. Moving the stylesheet there would let the page drop "given a stylesheet to match this page".
