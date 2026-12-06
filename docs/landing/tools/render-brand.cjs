#!/usr/bin/env node
// Renders every logo, icon and share-card file from the one mark and the
// self-hosted fonts, so they never drift apart. Run from the repo root after
// `pnpm install`:
//
//   node docs/landing/tools/render-brand.cjs [--social <path.png>]
//
// --social also writes the 1280x640 GitHub social preview to <path.png>
// (uploaded by hand in the repo settings, so it is not kept in the repo).
//
// Needs a Chromium for Playwright (`npx playwright install chromium`), or set
// CHROMIUM_PATH to a Chrome / Chromium executable.
'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const repo = path.resolve(__dirname, '../../..');
const docs = path.join(repo, 'docs');
const { chromium } = require(
  require.resolve('@playwright/test', { paths: [path.join(repo, 'packages/electron')] }),
);

// ── Brand tokens (same as docs/public/site.css) ──
const PAPER = '#f3efe3';
const INK = '#1c3767';
const MARK = 'M3 3H21V21H15V17A3 3 0 0 0 9 17V21H3Z';

/** The mark on its own. `box` is the viewBox: the default keeps the mark's own margin. */
function markSvg({ color, tile = null, box = '0 0 24 24', size = null }) {
  const dims = size ? ` width="${size}" height="${size}"` : '';
  const [x, y, w, h] = box.split(' ');
  const bg = tile ? `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${tile}"/>` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box}"${dims}>${bg}<path d="${MARK}" fill="none" stroke="${color}" stroke-width="2.4"/></svg>\n`;
}

// App icon / avatar: the mark at about 56% of the tile, inside the circle crop
// that GitHub, npm and X apply to avatars.
const ICON_BOX = '-6.2 -6.2 36.4 36.4';

const svgFiles = {
  'docs/landing/logo/nookdb-mark.svg': markSvg({ color: INK, size: 512 }),
  'docs/landing/logo/nookdb-mark-cream.svg': markSvg({ color: PAPER, size: 512 }),
  'docs/landing/logo/nookdb-icon.svg': markSvg({
    color: INK,
    tile: PAPER,
    box: ICON_BOX,
    size: 1024,
  }),
  'docs/src/assets/logo-light.svg': markSvg({ color: INK }),
  'docs/src/assets/logo-dark.svg': markSvg({ color: PAPER }),
  'docs/public/favicon.svg': markSvg({ color: INK, tile: PAPER }),
};

/** [output, width, height, html, transparent] */
const png = [];
const page = (body, css = '') =>
  `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/public/fonts/fonts.css"><style>html,body{margin:0;width:100%;height:100%}svg{display:block;width:100%;height:100%}${css}</style></head><body>${body}</body></html>`;

const mark = (o) => page(markSvg(o));
png.push(['.github/assets/nookdb-mark.png', 512, 512, mark({ color: INK }), true]);
png.push(['.github/assets/nookdb-mark-dark.png', 512, 512, mark({ color: PAPER }), true]);
// Small tile for package READMEs on npm, which may show a light or a dark page.
png.push([
  '.github/assets/nookdb-icon.png',
  256,
  256,
  mark({ color: INK, tile: PAPER, box: '-1.5 -1.5 27 27' }),
  false,
]);
png.push(['docs/landing/logo/nookdb-mark-512.png', 512, 512, mark({ color: INK }), true]);
png.push(['docs/public/favicon-32.png', 32, 32, mark({ color: INK, tile: PAPER }), false]);
png.push([
  'docs/public/favicon-192.png',
  192,
  192,
  mark({ color: INK, tile: PAPER, box: ICON_BOX }),
  false,
]);
png.push([
  'docs/public/apple-touch-icon.png',
  180,
  180,
  mark({ color: INK, tile: PAPER, box: ICON_BOX }),
  false,
]);
png.push([
  'docs/public/icon-512.png',
  512,
  512,
  mark({ color: INK, tile: PAPER, box: ICON_BOX }),
  false,
]);
for (const s of [256, 512, 1024]) {
  png.push([
    `docs/landing/logo/nookdb-icon-${s}.png`,
    s,
    s,
    mark({ color: INK, tile: PAPER, box: ICON_BOX }),
    false,
  ]);
}

// Mark + NOOKDB wordmark, as in the landing page's header.
const lockup = (fg, bg) =>
  page(
    `<div class="l"><span class="m">${markSvg({ color: fg })}</span><b>nookdb</b></div>`,
    `body{background:${bg};display:flex;align-items:center;justify-content:center}
     .l{display:flex;align-items:center;gap:52px;color:${fg}}
     .m{width:236px;height:236px}
     b{font:900 248px/1 "Big Shoulders Display";letter-spacing:.05em;text-transform:uppercase;margin-top:6px}`,
  );
png.push(['docs/landing/logo/nookdb-logo.png', 1508, 460, lockup(INK, PAPER), false]);
png.push(['docs/landing/logo/nookdb-logo-light.png', 1508, 460, lockup(INK, 'transparent'), true]);
png.push(['docs/landing/logo/nookdb-logo-dark.png', 1508, 460, lockup(PAPER, 'transparent'), true]);

function serve(root) {
  const types = {
    '.html': 'text/html',
    '.css': 'text/css',
    '.woff2': 'font/woff2',
    '.svg': 'image/svg+xml',
  };
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const file = path.join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname));
      if (!file.startsWith(root)) return res.writeHead(403).end();
      fs.readFile(file, (err, data) => {
        if (err) return res.writeHead(404).end();
        res.writeHead(200, {
          'content-type': types[path.extname(file)] || 'application/octet-stream',
        });
        res.end(data);
      });
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function main() {
  const socialAt = process.argv.indexOf('--social');
  const social = socialAt > 0 ? path.resolve(process.argv[socialAt + 1]) : null;

  for (const [rel, svg] of Object.entries(svgFiles)) {
    fs.writeFileSync(path.join(repo, rel), svg);
    console.log('wrote', rel);
  }

  const server = await serve(docs);
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(
    process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {},
  );
  try {
    const shoot = async (url, html, w, h, out, transparent) => {
      const p = await browser.newPage({ viewport: { width: w, height: h } });
      if (html) {
        await p.route(`${base}/__render.html`, (r) =>
          r.fulfill({ contentType: 'text/html', body: html }),
        );
      }
      await p.goto(url, { waitUntil: 'networkidle' });
      await p.evaluate(() => document.fonts.ready);
      await p.screenshot({ path: out, omitBackground: transparent });
      await p.close();
      console.log('wrote', path.relative(repo, out) || out, `${w}x${h}`);
    };
    for (const [rel, w, h, html, transparent] of png) {
      await shoot(`${base}/__render.html`, html, w, h, path.join(repo, rel), transparent);
    }
    const card = `${base}/landing/tools/og-card.html`;
    await shoot(card, null, 1200, 630, path.join(docs, 'public/img/og.png'), false);
    if (social) await shoot(`${card}?w=1280&h=640`, null, 1280, 640, social, false);
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
