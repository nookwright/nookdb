// Two windows of the styled electron-todo renderer on ONE host (real Electron,
// real nookdb). Captures before/after of ticking item 1 in window 1, element
// positions for the pencil notes, and the click-to-redraw latency into window 2.
// usage: node capture.cjs <repo> <outdir> <en|tr>   (after building renderer/, see ../../README.md)
const path = require('node:path');
const fs = require('node:fs');
const [REPO, OUT, LANG = 'en'] = process.argv.slice(2);
const { _electron } = require(
  path.join(REPO, 'node_modules/.pnpm/playwright@1.60.0/node_modules/playwright'),
);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TITLES =
  LANG === 'tr'
    ? ['Şemayı yaz', "Ana süreçte host'u aç", 'Pencerede useLive kullan']
    : ['Write the schema', 'Open the host in main', 'Call useLive in the renderer'];
const LEFT = (n) => (LANG === 'tr' ? `${n} bekliyor` : `${n} unfinished`);

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const app = await _electron.launch({
    executablePath: path.join(
      REPO,
      'examples/electron-todo/node_modules/electron/dist/electron.exe',
    ),
    args: [path.join(__dirname, 'main.cjs')],
    env: {
      ...process.env,
      NOOK_REPO: REPO,
      NOOK_H: '640',
      NOOK_LANG: LANG,
      NOOK_PRELOAD: path.join(__dirname, 'preload.mjs'),
      NOOK_INDEX: path.join(__dirname, 'renderer', 'index.html'),
    },
  });
  app.process().stderr.on('data', (d) => {
    const t = String(d);
    if (!/Debugger|inspector|DevTools/.test(t)) process.stdout.write('[main-err] ' + t);
  });
  const t0 = Date.now();
  while (app.windows().length < 2 && Date.now() - t0 < 15000) await sleep(200);
  const [A, B] = app.windows();
  for (const p of [A, B]) p.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await A.waitForSelector('.add input');
  await B.waitForSelector('.add input');
  await A.evaluate(() => {
    document.title = 'WIN-A';
  });
  await B.evaluate(() => {
    document.title = 'WIN-B';
  });
  for (const p of [A, B])
    await p.evaluate(() => document.fonts.ready.then(() => document.fonts.size));

  for (const t of TITLES) {
    await A.fill('.add input', t);
    await A.click('.add button');
    await A.waitForFunction((t) => document.body.innerText.includes(t), t);
  }
  await B.waitForFunction(() => document.querySelectorAll('li').length === 3, null, {
    timeout: 5000,
  });

  const calm = async () => {
    for (const p of [A, B])
      await p.evaluate(() => {
        document.activeElement?.blur();
        window.getSelection()?.removeAllRanges();
      });
    await sleep(400);
  };
  const capture = async (tag) => {
    const shots = await app.evaluate(async ({ BrowserWindow }) => {
      const out = {};
      for (const w of BrowserWindow.getAllWindows()) {
        const img = await w.webContents.capturePage({ x: 0, y: 0, width: 1136, height: 640 });
        out[w.getTitle()] = img.toPNG().toString('base64');
      }
      return out;
    });
    fs.writeFileSync(path.join(OUT, `w1-${tag}.png`), Buffer.from(shots['WIN-A'], 'base64'));
    fs.writeFileSync(path.join(OUT, `w2-${tag}.png`), Buffer.from(shots['WIN-B'], 'base64'));
  };

  await A.mouse.move(1100, 600);
  await calm();
  await capture('before');

  await A.evaluate(() => {
    document.addEventListener(
      'change',
      () => {
        window.__t0 = performance.timeOrigin + performance.now();
      },
      true,
    );
  });
  const box = A.locator('li', { hasText: TITLES[0] }).locator('label');
  const samples = [];
  for (let i = 0; i < 7; i++) {
    const want = i % 2 === 0 ? LEFT(2) : LEFT(3);
    await B.evaluate((want) => {
      window.__t1 = undefined;
      const mo = new MutationObserver(() => {
        if (document.body.innerText.includes(want)) {
          window.__t1 = performance.timeOrigin + performance.now();
          mo.disconnect();
        }
      });
      mo.observe(document.body, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
      });
    }, want);
    await box.click();
    await B.waitForFunction(() => window.__t1 !== undefined, null, { timeout: 5000 });
    const a = await A.evaluate(() => window.__t0);
    const b = await B.evaluate(() => window.__t1);
    samples.push(+(b - a).toFixed(1));
    await sleep(150);
  }
  await B.waitForFunction((w) => document.body.innerText.includes(w), LEFT(2));
  await A.mouse.move(1100, 600);
  await calm();
  await capture('after');

  const frac = (p, sel) =>
    p.evaluate(
      ([sel, first]) => {
        const li = [...document.querySelectorAll('li')].find((l) => l.innerText.includes(first));
        const el =
          sel === 'item'
            ? li.querySelector('label')
            : sel === 'box'
              ? li.querySelector('i')
              : document.querySelector('.tally');
        const r = el.getBoundingClientRect();
        const W = innerWidth,
          H = (innerWidth * 640) / 1136;
        return { x: r.left / W, y: r.top / H, w: r.width / W, h: r.height / H };
      },
      [sel, TITLES[0]],
    );
  const rects = {
    'w1-box': await frac(A, 'box'),
    'w2-item': await frac(B, 'item'),
    'w2-count': await frac(B, 'count'),
  };
  const sorted = [...samples].sort((a, b) => a - b);
  const out = { lang: LANG, samples, median: sorted[3], rects };
  fs.writeFileSync(path.join(OUT, 'capture.json'), JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out));
  console.log('B:', (await B.evaluate(() => document.body.innerText)).replace(/\n/g, ' | '));
  await app.close();
})().catch((e) => {
  console.error('RUN FAILED', e);
  process.exit(1);
});
