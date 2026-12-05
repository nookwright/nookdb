// nookdb site: copy buttons, code colouring, the two-window demo, speed bars, nav.

// ═══ SPEED DATA ═══════════════════════════════════════════════════════════
// The ONLY place the speed numbers live. The chart, the headlines next to it
// ("about 3× faster") and the line under it are all worked out from this.
// Source: benchmarks/results.json, written by the `run` script in benchmarks/package.json.
// After a new run, copy each case's operations per second (`hz`) here and
// update `run`. Rows: [key, nookdb ops/s, better-sqlite3 ops/s, items returned].
const SPEED = {
  run: { docs: 10000, os: 'Windows x64', node: 'Node 22', date: '2026-12-05' },
  rows: [
    ['insert', 429, 137, 0],          // save one item
    ['byId', 24806, 28073, 0],        // find one by id
    ['byIndex', 704, 562, 2000],      // find by an indexed field
    ['scan', 198, 135, 10000],        // read every item
    ['count', 7513, 11814, 0],        // count by an indexed field
  ],
};
// ═════════════════════════════════════════════════════════════════════════

(() => {
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const esc = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);

  // ── Words the script writes, in the page's language ─────
  const TR = document.documentElement.lang === 'tr';
  const num = (n, digits = 0) => n.toLocaleString(TR ? 'tr-TR' : 'en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  const T = TR ? {
    copy: 'Kopyala',
    copied: 'Kopyalandı',
    copyBrief: 'Özeti kopyala',
    seed: ['Şemayı yaz', 'İkinci pencereyi aç', 'Bu kutuyu işaretle'],
    empty: 'Henüz görev yok. Yukarıdan ekleyebilirsin.',
    remove: (t) => `Sil: ${t}`,
    tally: (n, left) => `${n} görev · ${left} bekliyor`,
    count: (n) => `${n} görev`,
    asks: (w) => `İstek ${w}. pencereden`,
    idle: 'Hamleni bekliyor',
    idleHint: 'bir kutuyu işaretle, görev ekle ya da sil',
    bench: { insert: 'Tek kayıt yaz', byId: 'id ile tek kayıt bul', byIndex: 'İndeksli alana göre bul', scan: 'Bütün kayıtları oku', count: 'İndeksli alana göre say' },
    returns: (n) => `${num(n)} kayıt döner`,
    same: 'neredeyse aynı',
    faster: (who, r) => `${who} ${r}× daha hızlı`,
    verdict: { insert: 'Tek kayıt yazma', byId: 'id ile tek kayıt bulma', scan: 'Uzun liste okuma', count: 'Sayma' },
    verdictSame: (name) => `${name}: aynı`,
    verdictWin: (name, r) => `${name}: yaklaşık ${r}× daha hızlı`,
    verdictLose: (name, r) => `${name}: SQLite yaklaşık ${r}× daha hızlı`,
    meta: (run) => `${num(run.docs)} kayıt · ${run.os} · ${run.node} · release derlemesi · ${new Date(run.date).toLocaleDateString('tr-TR', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })}`,
  } : {
    copy: 'Copy',
    copied: 'Copied',
    copyBrief: 'Copy the briefing',
    seed: ['Write the schema', 'Open a second window', 'Tick this box'],
    empty: 'Nothing yet. Add one above.',
    remove: (t) => `Remove ${t}`,
    tally: (n, left) => `${n} item${n === 1 ? '' : 's'} · ${left} unfinished`,
    count: (n) => `${n} to-do${n === 1 ? '' : 's'}`,
    asks: (w) => `Window ${w} asks`,
    idle: 'Waiting for you',
    idleHint: 'tick a box, add or remove a to-do',
    bench: { insert: 'Save one item', byId: 'Find one by id', byIndex: 'Find by an indexed field', scan: 'Read every item', count: 'Count by an indexed field' },
    returns: (n) => `returns ${num(n)} items`,
    same: 'about the same',
    faster: (who, r) => `${who} ${r}× faster`,
    verdict: { insert: 'Saving one item', byId: 'Looking one item up by id', scan: 'Reading long lists', count: 'Counting' },
    verdictSame: (name) => `${name}: the same`,
    verdictWin: (name, r) => `${name}: about ${r}× faster`,
    verdictLose: (name, r) => `${name}: SQLite is about ${r}× faster`,
    meta: (run) => `${num(run.docs)} items · ${run.os} · ${run.node} · release build · ${new Date(run.date).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })}`,
  };

  // ── Copy ────────────────────────────────────────────────
  async function copy(btn, text, idle) {
    try {
      await navigator.clipboard.writeText(text);
      btn.textContent = T.copied;
      btn.classList.add('done');
      setTimeout(() => { btn.textContent = idle; btn.classList.remove('done'); }, 1600);
    } catch { /* clipboard blocked: the text is still selectable */ }
  }
  $('#copy-cmd').addEventListener('click', (e) => copy(e.currentTarget, $('#cmd').textContent, T.copy));
  $('#copy-ai').addEventListener('click', (e) => copy(e.currentTarget, $('#ai-prompt').textContent, T.copyBrief));

  // ── Code blocks: colour them and give each a copy button ─
  const TOKENS = /(\/\/[^\n]*)|('(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`)|\b(import|from|export|const|await|async|new|return|function|type|try|catch|if|else|throw)\b/g;
  for (const fig of $$('figure.code')) {
    const code = $('code', fig);
    const source = code.textContent;
    if (fig.dataset.lang !== 'sh') {
      code.innerHTML = esc(source).replace(TOKENS, (m, c, s, k) =>
        c ? `<span class="c">${c}</span>` : s ? `<span class="s">${s}</span>` : `<span class="k">${k}</span>`);
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'copy';
    btn.textContent = T.copy;
    btn.addEventListener('click', () => copy(btn, source, T.copy));
    ($('figcaption', fig) ?? fig).append(btn);
  }

  // ── Demo: two windows on one list ───────────────────────
  const stage = $('#stage');
  const nook = $('#nook');
  const wires = { a: $('.wire.a', nook), b: $('.wire.b', nook) };
  const wins = $$('.win', stage);
  const trace = $$('#trace li');
  const HOP = calm ? 0 : 240;
  stage.style.setProperty('--hop', `${HOP}ms`);

  const seed = () => T.seed.map((title, i) => ({ id: i + 1, title, done: i === 0 }));
  let rows = seed();
  let nextId = 4;
  // Rows a window has asked about and not yet heard back on, as "window:id".
  // They are drawn as waiting so a click visibly registers straight away.
  let waiting = [];

  function draw() {
    for (const win of wins) {
      const ul = $('ul', win);
      const w = win.dataset.win;
      ul.innerHTML = rows.length === 0 ? `<li class="empty">${T.empty}</li>` : rows.map((r) =>
        `<li class="${r.done ? 'done' : ''}${waiting.includes(`${w}:${r.id}`) ? ' asking' : ''}"><label><input type="checkbox" data-id="${r.id}"${r.done ? ' checked' : ''}><span>${esc(r.title)}</span></label>` +
        `<button type="button" data-del="${r.id}" aria-label="${T.remove(esc(r.title)).replace(/"/g, '&quot;')}">×</button></li>`).join('');
      const left = rows.filter((r) => !r.done).length;
      $('.tally', win).textContent = T.tally(rows.length, left);
    }
    $('#rowcount').textContent = T.count(rows.length);
  }

  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  function pulse(wire, dir) {
    if (calm) return;
    wire.classList.remove('fwd', 'back');
    void wire.offsetWidth; // restart the animation
    wire.classList.add(dir);
    setTimeout(() => wire.classList.remove(dir), HOP + 40);
  }
  const light = (i) => trace.forEach((li, n) => li.classList.toggle('on', n === i));

  const settle = (key) => {
    const i = waiting.indexOf(key);
    if (i !== -1) waiting.splice(i, 1);
  };

  // Runs after one another so quick clicks still tell a clear story.
  // `ask` is called when this request's turn comes, so it sees the result of
  // every request queued before it (two quick clicks tick, then untick).
  // It returns the call to show, or null when there is nothing left to do.
  let queue = Promise.resolve();
  function run(from, key, ask, change) {
    queue = queue.then(async () => {
      const win = wins[from - 1];
      const call = ask();
      if (call === null) {
        settle(key);
        draw();
        return;
      }
      // 1 · the window asks
      $('#t1').textContent = T.asks(from);
      $('#t1c').textContent = call;
      light(0);
      win.classList.add('hit');
      pulse(from === 1 ? wires.a : wires.b, from === 1 ? 'fwd' : 'back');
      await wait(HOP);
      // 2 · the file is updated
      win.classList.remove('hit');
      change();
      light(1);
      nook.classList.add('hit');
      $('#rowcount').textContent = T.count(rows.length);
      await wait(HOP * 0.7);
      nook.classList.remove('hit');
      pulse(wires.a, 'back');
      pulse(wires.b, 'fwd');
      await wait(HOP);
      // 3 · every window redraws
      settle(key);
      draw();
      light(2);
      wins.forEach((w) => w.classList.add('hit'));
      await wait(calm ? 0 : 420);
      wins.forEach((w) => w.classList.remove('hit'));
    });
  }

  for (const win of wins) {
    const from = Number(win.dataset.win);
    $('form', win).addEventListener('submit', (e) => {
      e.preventDefault();
      const input = $('input', e.currentTarget);
      const title = input.value.trim();
      if (!title) return;
      input.value = '';
      run(from, null, () => `db.todos.insert({ title: '${title.length > 18 ? `${title.slice(0, 17)}…` : title}' })`,
        () => rows.push({ id: nextId++, title, done: false }));
    });
    $('ul', win).addEventListener('click', (e) => {
      const box = e.target.closest('input[data-id]');
      const del = e.target.closest('button[data-del]');
      if (!box && !del) return;
      // The tick appears when the data comes back, like the real thing.
      if (box) e.preventDefault();
      const id = Number((box ?? del).dataset[box ? 'id' : 'del']);
      const key = `${from}:${id}`;
      waiting.push(key);
      (box ?? del).closest('li').classList.add('asking');
      if (box) {
        let row;
        let done;
        run(from, key, () => {
          row = rows.find((r) => r.id === id);
          if (!row) return null;
          done = !row.done;
          return `db.todos.update({ id }, { done: ${done} })`;
        }, () => { row.done = done; });
      } else {
        run(from, key, () => (rows.some((r) => r.id === id) ? 'db.todos.delete({ id })' : null),
          () => { rows = rows.filter((r) => r.id !== id); });
      }
    });
  }
  $('#reset').addEventListener('click', () => {
    queue = queue.then(() => {
      rows = seed();
      nextId = 4;
      waiting = [];
      draw();
      light(-1);
      $('#t1').textContent = T.idle;
      $('#t1c').textContent = T.idleHint;
    });
  });
  draw();

  // ── Speed bars ──────────────────────────────────────────
  // Everything here is drawn from SPEED at the top of this file.
  const fmt = (n) => num(n);
  // A rounded ratio for the headlines: 1.47 → 1.5, 3.2 → 3, 19.4 → 20.
  const roughly = (r) => (r < 2 ? num(r, 1) : num(r < 10 ? Math.round(r) : Math.round(r / 5) * 5));
  $('#bench-meta').textContent = T.meta(SPEED.run);
  for (const [key, n, q, returned] of SPEED.rows) {
    const name = T.bench[key];
    const note = returned ? T.returns(returned) : '';
    const verdict = $(`.verdict [data-bench="${key}"] b`);
    if (verdict) {
      const r = Math.max(n, q) / Math.min(n, q);
      const label = T.verdict[key];
      verdict.textContent = r < 1.1 ? T.verdictSame(label) : n > q ? T.verdictWin(label, roughly(r)) : T.verdictLose(label, roughly(r));
    }
    const max = Math.max(n, q);
    const line = (cls, v, who) =>
      `<div class="line"><div class="track"><div class="fill ${cls}" style="width:${(v / max) * 100}%"></div></div>` +
      `<span class="val">${v === max ? `<b>${fmt(v)}</b>` : fmt(v)}<span class="sr"> ${who}</span></span></div>`;
    // Bars are scaled per row, so say the ratio in words too.
    const r = Math.max(n, q) / Math.min(n, q);
    const ratio = r < 1.1
      ? `<span class="ratio even">${T.same}</span>`
      : `<span class="ratio ${n > q ? 'win' : 'lose'}">${T.faster(n > q ? 'nookdb' : 'SQLite', r < 10 ? num(r, 1) : num(Math.round(r)))}</span>`;
    const row = document.createElement('div');
    row.className = 'row';
    row.innerHTML =
      `<div class="name">${name}${note ? `<small>${note}</small>` : ''}${ratio}</div>` +
      `<div class="bars">${line('n', n, 'nookdb')}${line('q', q, 'better-sqlite3')}</div>`;
    $('#load').append(row);
  }

  // ── The real app, played back from screenshots ──────────
  // The page loads showing the end state. With motion allowed, it rewinds to
  // the "before" screenshots and plays the click once it is on screen.
  // The button, or a click on a screenshot, plays it again at any time.
  const rec = $('#rec');
  if (rec) {
    const [w1, w2] = $$('.rwin', rec);
    const marks = $$('.hl', rec);
    const cursor = $('.cursor', rec);
    const rnook = $('.rnook', rec);
    const rwires = [$('.wire.a', rnook), $('.wire.b', rnook)];
    const again = $('#replay');
    const HOP = 480;
    let timers = [];
    const at = (ms, fn) => timers.push(setTimeout(fn, ms));
    const pulse = (wire) => {
      wire.classList.remove('fwd');
      void wire.offsetWidth; // restart the animation
      wire.style.setProperty('--hop', `${HOP}ms`);
      wire.classList.add('fwd');
    };
    function rewind() {
      timers.forEach(clearTimeout);
      timers = [];
      // Jump back without animating the rings and photos out.
      rec.classList.add('rw');
      for (const w of [w1, w2]) w.classList.remove('done', 'hit');
      for (const m of marks) m.classList.remove('on');
      for (const w of rwires) w.classList.remove('fwd');
      cursor.classList.remove('aim', 'press');
      rnook.classList.remove('hit');
      void rec.offsetWidth;
      rec.classList.remove('rw');
    }
    function play() {
      rewind();
      rec.classList.add('playing');
      again.disabled = true;
      const land = 1500 + 2 * HOP;
      at(350, () => cursor.classList.add('aim'));
      at(1250, () => {
        cursor.classList.add('press');
        w1.classList.add('done', 'hit');
        marks[0].classList.add('on');
      });
      at(1400, () => cursor.classList.remove('press'));
      at(1500, () => { w1.classList.remove('hit'); pulse(rwires[0]); });
      at(1500 + HOP, () => { rnook.classList.add('hit'); pulse(rwires[1]); });
      at(1500 + HOP + 200, () => rnook.classList.remove('hit'));
      at(land, () => { w2.classList.add('done', 'hit'); marks[1].classList.add('on'); });
      at(land + 350, () => marks[2].classList.add('on'));
      at(land + 800, () => {
        w2.classList.remove('hit');
        rec.classList.remove('playing');
        again.disabled = false;
      });
    }
    if (!calm && 'IntersectionObserver' in window) {
      rewind();
      const seen = new IntersectionObserver((entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        seen.disconnect();
        play();
      }, { threshold: 0.4 });
      seen.observe($('.rec-stage', rec));
    }
    again.addEventListener('click', play);
    for (const shot of $$('.rshot', rec)) {
      shot.addEventListener('click', () => { if (!rec.classList.contains('playing')) play(); });
    }
  }

  // ── Language menu ───────────────────────────────────────
  // The choice is saved, so the language check in <head> stops guessing.
  const lang = $('#lang');
  if (lang) {
    const btn = $('.lang-btn', lang);
    const menu = $('.lang-menu', lang);
    const items = $$('a', menu);
    const setOpen = (open) => {
      menu.hidden = !open;
      btn.setAttribute('aria-expanded', String(open));
    };
    btn.addEventListener('click', () => {
      setOpen(menu.hidden);
      if (!menu.hidden) (items.find((a) => a.getAttribute('aria-current') !== 'true') ?? items[0]).focus();
    });
    document.addEventListener('click', (e) => { if (!lang.contains(e.target)) setOpen(false); });
    lang.addEventListener('keydown', (e) => {
      if (menu.hidden) return;
      const i = items.indexOf(document.activeElement);
      if (e.key === 'Escape') { setOpen(false); btn.focus(); }
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length].focus();
      }
    });
    for (const a of items) {
      a.addEventListener('click', (e) => {
        try { localStorage.setItem('nookdb-lang', a.dataset.lang); } catch { /* private mode: the menu still works */ }
        if (location.hash) {
          e.preventDefault();
          location.href = a.href.split('#')[0] + location.hash;
        }
      });
    }
  }

  // ── Nav: underline the section being read ───────────────
  const links = new Map($$('.index a').map((a) => [a.hash.slice(1), a]));
  const secs = [...links.keys()].map((id) => document.getElementById(id));
  const strip = $('.index');
  let current = null;
  function mark() {
    const line = $('.bar').offsetHeight + innerHeight * 0.3;
    let best = null;
    for (const sec of secs) if (sec.getBoundingClientRect().top <= line) best = sec.id;
    if (best === current) return;
    current = best;
    for (const [id, a] of links) a.setAttribute('aria-current', String(id === best));
    const a = links.get(best);
    if (a && (a.offsetLeft < strip.scrollLeft || a.offsetLeft + a.offsetWidth > strip.scrollLeft + strip.clientWidth)) {
      strip.scrollLeft = a.offsetLeft - 8;
    }
  }
  addEventListener('scroll', mark, { passive: true });
  addEventListener('resize', mark);
  mark();

  // On narrow screens the nav scrolls sideways: show an arrow and a fade
  // while more links are hidden to the right.
  const bar = $('.bar');
  function edge() {
    const more = strip.scrollWidth - strip.clientWidth - strip.scrollLeft > 4;
    strip.classList.toggle('at-end', !more);
    bar.classList.toggle('nav-more', more);
  }
  strip.addEventListener('scroll', edge, { passive: true });
  addEventListener('resize', edge);
  edge();
})();
