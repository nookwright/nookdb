// Builds docs/public/tr/index.html from docs/public/index.html.
// The English page is the source of truth: run `node docs/landing/tools/build-tr.cjs`
// after changing it. Every phrase below must still be found in the English
// page, or the build stops and names the one that is missing.
//
// It first copies docs/public/llms.txt into the English page's AI briefing
// (<pre id="ai-prompt">), so the briefing has one source: edit llms.txt.
// The briefing and llms.txt stay in English on purpose.
//
// Writing the Turkish: say it the way a Turkish developer would, not word for
// word. "görev" for a to-do, "kayıt" for an item, "sen" throughout.
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../../public');
const enPath = path.join(root, 'index.html');
let html = fs.readFileSync(enPath, 'utf8');

// ── 1. llms.txt → the briefing inside the English page ──
{
  const open = '<pre id="ai-prompt">';
  const start = html.indexOf(open);
  const end = html.indexOf('</pre>', start);
  if (start === -1 || end === -1) {
    console.error('build-tr: <pre id="ai-prompt"> not found in index.html');
    process.exit(1);
  }
  const brief = fs.readFileSync(path.join(root, 'llms.txt'), 'utf8').replace(/\r\n/g, '\n');
  const escaped = brief.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
  const synced = html.slice(0, start + open.length) + escaped + html.slice(end);
  if (synced !== html) {
    html = synced;
    fs.writeFileSync(enPath, html);
    console.log('build-tr: copied llms.txt into the briefing in index.html');
  }
}

// ── 2. English → Turkish ──

// [english, turkish] — replaced everywhere it occurs.
const T = [
  // ── Head ──
  ['<html lang="en">', '<html lang="tr">'],
  [
    '<title>nookdb: one database, every window</title>',
    '<title>nookdb: tek veritabanı, her pencerede</title>',
  ],
  [
    `content="nookdb is a database for Electron and Tauri apps. Your data is saved in one file on the user's computer, every window can read and change it, and the others update on their own."`,
    `content="nookdb, Electron ve Tauri uygulamaları için bir veritabanı. Veriler kullanıcının bilgisayarında tek bir dosyada durur; her pencere okuyup değiştirebilir, diğer pencereler de kendiliğinden güncellenir."`,
  ],
  [
    '<meta property="og:url" content="https://nookdb.js.org/">',
    '<meta property="og:url" content="https://nookdb.js.org/tr/">\n<meta property="og:locale" content="tr_TR">',
  ],
  [
    '<meta property="og:title" content="nookdb: one database, every window">',
    '<meta property="og:title" content="nookdb: tek veritabanı, her pencerede">',
  ],
  [
    `content="A database for Electron and Tauri apps. One file on the user's computer, and every window stays up to date on its own."`,
    `content="Electron ve Tauri uygulamaları için veritabanı. Kullanıcının bilgisayarında tek dosya; bütün pencereler kendiliğinden güncel kalır."`,
  ],
  [
    'content="Floor plan of an Electron or Tauri app: three windows as rooms, the database in a nook in the wall, with the words One database. Every window."',
    'content="Bir Electron ya da Tauri uygulamasının kat planı: odalar olarak üç pencere, duvardaki gömme dolapta veritabanı ve One database. Every window. yazısı."',
  ],
  [
    '<link rel="canonical" href="https://nookdb.js.org/">',
    '<link rel="canonical" href="https://nookdb.js.org/tr/">',
  ],
  ['href="site.css?v=', 'href="../site.css?v='],
  ['src="site.js?v=', 'src="../site.js?v='],
  // The real-app screenshots have a Turkish set: same app, run with ?lang=tr.
  ['src="img/', 'src="../img/'],
  ['src="../img/todo-', 'src="../img/tr/todo-'],
  ['href="llms.txt"', 'href="../llms.txt"'],
  ['href="llms-full.txt"', 'href="../llms-full.txt"'],

  // ── Header ──
  ['aria-label="nookdb home"', 'aria-label="nookdb ana sayfa"'],
  ['aria-label="On this page"', 'aria-label="Bu sayfada"'],
  ['<a href="#what">What it is</a>', '<a href="#what">Nedir</a>'],
  ['<a href="#try">Try it</a>', '<a href="#try">Dene</a>'],
  ['<a href="#why">Why</a>', '<a href="#why">Neden</a>'],
  ['<a href="#setup">Setup</a>', '<a href="#setup">Kurulum</a>'],
  ['<a href="#cheatsheet">Cheat sheet</a>', '<a href="#cheatsheet">Hızlı başvuru</a>'],
  ['<a href="#speed">Speed</a>', '<a href="#speed">Hız</a>'],
  ['<a href="#fit">Is it for you?</a>', '<a href="#fit">Sana uygun mu?</a>'],
  ['aria-label="Elsewhere"', 'aria-label="Diğer bağlantılar"'],
  ['>Docs</a>', '>Belgeler</a>'],
  ['aria-label="Language: English. Change language"', 'aria-label="Dil: Türkçe. Dili değiştir"'],
  ['<span>EN</span>', '<span>TR</span>'],
  [
    '<li><a href="./" hreflang="en" lang="en" data-lang="en" aria-current="true">English</a></li>',
    '<li><a href="../" hreflang="en" lang="en" data-lang="en">English</a></li>',
  ],
  [
    '<li><a href="tr/" hreflang="tr" lang="tr" data-lang="tr">Türkçe</a></li>',
    '<li><a href="./" hreflang="tr" lang="tr" data-lang="tr" aria-current="true">Türkçe</a></li>',
  ],

  // ── Hero ──
  [
    `<p class="kicker">A database for Electron and Tauri apps</p>`,
    `<p class="kicker">Electron ve Tauri uygulamaları için veritabanı</p>`,
  ],
  [
    '<h1 id="h1">One database.<br>Every window.</h1>',
    '<h1 id="h1">Tek veritabanı.<br>Her pencerede.</h1>',
  ],
  [
    `nookdb saves your app's data in one file on the user's computer. Every window of your app can read it and change it, and when one window changes something, the others update on their own.`,
    'nookdb, uygulamanın verilerini kullanıcının bilgisayarında tek bir dosyada saklar. Bütün pencereler bu verileri okuyup değiştirebilir. Bir pencerede bir şey değişince diğerleri kendiliğinden güncellenir.',
  ],
  [
    '<button type="button" id="copy-cmd">Copy</button>',
    '<button type="button" id="copy-cmd">Kopyala</button>',
  ],
  ['Set it up in 5 steps', '5 adımda kurulum'],
  ['Try it in your browser', 'Tarayıcıda dene'],
  ['Floor plan of an Electron app', 'Bir Electron uygulamasının kat planı'],
  [
    "Three rooms labelled window 1, 2 and 3 open onto a hall. In the bottom wall is a nook holding the database, labelled main process, app.db. A dashed red line runs from each room's door to the nook.",
    'Pencere 1, 2 ve 3 yazan üç oda bir hole açılıyor. Alt duvardaki gömme dolapta veritabanı duruyor; üzerinde ana süreç, app.db yazıyor. Her odanın kapısından dolaba kesik kırmızı bir çizgi gidiyor.',
  ],
  [
    "Three rooms labelled window 1, 2 and 3 open onto a hall. In the bottom wall is a nook holding the database. A dashed red line runs from each room's door to the nook.",
    'Pencere 1, 2 ve 3 yazan üç oda bir hole açılıyor. Alt duvardaki gömme dolapta veritabanı duruyor. Her odanın kapısından dolaba kesik kırmızı bir çizgi gidiyor.',
  ],
  ['>YOUR APP<', '>UYGULAMAN<'],
  ['WINDOW 1', 'PENCERE 1'],
  ['WINDOW 2', 'PENCERE 2'],
  ['WINDOW 3', 'PENCERE 3'],
  ['>a page<', '>bir sayfa<'],
  ['THE NOOK · MAIN PROCESS · APP.DB', 'DOLAP · ANA SÜREÇ · APP.DB'],
  ['THE NOOK · MAIN PROCESS', 'DOLAP · ANA SÜREÇ'],
  ['>one line per window,<', '>her odaya ayrı hat,<'],
  ['>no messages to write<', '>elle mesaj yazmak yok<'],
  ['one line per window, no messages to write', 'her odaya ayrı hat, elle mesaj yazmak yok'],
  ['data lives here', 'veriler burada'],
  [
    'Think of your app as a house. Each window is a room. The data is kept in one nook in the wall, and every room has its own line to it.',
    'Uygulamanı bir ev gibi düşün: her pencere bir oda. Veriler duvardaki tek bir gömme dolapta durur ve her odadan oraya ayrı bir hat çekilmiştir.',
  ],

  // ── Facts ──
  ['aria-label="At a glance"', 'aria-label="Kısaca"'],
  [
    '<small>Price</small><b>Free, MIT licence</b>',
    '<small>Fiyat</small><b>Ücretsiz, MIT lisanslı</b>',
  ],
  [
    '<small>Runs</small><b>Inside your app, offline</b>',
    '<small>Nerede çalışır</small><b>Uygulamanın içinde, internetsiz</b>',
  ],
  ['<small>Works on</small>', '<small>Platformlar</small>'],
  [
    '<span class="fact-note">x64 and arm64, prebuilt</span>',
    '<span class="fact-note">x64 ve arm64, önceden derlenmiş</span>',
  ],
  [
    '<small>Latest</small><b>2.1.1 · stable API</b>',
    '<small>Son sürüm</small><b>2.1.1 · kararlı API</b>',
  ],
  [
    `<a class="fact-link" href="#new">What's new in 2.0</a>`,
    `<a class="fact-link" href="#new">2.0'daki yenilikler</a>`,
  ],
  ['<p class="hand new2-tag">new in 2.0</p>', `<p class="hand new2-tag">2.0'da yeni</p>`],
  [
    '<h2 id="h-new" class="sr">New in 2.0</h2>',
    `<h2 id="h-new" class="sr">2.0'daki yenilikler</h2>`,
  ],
  [
    `<small class="new2-g">data model</small><b>Data that links, adds up and searches</b><code>s.ref</code> relations with <code>include</code>, totals with <code>aggregate</code>, full-text <code>search</code> that gets Turkish İ and ı right, and files with <code>s.attachment()</code>.`,
    `<small class="new2-g">veri modeli</small><b>İlişkiler, toplamlar, arama</b><code>s.ref</code> ile ilişkiler ve bunları <code>include</code> ile tek sorguda okuma, <code>aggregate</code> ile toplamlar, Türkçedeki İ ve ı'yı doğru eşleştiren tam metin araması (<code>search</code>) ve <code>s.attachment()</code> ile dosyalar.`,
  ],
  [
    `<small class="new2-g">reactivity</small><b>Live counts, totals and undo</b><code>liveOne</code> <code>liveCount</code> <code>liveAggregate</code> <code>liveSearch</code> next to <code>live()</code>. Undo and redo in one call, and a stream of every change.`,
    `<small class="new2-g">canlı veri</small><b>Canlı sayılar, toplamlar ve geri alma</b><code>live()</code>'ın yanında <code>liveOne</code> <code>liveCount</code> <code>liveAggregate</code> <code>liveSearch</code>. Tek çağrıyla geri al ve yinele, bir de her değişikliği sırayla veren bir akış.`,
  ],
  [
    `<small class="new2-g">safety</small><b>Locked down by default</b>Encryption at rest with your own key. Windows get nothing until you list collections with <code>allowCollections</code>, and can group writes in <code>db.transaction()</code>.`,
    `<small class="new2-g">güvenlik</small><b>Varsayılan olarak kilitli</b>Kendi anahtarınla diskte şifreleme. Pencereler, <code>allowCollections</code> ile izin verdiğin koleksiyonlar dışında hiçbir şeye erişemez; birden fazla yazmayı <code>db.transaction()</code> ile tek seferde yapabilir.`,
  ],
  [
    `<small class="new2-g">writes and queries</small><b>Updates that can't half-happen</b><code>$inc</code> <code>$push</code> <code>upsert</code> <code>insertMany</code>, and queries with <code>$or</code>, ranges and composite indexes that <code>explain()</code> shows you.`,
    `<small class="new2-g">yazma ve sorgular</small><b>Atomik güncellemeler</b><code>$inc</code> <code>$push</code> <code>upsert</code> <code>insertMany</code>; <code>$or</code>, aralıklar ve birden fazla alanı kapsayan indekslerle sorgular. Nasıl çalıştıklarını <code>explain()</code> gösterir.`,
  ],
  [
    `<small class="new2-g">schema</small><b>Data that changes with your app</b>Migrations that run once, on open, in their own transaction. <code>.timestamps()</code>, and Zod or Valibot schemas through <code>s.from()</code>.`,
    `<small class="new2-g">şema</small><b>Uygulamanla birlikte büyüyen şema</b>Açılışta, kendi transaction'ı içinde bir kez çalışan migration'lar. <code>.timestamps()</code>, bir de <code>s.from()</code> ile Zod ya da Valibot şemaları.`,
  ],
  [
    `<small class="new2-g">platforms and tools</small><b>More than Electron</b>Tauri 2, a utility process host, helpers for Vue, Svelte and Solid, Studio to look inside the file, an MCP server, and CSV and JSON export.`,
    `<small class="new2-g">platformlar ve araçlar</small><b>Electron'dan fazlası</b>Tauri 2, ayrı bir utility process'te çalışan host, Vue, Svelte ve Solid yardımcıları, dosyanın içine bakmak için Studio, bir MCP sunucusu ve CSV ile JSON dışa aktarma.`,
  ],
  [
    `Coming from 1.x? A few things changed on purpose. The <a href="/guides/upgrading-to-2/">upgrade guide</a> shows each one with the code before and after.`,
    `1.x'ten mi yükseltiyorsun? Bazı şeyler bilerek değişti. <a href="/guides/upgrading-to-2/">Yükseltme rehberi</a> (İngilizce) her birini önceki ve sonraki koduyla gösteriyor.`,
  ],

  // ── 01 What it is ──
  ['<b>01</b> What it is', '<b>01</b> Nedir'],
  ['What it does, in plain words', 'Kısaca ne işe yarar?'],
  [
    'Most desktop apps need to remember things: settings, a list, notes, whatever the user made. nookdb is the part that remembers them.',
    'Çoğu masaüstü uygulamasının bir şeyleri aklında tutması gerekir: ayarlar, listeler, notlar, kullanıcının oluşturduğu her şey. nookdb bu işi üstlenir.',
  ],
  ["<h3>It's a file, not a service</h3>", '<h3>Sunucu değil, dosya</h3>'],
  [
    "Your data sits in a single file, <code>app.db</code>, on the user's computer. There is nothing to host, no account to create, and it works with no internet.",
    "Veriler kullanıcının bilgisayarında tek bir dosyada, <code>app.db</code>'de durur. Sunucu kurmana ya da hesap açmana gerek yok, internet olmadan da çalışır.",
  ],
  ['<h3>You describe your data once</h3>', '<h3>Verinin yapısını bir kez tanımlarsın</h3>'],
  [
    "A few lines say what a to-do or a note looks like. Your editor's autocomplete comes from them, and so does the check that stops bad data from being saved.",
    'Bir görevin ya da notun hangi alanlardan oluştuğunu birkaç satırla yazarsın. Editördeki otomatik tamamlama da, hatalı verinin kaydedilmesini engelleyen kontrol de bu tanımdan gelir.',
  ],
  ['<h3>Windows keep themselves current</h3>', '<h3>Pencereler kendiliğinden güncel kalır</h3>'],
  [
    'Ask for a list with <code>live()</code> and it redraws whenever the data changes, no matter which window made the change. You never write "refresh".',
    'Listeyi <code>live()</code> ile alırsan veri her değiştiğinde kendini yeniden çizer; değişikliği hangi pencerenin yaptığı fark etmez. Yenileme kodu yazmana hiç gerek kalmaz.',
  ],
  [
    "<h3>New to Electron? Four words you'll run into</h3>",
    "<h3>Electron'a yeni misin? Karşına çıkacak dört terim</h3>",
  ],
  [
    'Electron is what lets a website be a desktop app. These are its parts, and where each one is on the drawing above.',
    'Electron, bir web sitesini masaüstü uygulamasına dönüştürür. Parçaları şunlar; her birinin yukarıdaki çizimde nereye denk geldiği de yanında.',
  ],
  ['<dt>Main process</dt>', '<dt>Ana süreç <small>"main process"</small></dt>'],
  [
    'The part of your app that runs in the background. It is allowed to touch files, so the database lives here.<i>on the drawing: the nook</i>',
    'Uygulamanın arka planda çalışan kısmı. Dosyalara erişebildiği için veritabanı burada çalışır.<i>çizimde: gömme dolap</i>',
  ],
  [
    '<dt>Window <small>also called "renderer"</small></dt>',
    '<dt>Pencere <small>"renderer" da denir</small></dt>',
  ],
  [
    'What the user sees. It is a web page, so on its own it cannot open a file.<i>on the drawing: the rooms</i>',
    'Kullanıcının gördüğü kısım. Aslında bir web sayfası olduğu için kendi başına dosya açamaz.<i>çizimde: odalar</i>',
  ],
  [
    "A small script that runs before a window's page loads. It is the doorway between that window and the main process.<i>on the drawing: the doors</i>",
    'Pencerenin sayfası yüklenmeden önce çalışan küçük bir betik. Pencere ile ana süreç arasında kapı görevi görür.<i>çizimde: kapılar</i>',
  ],
  [
    'The messages windows and the main process send each other. Normally you write every one by hand. nookdb sends them for you.<i>on the drawing: the red lines</i>',
    'Pencerelerle ana sürecin birbirine gönderdiği mesajlar. Normalde her birini tek tek elle yazarsın; nookdb bunu senin yerine halleder.<i>çizimde: kırmızı çizgiler</i>',
  ],

  // ── 02 Try it ──
  ['<b>02</b> Try it', '<b>02</b> Dene'],
  ['Two windows, one list', 'İki pencere, tek liste'],
  [
    "Tick a box or add a to-do in either window and watch the other one. Underneath, you'll see the three things that happen each time.",
    'Pencerelerden birinde bir kutuyu işaretle ya da yeni görev ekle, sonra öbür pencereye bak. Altta, her seferinde arka planda olan üç adımı görebilirsin.',
  ],
  ['placeholder="What needs doing?"', 'placeholder="Ne yapılacak?"'],
  ['aria-label="New to-do in window 1"', 'aria-label="1. pencereye yeni görev"'],
  ['aria-label="New to-do in window 2"', 'aria-label="2. pencereye yeni görev"'],
  ['<button type="submit">Add</button>', '<button type="submit">Ekle</button>'],
  [
    '<small>1 · a window asks</small><b id="t1">Waiting for you</b><code id="t1c">tick a box, add or remove a to-do</code>',
    '<small>1 · pencere istek gönderir</small><b id="t1">Hamleni bekliyor</b><code id="t1c">bir kutuyu işaretle, görev ekle ya da sil</code>',
  ],
  [
    '<small>2 · the file is updated</small><b>app.db saves it</b><code>one file, kept by the main process</code>',
    "<small>2 · dosya güncellenir</small><b>app.db'ye yazılır</b><code>tek dosya, ana süreçte</code>",
  ],
  [
    '<small>3 · every window redraws</small><b>Both lists are current</b>',
    '<small>3 · bütün pencereler yeniden çizilir</small><b>İki liste de güncel</b>',
  ],
  [
    'A simulation running in this page, slowed down so you can follow it. The real round trip takes a few milliseconds.',
    'Bu sayfada çalışan bir simülasyon; takip edebilmen için yavaşlatıldı. Gerçekte bu gidiş-dönüş birkaç milisaniye sürüyor.',
  ],
  [
    '<button type="button" id="reset">Start over</button>',
    '<button type="button" id="reset">Baştan başlat</button>',
  ],
  ['<h3>And here is the real thing</h3>', '<h3>Gerçek uygulamada da aynısı</h3>'],
  [
    'The to-do example from the repository, given a stylesheet to match this page and running as an actual Electron app: two windows, one database file. Below are screenshots taken from it before and after one click, played back slowly.',
    'Depodaki görev listesi örneği; bu sayfaya uysun diye stil verildi ve gerçek bir Electron uygulaması olarak çalışıyor: iki pencere, tek veritabanı dosyası. Aşağıda tek bir tıklamadan önce ve sonra alınmış ekran görüntüleri yavaş oynatılıyor.',
  ],
  ['<span>Screenshots of the real app</span>', '<span>Gerçek uygulamadan ekran görüntüleri</span>'],
  // English names inside an uppercased label: keep English casing rules (Windows, not WİNDOWS).
  [
    '<span>examples/electron-todo · Electron 30 · Windows 11</span>',
    '<span lang="en">examples/electron-todo · Electron 30 · Windows 11</span>',
  ],
  [
    'alt="Window 1 of the to-do example. Three items; the first, Write the schema, is ticked and struck through. The count reads 3 items, 2 unfinished."',
    'alt="Görev listesi örneğinin 1. penceresi. Üç görev var; ilki, Şemayı yaz, işaretli ve üstü çizili. Sayaçta 3 görev · 2 bekliyor yazıyor."',
  ],
  [
    'alt="Window 2, showing the same list: Write the schema is struck through here too, and the count reads 3 items, 2 unfinished."',
    'alt="Aynı listeyi gösteren 2. pencere: Şemayı yaz burada da üstü çizili, sayaçta yine 3 görev · 2 bekliyor yazıyor."',
  ],
  ['<small>main process</small>', '<small>ana süreç</small>'],
  [
    '<b>About 4 ms</b> from the click in window 1 to window 2 showing it, measured in this app (median of 7 clicks; the slowest took 7 ms). The playback above is slowed down so you can follow it.',
    '<b>Yaklaşık 4 ms:</b> 1. pencerede tıklandıktan sonra 2. pencerenin bunu göstermesi bu kadar sürüyor (bu uygulamada 7 tıklamanın medyanı, en yavaşı 7 ms). Yukarıdaki oynatma, takip edebilmen için yavaşlatıldı.',
  ],
  [
    '<button type="button" id="replay">Play it again</button>',
    '<button type="button" id="replay">Tekrar oynat</button>',
  ],
  [
    '<b>1 · ticked here</b>The box is ticked in window 1. Its code saves the change and does nothing else.',
    '<b>1 · burada işaretlendi</b>Kutu 1. pencerede işaretleniyor. Bu penceredeki kod değişikliği kaydediyor, o kadar.',
  ],
  [
    '<b>2 · followed on its own</b>Window 2 strikes the item through. Nothing in its code listens for an event; it reads a live list.',
    '<b>2 · öbürü kendiliğinden güncellendi</b>2. pencere görevin üstünü çiziyor. Kodunda dinlenen bir olay yok; sadece canlı bir listeyi okuyor.',
  ],
  [
    '<b>3 · the count follows too</b>It is worked out from the same live list, so it is never out of date.',
    '<b>3 · sayaç da güncellendi</b>Sayaç da aynı canlı listeden hesaplandığı için hiçbir zaman geride kalmaz.',
  ],
  ['<p class="fine">Source: ', '<p class="fine">Kaynak: '],

  // ── 03 Why ──
  ['<b>03</b> Why', '<b>03</b> Neden'],
  ['What you would write without it', 'nookdb olmasa ne yazardın?'],
  [
    'A window cannot open a file, so the usual setup is a database in the main process plus a hand-written message for every question a window might ask. Here is one to-do list built that way, next to the same list with nookdb.',
    "Pencere dosya açamadığı için genelde şöyle yapılır: veritabanı ana süreçte açılır, pencerenin ihtiyaç duyduğu her sorgu için de elle bir IPC mesajı yazılır. Aşağıda bu yöntemle yazılmış bir görev listesi, yanında da aynı listenin nookdb'li hali var.",
  ],
  [
    '<b>Without nookdb</b> · three files to keep in step',
    '<b>nookdb olmadan</b> · senkron tutman gereken üç dosya',
  ],
  [
    'The other two files are folded. Open them to see the rest.',
    'Diğer iki dosya kapalı, gerisini görmek için aç.',
  ],
  ['17 LINES', '17 SATIR'],
  ['8 LINES', '8 SATIR'],
  ['7 LINES', '7 SATIR'],
  [
    '<b>With nookdb</b> · one line where you need the data',
    '<b>nookdb ile</b> · veriye nerede ihtiyacın varsa orada tek satır',
  ],
  ['src/App.tsx · read the list, kept current', 'src/App.tsx · listeyi oku, hep güncel'],
  ['src/App.tsx · change it', 'src/App.tsx · değiştir'],
  [
    '<b>32 lines of plumbing for three questions</b>, and about six more across the three files for each new one. With nookdb the setup below is written once, and a new question is one line.',
    "<b>Üç sorgu için 32 satır ara kod</b>, her yeni sorgu için de üç dosyaya dağılmış altı satır daha. nookdb'de aşağıdaki kurulumu bir kez yaparsın; sonrasında her yeni sorgu tek satır.",
  ],

  // ── 04 Setup ──
  ['<b>04</b> Setup', '<b>04</b> Kurulum'],
  [
    'You need an Electron app that already opens a window. Every block below is a whole file or a whole command, so you can copy it as it is.',
    'Pencere açan bir Electron uygulaman varsa hazırsın. Aşağıdaki her blok bir dosyanın ya da komutun tamamı, olduğu gibi kopyalayabilirsin.',
  ],
  ['<h3>Where things go</h3>', '<h3>Hangi dosya nereye</h3>'],
  ['<i>step ', '<i>adım '],
  ['<h3>What you need</h3>', '<h3>Gerekenler</h3>'],
  ['<li><b>Node 22</b> or newer</li>', '<li><b>Node 22</b> veya üstü</li>'],
  ['<li><b>Electron 28</b> or newer</li>', '<li><b>Electron 28</b> veya üstü</li>'],
  [
    '<li><b><code>"type": "module"</code></b> in your <code>package.json</code>. nookdb is loaded with <code>import</code>, not <code>require</code></li>',
    '<li><code>package.json</code> dosyasında <b><code>"type": "module"</code></b>. nookdb <code>require</code> ile değil, <code>import</code> ile yüklenir</li>',
  ],
  [
    '<li>Nothing to compile: the package comes ready-built for Windows, macOS and Linux, on x64 and arm64</li>',
    '<li>Derleme gerekmez: paket Windows, macOS ve Linux için, x64 ve arm64 üzerinde önceden derlenmiş gelir</li>',
  ],
  [
    '<li>React is optional. There are helpers for Vue, Svelte and Solid too</li>',
    '<li>React şart değil. Vue, Svelte ve Solid için de yardımcılar var</li>',
  ],
  [
    '<li>If a bundler builds your main process, keep <code>nookdb</code> out of the bundle: it loads a ready-built file from its own folder. In electron-vite that is <code>externalizeDepsPlugin()</code></li>',
    "<li>Ana süreci bir bundler ile paketliyorsan <code>nookdb</code>'yi bundle'ın dışında tut, çünkü kendi klasöründeki önceden derlenmiş dosyayı yükler. electron-vite'ta bunun için <code>externalizeDepsPlugin()</code> var</li>",
  ],
  ['<h3>Install it</h3>', '<h3>Paketleri kur</h3>'],
  [
    'Run this in your project folder. Not using React? Swap the last package for <code>@nookdb/vue</code>, <code>@nookdb/svelte</code> or <code>@nookdb/solid</code>, or leave it out.',
    'Proje klasöründe şunu çalıştır. React kullanmıyorsan son paketin yerine <code>@nookdb/vue</code>, <code>@nookdb/svelte</code> ya da <code>@nookdb/solid</code> yaz, ya da hiç ekleme.',
  ],
  ['<h3>Describe your data</h3>', '<h3>Verinin yapısını tanımla</h3>'],
  [
    'This is the schema: a list of what you store and what each thing looks like. Here it is one collection, <code>todos</code>. Both the main process and your windows import this file, so it imports from <code>nookdb/schema</code>, the part of nookdb that is safe to load in a window.',
    `Buna şema diyoruz: neleri sakladığını ve her birinin hangi alanlardan oluştuğunu listeler. Burada tek bir koleksiyon var: <code>todos</code>. Bu dosyayı hem ana süreç hem de pencereler import eder; bu yüzden nookdb'nin pencerede güvenle yüklenebilen kısmından, <code>nookdb/schema</code>'dan import ediyor.`,
  ],
  ['// The id is filled in for you.', '// id otomatik atanır.'],
  ['// Makes "find by done" fast.', '// "done" alanına göre aramayı hızlandırır.'],
  ['<h3>Open the database in the main process</h3>', '<h3>Veritabanını ana süreçte aç</h3>'],
  [
    'This is the only place the file is opened. <code>allowCollections</code> says what your windows may use: until you list a collection, a window gets nothing from it. <code>host.attach(win)</code> gives a window its own line to the database, and gives it a fresh one after a reload.',
    'Dosya yalnızca burada açılır. <code>allowCollections</code> pencerelerin neyi kullanabileceğini belirler: bir koleksiyonu listeye eklemediğin sürece pencere ondan hiçbir şey alamaz. <code>host.attach(win)</code> pencereyi veritabanına bağlar, sayfa yenilendiğinde bağlantıyı da yeniden kurar.',
  ],
  [
    '// Windows may use these collections and nothing else.',
    '// Pencereler yalnızca bu koleksiyonları kullanabilir.',
  ],
  [
    '// userData is the folder Electron gives your app.',
    "// userData, Electron'un uygulamana ayırdığı klasör.",
  ],
  ['// lets the preload load nookdb', "// preload'un nookdb'yi yükleyebilmesi için"],
  ['// one line per window', '// her pencere için tek satır'],
  ['<h3>Add the doorway</h3>', '<h3>Preload dosyasını ekle</h3>'],
  [
    'This is the whole file. It hands the window its line to the database and does nothing else.',
    'Dosyanın tamamı bu kadar. Pencereyi veritabanına bağlar, başka bir şey yapmaz.',
  ],
  ['<h3>Use it in your window</h3>', '<h3>Pencerede kullan</h3>'],
  [
    'Connect once when the page starts. You get back <code>db</code>, and from then on you use it like any other object.',
    'Sayfa açılırken bir kez bağlan. Sana bir <code>db</code> nesnesi döner; bundan sonra onu sıradan bir nesne gibi kullanırsın.',
  ],
  [
    '// RemoteDatabase gives you autocomplete for db.todos and its fields.',
    '// RemoteDatabase sayesinde db.todos ve alanları otomatik tamamlanır.',
  ],
  [
    '// Always the current list. Redraws when any window changes it.',
    '// Liste hep güncel. Herhangi bir pencere değiştirdiğinde yeniden çizilir.',
  ],
  [
    'To change the list, call <code>db.todos.insert</code>, <code>update</code> or <code>delete</code> from any handler; the cheat sheet below has each one. Using Vue, Svelte or Solid? The cheat sheet has their one line too. No framework at all? Use <code>db.todos.live().subscribe(draw)</code> instead of <code>useLive</code>.',
    'Listeyi değiştirmek için herhangi bir olay işleyicisinden <code>db.todos.insert</code>, <code>update</code> ya da <code>delete</code> çağırman yeterli; hepsi aşağıdaki hızlı başvuruda. Vue, Svelte ya da Solid mi kullanıyorsun? Onların tek satırı da hızlı başvuruda. Hiç framework kullanmıyorsan <code>useLive</code> yerine <code>db.todos.live().subscribe(draw)</code> kullan.',
  ],
  ["<b>that's the whole setup</b>", '<b>kurulum bu kadar</b>'],
  [
    'Step 4 never changes again, and step 3 only grows by a window or a collection name. Everything you add to your app from here is more lines like the ones in step 5. A complete working app is in <a href="https://github.com/nookwright/nookdb/tree/main/examples/electron-todo">examples/electron-todo</a>.',
    '4. adıma bir daha dokunmazsın, 3. adıma da yalnızca yeni bir pencere ya da koleksiyon adı eklersin. Uygulamana bundan sonra ekleyeceğin her şey, 5. adımdakine benzer satırlardan ibaret. Eksiksiz çalışan bir örnek uygulama <a href="https://github.com/nookwright/nookdb/tree/main/examples/electron-todo">examples/electron-todo</a> klasöründe.',
  ],
  [
    '<p class="hand">building with an AI assistant?</p>',
    '<p class="hand">yapay zekâyla mı kod yazıyorsun?</p>',
  ],
  [
    '<h3>Give it this before you ask for anything</h3>',
    '<h3>İşe başlamadan önce ona bunu ver</h3>',
  ],
  // The link after it is already rewritten to ../llms.txt by the head rules.
  [
    `A short briefing for Cursor, Copilot or whichever assistant you use. It covers the setup, every method, and the things nookdb does not do, so the assistant stops guessing and stops writing IPC code you don't need. The same text is at `,
    `Cursor, Copilot ya da hangi asistanı kullanıyorsan ona verebileceğin kısa bir özet. Kurulumu, bütün metotları ve nookdb'nin yapmadığı şeyleri anlatıyor; böylece asistan tahminle iş yapmaz, gereksiz IPC kodu da yazmaz. Asistanlar İngilizceyi en iyi anladığı için özet İngilizce. Aynı metin şu adreste de var: `,
  ],
  [
    '<button type="button" class="btn" id="copy-ai">Copy the briefing</button>',
    '<button type="button" class="btn" id="copy-ai">Özeti kopyala</button>',
  ],
  ["<summary>See what's in it</summary>", '<summary>İçinde neler var?</summary>'],

  // ── 05 Cheat sheet ──
  ['<b>05</b> Cheat sheet', '<b>05</b> Hızlı başvuru'],
  ['Everything you can do with it', 'Yapabileceğin her şey'],
  [
    'The lines you will write most, ready to copy. They use the <code>todos</code> collection from the setup; yours work the same way under their own names.',
    'En sık yazacağın satırlar, kopyalamaya hazır. Hepsi kurulumdaki <code>todos</code> koleksiyonunu kullanıyor; kendi koleksiyonların da aynı şekilde çalışır.',
  ],
  ['>Saving and changing</h3>', '>Kaydetme ve güncelleme</h3>'],
  [
    '<b>Add something</b><small>The id and anything with a default are filled in for you.</small>',
    '<b>Kayıt ekle</b><small>id ve varsayılan değeri olan alanlar otomatik doldurulur.</small>',
  ],
  ["{ title: 'Buy milk' }", "{ title: 'Süt al' }"],
  ["{ id, title: 'Buy milk' }", "{ id, title: 'Süt al' }"],
  [
    '<b>Change something</b><small>Only the fields you pass are changed. The rest stay as they were. Every match changes in one step, or none does.</small>',
    '<b>Kaydı güncelle</b><small>Sadece verdiğin alanlar değişir, diğerleri olduğu gibi kalır. Eşleşen bütün kayıtlar tek adımda değişir, ya da hiçbiri değişmez.</small>',
  ],
  [
    '<b>Remove something</b><small>Removes everything that matches and tells you how many.</small>',
    '<b>Kaydı sil</b><small>Eşleşen bütün kayıtları siler ve kaç tane sildiğini döndürür.</small>',
  ],
  ['>Reading</h3>', '>Okuma</h3>'],
  [
    '<b>Get a list</b><small>Leave the brackets empty to get everything.</small>',
    '<b>Liste al</b><small>Hepsini almak için parantezin içini boş bırak.</small>',
  ],
  [
    '<b>A list that redraws itself, in React</b><small>Takes the same filters and options as <code>find</code>.</small>',
    "<b>React'te kendini güncelleyen liste</b><small><code>find</code> ile aynı filtreleri ve seçenekleri alır.</small>",
  ],
  [
    `<b>Change several things at once</b><small>Everything inside happens, or none of it does. Works from a window too.</small>`,
    `<b>Birkaç değişikliği birlikte yap</b><small>İçindeki işlemlerin ya hepsi uygulanır ya hiçbiri. Pencereden de çalışır.</small>`,
  ],
  [`{ title: 'Next step' }`, `{ title: 'Sonraki adım' }`],
  [
    `Show the rest<span>counters and lists, add or replace, one item, sorting and paging, comparisons and either-or, links, totals and search, live counts, undo, Vue, Svelte and Solid, errors, migrations, encryption, backups and exports, field types</span>`,
    `Gerisini göster<span>sayaçlar ve listeler, upsert, tek kayıt, sıralama ve sayfalama, karşılaştırma ve "veya" koşulları, bağlantılar, toplamlar ve arama, canlı sayılar, geri alma, Vue, Svelte ve Solid, hatalar, migration'lar, şifreleme, yedekleme ve dışa aktarma, alan tipleri</span>`,
  ],
  ['>More ways to change</h3>', '>Diğer güncelleme yöntemleri</h3>'],
  [
    '<b>Count up, or add to a list</b><small>Shown on a <code>posts</code> collection with a <code>views</code> number and a <code>tags</code> list. Also <code>$set</code>, <code>$unset</code> and <code>$pull</code>.</small>',
    '<b>Sayacı artır ya da listeye ekle</b><small>Örnek, sayısal <code>views</code> alanı ve <code>tags</code> listesi olan bir <code>posts</code> koleksiyonu. Diğerleri: <code>$set</code>, <code>$unset</code> ve <code>$pull</code>.</small>',
  ],
  ["$push: { tags: 'draft' }", "$push: { tags: 'taslak' }"],
  [
    '<b>Add it, or replace it if it is there</b><small>Matches on the id. A replaced item is replaced whole: fields you leave out get their defaults.</small>',
    '<b>Ekle ya da değiştir (upsert)</b><small>id üzerinden eşleşir. Var olan kaydın tamamı değiştirilir: vermediğin alanlar varsayılan değerlerine döner.</small>',
  ],
  ["// 'inserted' or 'replaced'", "// 'inserted' ya da 'replaced'"],
  ['>More ways to read</h3>', '>Diğer okuma yöntemleri</h3>'],
  [
    '<b>Get one thing</b><small>Gives you the first match, or <code>null</code> if there is none.</small>',
    '<b>Tek kayıt al</b><small>İlk eşleşeni döndürür, hiç yoksa <code>null</code>.</small>',
  ],
  ['<div><b>Count</b></div>', '<div><b>Kayıt say</b></div>'],
  [
    '<b>Sort it, or get one page of it</b><small>Works on <code>find</code>, <code>findOne</code>, <code>count</code> and <code>live</code>.</small>',
    "<b>Sırala ya da sayfa sayfa al</b><small><code>find</code>, <code>findOne</code>, <code>count</code> ve <code>live</code>'da çalışır.</small>",
  ],
  [
    '<b>Compare instead of match</b><small>Shown on a <code>products</code> collection with a <code>price</code> number. Also ',
    '<b>Büyüktür, küçüktür, aralık</b><small>Örnek, sayısal <code>price</code> alanı olan bir <code>products</code> koleksiyonu. Diğer operatörler: ',
  ],
  [
    '. Ranges work on numbers, text and dates.</small>',
    '. Aralık sorguları sayılarda, metinlerde ve tarihlerde çalışır.</small>',
  ],
  [
    '<b>Match this or that</b><small><code>$or</code> and <code>$and</code> take a list of filters and nest. <code>$startsWith</code> matches the start of a text; on a list field, <code>$contains</code> and <code>$all</code> match items in it.</small>',
    '<b>Veya / ve koşulları</b><small><code>$or</code> ve <code>$and</code> bir filtre listesi alır, iç içe de kullanılabilir. <code>$startsWith</code> metnin başına bakar; liste alanlarında <code>$contains</code> ve <code>$all</code> listedeki değerleri arar.</small>',
  ],
  ["$startsWith: 'Urgent'", "$startsWith: 'Acil'"],
  [
    '<b>See how a query ran</b><small>In a Node script that opened the file with <code>open()</code>, not from a window. Tells you which index answered and how many items were read.</small>',
    '<b>Sorgunun nasıl çalıştığını gör</b><small>Dosyayı <code>open()</code> ile açan bir Node betiğinde çalışır, pencereden çalışmaz. Hangi indeksin kullanıldığını ve kaç kaydın okunduğunu söyler.</small>',
  ],
  [`>Links, totals and search</h3>`, `>Bağlantılar, toplamlar ve arama</h3>`],
  [
    `<b>Read linked items together</b><small>Shown on <code>posts</code> whose <code>authorId: s.ref('users')</code> points at a user. <code>include</code> adds the author to each post. Deleting a user is refused while posts point at it, unless you choose to cascade or clear the link.</small>`,
    `<b>Bağlı kayıtları birlikte oku</b><small>Örnek, <code>authorId: s.ref('users')</code> alanı bir kullanıcıyı gösteren <code>posts</code> koleksiyonu. <code>include</code> her gönderiye yazarını ekler. Gönderisi olan bir kullanıcıyı silmek reddedilir; istersen silmeyi gönderilere de yaydırabilir (cascade) ya da bağlantıyı <code>null</code> yaptırabilirsin.</small>`,
  ],
  [
    `<b>Count and add up by group</b><small>Shown on <code>orders</code>. Worked out inside the database; only the totals come back. Also <code>avg</code>, <code>min</code> and <code>max</code>, and <code>liveAggregate</code> for a chart that keeps itself current.</small>`,
    `<b>Gruplara göre say ve topla</b><small>Örnek, bir <code>orders</code> koleksiyonu. Hesap veritabanının içinde yapılır, geriye yalnızca toplamlar döner. Diğerleri: <code>avg</code>, <code>min</code> ve <code>max</code>; kendini güncel tutan bir grafik için de <code>liveAggregate</code>.</small>`,
  ],
  [
    `<b>Search text</b><small>Mark fields with <code>.searchable()</code>. Best matches first, ignoring case and accents, so <code>istanbul</code> finds "İstanbul'da". Also <code>"exact phrase"</code>, <code>prefix*</code> and <code>-without</code>.</small>`,
    `<b>Metinde ara</b><small>Alanları <code>.searchable()</code> ile işaretle. En iyi eşleşmeler önce gelir; büyük-küçük harf ve aksan önemsenmez, yani <code>istanbul</code> araması "İstanbul'da"yı da bulur. Ayrıca <code>"tam ifade"</code>, <code>önek*</code> ve <code>-hariç</code>.</small>`,
  ],
  ['>Staying up to date</h3>', '>Güncel kalmak</h3>'],
  [
    '<b>A live list without React</b><small>Your function runs now and again after every change.</small>',
    '<b>React olmadan canlı liste</b><small>Fonksiyonun hemen bir kez çalışır, sonra her değişiklikte tekrar.</small>',
  ],
  ['// later: stop();', '// durdurmak için: stop();'],
  [
    '<b>The same in Vue, Svelte or Solid</b><small>From <code>@nookdb/vue</code>, <code>@nookdb/svelte</code> and <code>@nookdb/solid</code>. Each stops the query when the component goes away.</small>',
    `<b>Vue, Svelte ya da Solid'de aynısı</b><small><code>@nookdb/vue</code>, <code>@nookdb/svelte</code> ve <code>@nookdb/solid</code> paketlerinden. Bileşen ekrandan kalkınca sorgu da durur.</small>`,
  ],
  [
    `<b>A live number, or one item</b><small>Counted inside the database, so no items are sent to the window. They redraw only when the value changes.</small>`,
    `<b>Canlı bir sayı ya da tek kayıt</b><small>Sayım veritabanının içinde yapılır, pencereye kayıt gönderilmez. Yalnızca değer değişince yeniden çizilir.</small>`,
  ],
  [`// null once removed`, `// kayıt silinince null`],
  [
    `<b>Undo and redo</b><small>Turn it on with <code>undo: true</code> where you open the database. One step per save or transaction. <code>useUndo</code> is in <code>@nookdb/react</code> and <code>@nookdb/vue</code>.</small>`,
    `<b>Geri al ve yinele</b><small>Veritabanını açtığın yerde <code>undo: true</code> ile açılır. Her kayıt ya da transaction bir adımdır. <code>useUndo</code>, <code>@nookdb/react</code> ve <code>@nookdb/vue</code> paketlerinde.</small>`,
  ],
  [`&gt;Undo&lt;/button&gt;`, `&gt;Geri al&lt;/button&gt;`],
  ['>When things go wrong, and keeping data safe</h3>', '>Hata yönetimi ve verinin güvenliği</h3>'],
  [
    '<b>Catch a save that was refused</b><small>Shown on a <code>users</code> collection whose <code>email</code> must be an email and unique. Every error has its own type, so you never compare message text.</small>',
    '<b>Reddedilen kaydı yakala</b><small>Örnek, <code>email</code> alanı geçerli ve benzersiz bir e-posta olması gereken bir <code>users</code> koleksiyonu. Her hatanın kendi tipi olduğu için mesaj metinlerini karşılaştırmana gerek kalmaz.</small>',
  ],
  ["show('That is not an email')", "show('Geçerli bir e-posta değil')"],
  ["show('Already in use')", "show('Bu e-posta zaten kullanılıyor')"],
  [
    '<b>Change saved data when your app updates</b><small>A migration runs once, in its own transaction, before <code>openHost</code> or <code>open</code> finishes. One that fails leaves no trace.</small>',
    `<b>Uygulama güncellenince kayıtlı veriyi değiştir</b><small>Bir migration, <code>openHost</code> ya da <code>open</code> tamamlanmadan önce, kendi transaction'ı içinde bir kez çalışır. Başarısız olan migration hiçbir iz bırakmaz.</small>`,
  ],
  [
    `<b>Encrypt the file</b><small><code>key</code> is 32 bytes you keep outside the database, for example sealed with Electron's <code>safeStorage</code>. Windows never see it. A wrong key is refused when the file opens.</small>`,
    `<b>Dosyayı şifrele</b><small><code>key</code>, veritabanının dışında sakladığın 32 baytlık anahtar; örneğin Electron'un <code>safeStorage</code>'ı ile korunarak saklanan. Pencereler onu hiç görmez. Yanlış anahtar, dosya açılırken reddedilir.</small>`,
  ],
  ["{ title: 'Welcome' }", "{ title: 'Hoş geldin' }"],
  [
    '<b>Back up and restore</b><small>From a terminal, while your app is closed. The file can be open in only one place at a time.</small>',
    '<b>Yedekle ve geri yükle</b><small>Uygulama kapalıyken terminalden yapılır. Dosya aynı anda yalnızca bir yerde açık olabilir.</small>',
  ],
  [
    `<b>Look inside a database file</b><small>Prints the file size, the migrations that ran, and how many items each collection holds. For a closer look, <code>studio</code> opens the file in your browser: browse, filter and see how each query runs.</small>`,
    `<b>Veritabanı dosyasının içine bak</b><small>Dosya boyutunu, çalışmış migration'ları ve her koleksiyondaki kayıt sayısını yazdırır. Daha yakından bakmak için <code>studio</code> dosyayı tarayıcında açar: kayıtları gez, filtrele, her sorgunun nasıl çalıştığını gör.</small>`,
  ],
  [
    '<b>Export and import</b><small>JSON, JSON Lines or CSV, while your app is closed. Import checks every record against your schema (a built <code>.js</code> file) and writes all of them or none.</small>',
    '<b>Dışa ve içe aktar</b><small>JSON, JSON Lines ya da CSV; uygulama kapalıyken. İçe aktarma her kaydı şemana (derlenmiş bir <code>.js</code> dosyası) göre kontrol eder ve ya hepsini yazar ya hiçbirini.</small>',
  ],
  [
    '<b>Let an assistant read the file</b><small>An MCP server for desktop assistants and code editors. Read-only unless you pass <code>--write</code>. Also while your app is closed.</small>',
    '<b>Dosyayı bir asistana okut</b><small>Masaüstü asistanları ve kod editörleri için bir MCP sunucusu. <code>--write</code> vermediğin sürece yalnızca okur. Bu da uygulama kapalıyken çalışır.</small>',
  ],
  ['>Field types for your schema</h3>', '>Şemadaki alan tipleri</h3>'],
  [
    '<dd>A unique id, made for you on insert.</dd>',
    '<dd>Benzersiz id; kayıt eklenirken otomatik üretilir.</dd>',
  ],
  [
    '<dd>Text. Add <code>.email()</code>, <code>.min(n)</code>, <code>.max(n)</code> or <code>.regex(/…/)</code> to check it.</dd>',
    '<dd>Metin. Doğrulama için <code>.email()</code>, <code>.min(n)</code>, <code>.max(n)</code> ya da <code>.regex(/…/)</code> ekleyebilirsin.</dd>',
  ],
  [
    '<dd>A number. Add <code>.int()</code>, <code>.min(n)</code> or <code>.max(n)</code>.</dd>',
    '<dd>Sayı. <code>.int()</code>, <code>.min(n)</code> ya da <code>.max(n)</code> ekleyebilirsin.</dd>',
  ],
  ['<dd>True or false.</dd>', '<dd><code>true</code> ya da <code>false</code>.</dd>'],
  [
    '<dd>A date and time, kept as text like <code>2026-05-30T10:00:00.000Z</code>. Save <code>date.toISOString()</code>; wrap what you read in <code>new Date(…)</code>.</dd>',
    '<dd>Tarih ve saat; <code>2026-05-30T10:00:00.000Z</code> gibi metin olarak saklanır. <code>date.toISOString()</code> kaydet, okuduğunu <code>new Date(…)</code> ile çevir.</dd>',
  ],
  [
    "<dd>One of a fixed set, like <code>['admin', 'user']</code>.</dd>",
    "<dd><code>['admin', 'user']</code> gibi sabit bir listeden tek bir değer.</dd>",
  ],
  [
    '<dd>A list of one type, like <code>s.array(s.string())</code>.</dd>',
    '<dd>Aynı tipte değerlerden oluşan liste, örneğin <code>s.array(s.string())</code>.</dd>',
  ],
  [
    `<dd>The id of an item in another collection. Checked on every save; read it back with <code>include</code>.</dd>`,
    `<dd>Başka bir koleksiyondaki bir kaydın id'si. Her kayıtta kontrol edilir; <code>include</code> ile birlikte okunur.</dd>`,
  ],
  [
    `<dd>A file, such as a photo. Save it with <code>putAttachment</code>, read it with <code>getAttachment</code>.</dd>`,
    `<dd>Fotoğraf gibi bir dosya. <code>putAttachment</code> ile kaydet, <code>getAttachment</code> ile oku.</dd>`,
  ],
  [
    `<dd>On a text field: lets <code>search</code> find words in it.</dd>`,
    `<dd>Metin alanında: <code>search</code>'ün içindeki kelimeleri bulabilmesini sağlar.</dd>`,
  ],
  [
    `<dd>On a collection: adds <code>createdAt</code> and <code>updatedAt</code>, filled in for you.</dd>`,
    `<dd>Koleksiyon üzerinde: otomatik doldurulan <code>createdAt</code> ve <code>updatedAt</code> alanlarını ekler.</dd>`,
  ],
  [
    "<dd>The value to use when you don't give one. Works on any field.</dd>",
    '<dd>Değer verilmediğinde kullanılacak varsayılan. Her alanda kullanılabilir.</dd>',
  ],
  [
    '<dd>The field may be left out. <code>.nullable()</code> lets it be <code>null</code>.</dd>',
    '<dd>Alan hiç verilmeyebilir. <code>.nullable()</code> ise <code>null</code> değerine izin verir.</dd>',
  ],
  [
    `<dd>On a collection: makes filtering and sorting by that field fast. <code>.index(['a', 'b'])</code> indexes two fields together.</dd>`,
    `<dd>Koleksiyon üzerinde: o alana göre filtrelemeyi ve sıralamayı hızlandırır. <code>.index(['a', 'b'])</code> iki alanı birlikte indeksler.</dd>`,
  ],
  [
    '<dd>The same, and no two items may share the value.</dd>',
    '<dd>Aynısı, ayrıca iki kayıt aynı değere sahip olamaz.</dd>',
  ],
  [
    'The full reference, with every option, is in the <a href="/quick-start/">docs</a>.',
    'Tüm seçenekleriyle eksiksiz başvuru <a href="/quick-start/">belgelerde</a> (İngilizce).',
  ],

  // ── 06 Speed ──
  ['<b>06</b> Speed', '<b>06</b> Hız'],
  ['How fast is it?', 'Ne kadar hızlı?'],
  [
    'Measured against better-sqlite3, the usual choice for Electron, on the same data. The bars show operations per second, so longer is faster.',
    "Electron'da en yaygın seçenek olan better-sqlite3 ile aynı veri üzerinde karşılaştırıldı. Çubuklar saniyedeki işlem sayısını gösteriyor: uzun olan daha hızlı.",
  ],
  [
    'Each row has its own scale, so compare the two bars in a row, not bars across rows. The label under each name gives the ratio.',
    'Her satırın kendi ölçeği var; o yüzden farklı satırlardaki çubukları değil, aynı satırdaki iki çubuğu karşılaştır. Oranı her ismin altındaki etiket gösteriyor.',
  ],
  [
    ' · one run of <a href="https://github.com/nookwright/nookdb/tree/main/benchmarks">benchmarks/</a> in the repository. Read them as proportions, not promises.',
    ' · depodaki <a href="https://github.com/nookwright/nookdb/tree/main/benchmarks">benchmarks/</a> ile tek bir ölçüm. Sonuçları kesin rakam değil, oran olarak düşün.',
  ],
  [
    '<b></b>Each save is written safely to disk before your code continues.',
    '<b></b>Her kayıt, kodun devam etmeden önce diske güvenli şekilde yazılır.',
  ],
  [
    '<b></b>A lookup by id goes straight to the item; nothing is scanned.',
    '<b></b>id ile arama doğrudan kayda gider, hiçbir şey taranmaz.',
  ],
  [
    '<b></b>On a few hundred items you will not feel the difference either way.',
    '<b></b>Birkaç yüz kayıtta iki tarafta da farkı hissetmezsin.',
  ],
  [
    '<b></b>If your app counts big collections all the time, measure it with your own data.',
    '<b></b>Uygulaman büyük koleksiyonları sık sık sayıyorsa kendi verinle ölç.',
  ],

  // ── 07 Fit + FAQ ──
  ['<b>07</b> Is it for you?', '<b>07</b> Sana uygun mu?'],
  ['Is it right for your app?', 'Uygulamana uygun mu?'],
  [
    'nookdb is for the data a desktop app keeps about itself. It is deliberately small, so here is where it fits, where another tool will serve you better, and short answers to the usual questions.',
    'nookdb, masaüstü uygulamalarının kendi verileri için yapıldı ve bilerek küçük tutuldu. Aşağıda nerede işe yaradığını, nerede başka bir aracın daha iyi olacağını ve sık sorulan soruların kısa cevaplarını bulabilirsin.',
  ],
  ['<h3>A good fit when…</h3>', '<h3>Doğru seçim, eğer…</h3>'],
  [
    `<li><b>You are building an Electron or Tauri app</b> and its data stays on the user's computer.</li>`,
    `<li><b>Electron ya da Tauri uygulaması geliştiriyorsan</b> ve veriler kullanıcının bilgisayarında kalıyorsa.</li>`,
  ],
  [
    '<li><b>You store app-sized data:</b> settings, lists, notes, drafts, history, the state behind your screens.</li>',
    '<li><b>Uygulama ölçeğinde veri tutuyorsan:</b> ayarlar, listeler, notlar, taslaklar, geçmiş, ekranlarının durumu.</li>',
  ],
  [
    '<li><b>You have more than one window,</b> or expect to, and they should all show the same thing.</li>',
    '<li><b>Birden fazla pencere varsa</b> (ya da olacaksa) ve hepsi aynı veriyi göstermeliyse.</li>',
  ],
  [
    '<li><b>You would rather not write SQL</b> or message-passing code, and you like autocomplete that knows your data.</li>',
    '<li><b>SQL ya da mesajlaşma kodu yazmak istemiyorsan</b> ve verini tanıyan otomatik tamamlamayı seviyorsan.</li>',
  ],
  ['<h3>Pick something else when…</h3>', '<h3>Başka bir şey seç, eğer…</h3>'],
  [
    `<li><b>You need SQL:</b> joins across any fields, ad-hoc reports, nested data. nookdb has links and totals, not a query language. Use <a href="https://github.com/WiseLibs/better-sqlite3">better-sqlite3</a>.</li>`,
    `<li><b>SQL gerekiyorsa:</b> istediğin alanlar arasında JOIN, anlık raporlar, alt sorgular. nookdb'de bağlantılar ve toplamlar var, bir sorgu dili yok. <a href="https://github.com/WiseLibs/better-sqlite3">better-sqlite3</a> kullan.</li>`,
  ],
  [
    `<li><b>Your app is a website</b> or a PWA, not a desktop app. Use <a href="https://dexie.org/">Dexie</a>.</li>`,
    `<li><b>Uygulaman masaüstü uygulaması değil de</b> bir web sitesi ya da PWA ise. <a href="https://dexie.org/">Dexie</a> kullan.</li>`,
  ],
  [
    `<li><b>Data must sync between devices</b> or to a server, out of the box. Use <a href="https://rxdb.info/">RxDB</a>.</li>`,
    `<li><b>Veriler hazır bir çözümle cihazlar arasında</b> ya da bir sunucuyla senkronize edilmesi gerekiyorsa. <a href="https://rxdb.info/">RxDB</a> kullan.</li>`,
  ],
  [
    '<li><b>You count very large collections constantly.</b> See the speed section above.</li>',
    '<li><b>Çok büyük koleksiyonları sürekli sayıyorsan.</b> Yukarıdaki hız bölümüne göz at.</li>',
  ],
  ['>Questions people ask</h3>', '>Sık sorulan sorular</h3>'],
  [
    '<summary>Which filters are fast?</summary>',
    '<summary>Hangi filtreler hızlı çalışır?</summary>',
  ],
  [
    "Filters on an indexed field: an exact match like <code>{ done: false }</code> with <code>.index('done')</code>, <code>$in</code>, a range such as <code>$gt</code> or <code>$lt</code>, and <code>$startsWith</code>. A sort with a <code>limit</code> on an indexed field also stops early. An index on two fields, <code>.index(['authorId', 'createdAt'])</code>, serves a match on the first and a range or sort on the second. Anything else reads each item in the collection; <code>explain()</code> tells you which happened.",
    "İndeksli bir alan üzerindeki filtreler: <code>.index('done')</code> tanımlıyken <code>{ done: false }</code> gibi birebir eşleşme, <code>$in</code>, <code>$gt</code> ya da <code>$lt</code> gibi bir aralık ve <code>$startsWith</code>. İndeksli bir alana göre <code>limit</code> ile sıralama da gereğinden fazla okumaz. İki alanlı bir indeks, <code>.index(['authorId', 'createdAt'])</code>, ilk alanda eşleşmeyi, ikincisinde aralığı ya da sıralamayı karşılar. Bunların dışındaki her şey koleksiyondaki kayıtları tek tek okur; hangisinin olduğunu <code>explain()</code> söyler.",
  ],
  [
    '<summary>Can I import a lot of data at once?</summary>',
    '<summary>Tek seferde çok fazla veri aktarabilir miyim?</summary>',
  ],
  [
    'Yes, as one write. <code>npx @nookdb/cli import</code> reads a JSON, JSON Lines or CSV file, checks every record and saves them all in one transaction, and a migration or <code>db.transaction()</code> in a Node script can do the same from code. Saving items one by one from a window is slower: each save is its own safe write to disk (see "Save one item" in the speed chart). That is fine for things a user does, not for 100,000 rows.',
    'Evet, tek bir yazma işlemiyle. <code>npx @nookdb/cli import</code> bir JSON, JSON Lines ya da CSV dosyasını okur, her kaydı kontrol eder ve hepsini tek bir transaction içinde kaydeder; bir migration ya da Node betiğindeki <code>db.transaction()</code> da aynısını koddan yapabilir. Pencereden kayıtları tek tek kaydetmek daha yavaştır: her kayıt diske ayrı ve güvenli bir yazma işlemidir (hız grafiğindeki "Tek kayıt yaz" satırına bak). Kullanıcının yaptığı işlemler için bu yeterli, 100.000 satır için değil.',
  ],
  ['<summary>Why are my dates text?</summary>', '<summary>Tarihler neden metin?</summary>'],
  [
    'A date field holds a string like <code>2026-05-30T10:00:00.000Z</code>, and its type says so. Save <code>date.toISOString()</code> (a <code>.default(() =&gt; new Date())</code> is turned into text for you) and wrap what you read in <code>new Date(…)</code>. Because the text sorts in time order, sorting and ranges like <code>$gte</code> on dates work as expected.',
    'Tarih alanı <code>2026-05-30T10:00:00.000Z</code> gibi bir metin tutar, tipi de bunu söyler. <code>date.toISOString()</code> kaydet (<code>.default(() =&gt; new Date())</code> senin yerine metne çevrilir), okuduğunu da <code>new Date(…)</code> ile çevir. Bu metin zaman sırasına göre sıralandığı için tarih alanlarında sıralama ve <code>$gte</code> gibi aralık sorguları beklendiği gibi çalışır.',
  ],
  [
    '<summary>Who maintains it, and how stable is it?</summary>',
    '<summary>Kim geliştiriyor, ne kadar kararlı?</summary>',
  ],
  [
    `One maintainer, and 1.0 shipped in May 2026, so it is a young project. The API follows semver: nothing you use breaks within 2.x, and the breaking changes from 1.x are listed, with fixes, in the <a href="/guides/upgrading-to-2/">upgrade guide</a>. Every fix and change is in the <a href="https://github.com/nookwright/nookdb/blob/main/CHANGELOG.md">changelog</a>.`,
    `Tek bir geliştirici var ve 1.0 Mayıs 2026'da çıktı, yani proje henüz genç. API semver'e uyuyor: 2.x boyunca kullandığın hiçbir şey bozulmaz. 1.x'ten gelen kırıcı değişiklikler ve her biri için ne yapman gerektiği <a href="/guides/upgrading-to-2/">yükseltme rehberinde</a> (İngilizce). Bütün düzeltmeler ve değişiklikler <a href="https://github.com/nookwright/nookdb/blob/main/CHANGELOG.md">sürüm notlarında</a>.`,
  ],
  [
    '<summary>Do I need a server or an account?</summary>',
    '<summary>Sunucu ya da hesap gerekiyor mu?</summary>',
  ],
  [
    "No. nookdb is a package inside your app, and the data is a file on the user's computer. Nothing is hosted and nothing leaves the machine.",
    'Hayır. nookdb uygulamanın içinde çalışan bir paket, veriler de kullanıcının bilgisayarındaki bir dosya. Hiçbir şey bir sunucuda tutulmaz, hiçbir veri bilgisayardan dışarı çıkmaz.',
  ],
  [
    '<summary>Where exactly is the data stored?</summary>',
    '<summary>Veriler tam olarak nerede duruyor?</summary>',
  ],
  [
    "In one file, at the path you give when you open it. The setup above puts it in the folder Electron sets aside for your app's data (<code>app.getPath('userData')</code>), which is the right place for a real app.",
    "Açarken verdiğin yoldaki tek bir dosyada. Yukarıdaki kurulum dosyayı, Electron'un uygulama verileri için ayırdığı klasöre (<code>app.getPath('userData')</code>) koyuyor; gerçek bir uygulama için de doğru yer burası.",
  ],
  [
    '<summary>Do I have to use React?</summary>',
    '<summary>React kullanmak zorunda mıyım?</summary>',
  ],
  [
    'No. <code>@nookdb/react</code> is one small hook, <code>useLive</code>, and <code>@nookdb/vue</code>, <code>@nookdb/svelte</code> and <code>@nookdb/solid</code> are just as small. Without any of them, call <code>.subscribe()</code> on a live query and redraw however you like.',
    "Hayır. <code>@nookdb/react</code> tek bir küçük hook'tan ibaret: <code>useLive</code>. <code>@nookdb/vue</code>, <code>@nookdb/svelte</code> ve <code>@nookdb/solid</code> de bir o kadar küçük. Hiçbirini kullanmıyorsan canlı sorguda <code>.subscribe()</code> çağır, ekranı da istediğin gibi güncelle.",
  ],
  [
    '<summary>Does it sync between computers?</summary>',
    '<summary>Cihazlar arasında senkronizasyon yapıyor mu?</summary>',
  ],
  [
    `Not by itself. "Live" means every window of one app on one computer stays current, and nookdb ships no sync service. What it gives you is the base for your own: turn on the change log and <code>db.changes()</code> streams every change in order, with no gaps, from where you left off, so you can send it to your server. Writes you pull back in can be kept out of the undo history. The <a href="/guides/change-log-undo/">change log guide</a> has a worked example.`,
    `Kendiliğinden yapmıyor. Buradaki "canlı", aynı bilgisayardaki bir uygulamanın bütün pencerelerinin güncel kalması demek; nookdb bir senkronizasyon servisiyle gelmiyor. Ama kendi senkronizasyonunu kurman için zemini hazırlıyor: değişiklik günlüğünü (change log) açarsan <code>db.changes()</code> her değişikliği sırayla, boşluk bırakmadan ve kaldığın yerden verir; sen de bunları sunucuna gönderirsin. Sunucudan gelen değişiklikleri de geri alma geçmişine eklemeden yazabilirsin. <a href="/guides/change-log-undo/">Change log rehberinde</a> (İngilizce) çalışan bir örnek var.`,
  ],
  [
    '<summary>Can I use it in a normal website, Next.js or React Native?</summary>',
    "<summary>Normal bir web sitesinde, Next.js'te ya da React Native'de kullanabilir miyim?</summary>",
  ],
  [
    `No. It needs a native part next to the page: Node in Electron, or the Rust side of a Tauri app. A browser tab has neither. It also runs in plain Node scripts, where you call <code>open()</code> directly.`,
    `Hayır. Sayfanın yanında yerel bir parça gerekiyor: Electron'da Node, Tauri'de uygulamanın Rust tarafı. Tarayıcı sekmesinde ikisi de yok. Düz Node betiklerinde de çalışır, orada doğrudan <code>open()</code> çağırırsın.`,
  ],
  [`<summary>Does it work with Tauri?</summary>`, `<summary>Tauri ile çalışıyor mu?</summary>`],
  [
    `Yes, with Tauri 2. Add the <code>tauri-plugin-nookdb</code> crate on the Rust side and <code>@nookdb/tauri</code> in your page, and you get the same <code>db.todos.find</code>, <code>live()</code>, transactions, migrations and undo. Tauri permissions decide what each window may touch. File attachments and encryption are not available through Tauri. The <a href="/guides/tauri/">Tauri guide</a> has the setup.`,
    `Evet, Tauri 2 ile. Rust tarafına <code>tauri-plugin-nookdb</code> crate'ini, sayfana da <code>@nookdb/tauri</code> paketini eklersin; aynı <code>db.todos.find</code>, <code>live()</code>, transaction'lar, migration'lar ve geri alma elinin altında olur. Her pencerenin neye dokunabileceğine Tauri izinleri karar verir. Dosya ekleri ve şifreleme Tauri üzerinden kullanılamıyor. Kurulum <a href="/guides/tauri/">Tauri rehberinde</a> (İngilizce).`,
  ],
  [
    `<summary>Can I encrypt the data?</summary>`,
    `<summary>Verileri şifreleyebilir miyim?</summary>`,
  ],
  [
    `Yes. Open the database with a 32-byte key and every item is encrypted with AES-256-GCM before it reaches the disk, along with the change log, files and backups. You keep the key, for example sealed with Electron's <code>safeStorage</code>; a wrong key is refused when the file opens. Some things still show: collection names, how many items there are and how big, and the index or search entries of fields you mark <code>.plaintext()</code>. The <a href="/guides/encryption/">encryption guide</a> spells out what is and is not hidden.`,
    `Evet. Veritabanını 32 baytlık bir anahtarla açarsan her kayıt diske ulaşmadan AES-256-GCM ile şifrelenir; change log, dosyalar ve yedekler de öyle. Anahtar sende kalır, örneğin Electron'un <code>safeStorage</code>'ı ile korunarak; yanlış anahtar dosya açılırken reddedilir. Bazı şeyler yine görünür: koleksiyon adları, kayıtların sayısı ve boyutu, bir de <code>.plaintext()</code> ile işaretlediğin alanların indeks ve arama girdileri. Neyin gizlenip neyin gizlenmediği <a href="/guides/encryption/">şifreleme rehberinde</a> (İngilizce) tek tek yazıyor.`,
  ],
  [
    `<summary>Does search work in Turkish and other languages?</summary>`,
    `<summary>Arama Türkçede ve başka dillerde çalışıyor mu?</summary>`,
  ],
  [
    `Yes. Search ignores case and accents and folds the Turkish dotted and dotless I, so <code>istanbul</code>, <code>İSTANBUL</code> and <code>ıstanbul</code> find each other, and <code>İstanbul'da</code> is found by <code>istanbul</code>. Words are split by the Unicode rules, so Chinese and Japanese text is searchable too. There is no stemming: <code>note</code> does not match <code>notes</code>, but <code>note*</code> matches both.`,
    `Evet. Arama büyük-küçük harfe ve aksanlara bakmaz, noktalı ve noktasız I'yı da bir tutar: <code>istanbul</code>, <code>İSTANBUL</code> ve <code>ıstanbul</code> birbirini bulur, <code>istanbul</code> araması <code>İstanbul'da</code> geçen kaydı da bulur. Kelimeler Unicode kurallarına göre ayrıldığı için Çince ve Japonca metinlerde de arama yapılabilir. Kök bulma (stemming) yok: <code>kitap</code> araması <code>kitaplar</code>'ı bulmaz ama <code>kitap*</code> ikisini de bulur.`,
  ],
  [
    '<summary>What happens if my app crashes in the middle of a save?</summary>',
    '<summary>Uygulama tam kayıt sırasında çökerse ne olur?</summary>',
  ],
  [
    'The save either happened completely or did not happen at all. The storage engine underneath (written in Rust, on ',
    'Kayıt ya tamamen yapılmıştır ya da hiç yapılmamıştır. Alttaki depolama motoru (Rust ile ',
  ],
  [
    ') is built for exactly that, including the app being force-quit mid-write.',
    ' üzerine yazıldı) tam olarak bu durum için tasarlandı; uygulamanın yazma sırasında zorla kapatılması da buna dahil.',
  ],
  [
    '<summary>What if two windows use different versions of my schema?</summary>',
    '<summary>İki pencere şemanın farklı sürümlerini kullanırsa ne olur?</summary>',
  ],
  [
    "The window is refused when it connects, with a <code>NookSchemaError</code>, so mismatched code can't quietly write bad data. Import the same schema file everywhere, as the setup does.",
    'Pencere bağlanmaya çalışırken <code>NookSchemaError</code> ile reddedilir; böylece uyumsuz kod sessizce hatalı veri yazamaz. Kurulumda olduğu gibi her yerde aynı şema dosyasını import et.',
  ],
  [
    '<summary>What if I change my schema later?</summary>',
    '<summary>Şemayı sonradan değiştirirsem ne olur?</summary>',
  ],
  [
    'Adding an optional field or a new collection just works, and indexes you add or remove are brought up to date the next time the file opens. nookdb does not rewrite saved items on its own, though: a field you remove stays in old items. For changes like that, write a migration: a numbered function that runs once, in its own transaction, when the database opens.',
    `İsteğe bağlı bir alan ya da yeni bir koleksiyon eklemek sorunsuz çalışır; eklediğin ya da kaldırdığın indeksler de dosya bir sonraki açılışında güncellenir. Ancak nookdb kayıtlı verileri kendiliğinden yeniden yazmaz: kaldırdığın alan eski kayıtlarda durmaya devam eder. Böyle değişiklikler için bir migration yaz: veritabanı açılırken kendi transaction'ı içinde bir kez çalışan, numaralı bir fonksiyon.`,
  ],
  [
    '<summary>Can I stop a window from changing certain data?</summary>',
    '<summary>Bir pencerenin bazı verileri değiştirmesini engelleyebilir miyim?</summary>',
  ],
  [
    `Yes, and by default a window can do nothing at all. <code>allowCollections(['todos'])</code> lets windows use the collections you list. For finer control, write your own <code>authorizer</code> and allow or deny each operation per window. The <a href="/guides/electron-bridge/">Electron bridge guide</a> shows how.`,
    `Evet, hatta varsayılan olarak bir pencere hiçbir şey yapamaz. <code>allowCollections(['todos'])</code> pencerelerin listelediğin koleksiyonları kullanmasına izin verir. Daha ince ayar için kendi <code>authorizer</code>'ını yaz ve her işleme pencere bazında izin ver ya da reddet. Nasıl yapılacağı <a href="/guides/electron-bridge/">Electron köprüsü rehberinde</a> (İngilizce) anlatılıyor.`,
  ],
  [
    '<summary>How do I back up the data?</summary>',
    '<summary>Verileri nasıl yedeklerim?</summary>',
  ],
  ['With the command-line tool: ', 'Komut satırı aracıyla: '],
  [
    '. Close your app first, because the file can be open in only one place at a time. The backup is written in full before it replaces anything, and it can be restored by later versions of nookdb.',
    ". Önce uygulamayı kapat, çünkü dosya aynı anda yalnızca bir yerde açık olabilir. Yedek, mevcut bir dosyanın yerine geçmeden önce eksiksiz yazılır ve nookdb'nin sonraki sürümleriyle de geri yüklenebilir.",
  ],
  [
    ` A backup of an encrypted database stays encrypted.</p>`,
    ` Şifreli bir veritabanının yedeği de şifreli kalır.</p>`,
  ],
  [
    '<summary>Which computers does it run on?</summary>',
    '<summary>Hangi işletim sistemlerinde çalışır?</summary>',
  ],
  [
    'Windows (x64 and arm64), macOS (Intel and Apple silicon) and Linux (x64 and arm64, and x64 with musl, as on Alpine). The right ready-built file is picked when you install, so there is nothing to compile.',
    `Windows (x64 ve arm64), macOS (Intel ve Apple Silicon) ve Linux (x64 ve arm64, ayrıca Alpine'deki gibi musl ile x64). Kurulumda platformuna uygun, önceden derlenmiş dosya otomatik seçilir; derlemen gereken bir şey yok.`,
  ],
  [
    '<summary>I use 1.x. What do I need to change?</summary>',
    '<summary>1.x kullanıyorum. Neyi değiştirmem gerekiyor?</summary>',
  ],
  [
    `Mostly the setup lines above. Windows are now refused until you pass an <code>authorizer</code>, the preload passes <code>ipcRenderer</code> to <code>exposeNookBridge</code>, and <code>host.attach(win)</code> replaces the hand-written port code. Inserting an id that already exists now fails instead of replacing it (use <code>upsert</code>), and date fields are typed as text. You need Node 22. The first open rebuilds your indexes once, and your old backups still restore. The <a href="/guides/upgrading-to-2/">upgrade guide</a> walks through every change with the code before and after.`,
    `Çoğunlukla yukarıdaki kurulum satırlarını. Artık bir <code>authorizer</code> verene kadar pencerelerin istekleri reddediliyor, preload <code>exposeNookBridge</code>'e <code>ipcRenderer</code> veriyor ve elle yazılan port kodunun yerini <code>host.attach(win)</code> alıyor. Var olan bir id'yi eklemek artık kaydın yerine geçmiyor, hata veriyor (bunun için <code>upsert</code> var); tarih alanlarının tipi de metin. Node 22 gerekiyor. İlk açılışta indeksler bir kez yeniden oluşturulur, eski yedeklerin de geri yüklenmeye devam eder. <a href="/guides/upgrading-to-2/">Yükseltme rehberi</a> (İngilizce) her değişikliği önceki ve sonraki koduyla anlatıyor.`,
  ],
  [
    '<summary>Is it free for commercial apps?</summary>',
    '<summary>Ticari uygulamalarda ücretsiz mi?</summary>',
  ],
  ['Yes. It is MIT licensed.', 'Evet, MIT lisanslı.'],

  // ── Footer ──
  [
    'Made and maintained by Ömer Arslan. A Rust core on ',
    'Ömer Arslan geliştiriyor ve bakımını yapıyor. Çekirdek Rust ile ',
  ],
  [
    ', connected to Node with napi-rs. MIT licensed.',
    " üzerine yazıldı, Node'a napi-rs ile bağlanıyor. MIT lisanslı.",
  ],
  ['<h3>Versions</h3>', '<h3>Sürümler</h3>'],
  [
    'Security hardening for Electron connections and the local Studio server.',
    'Electron bağlantıları ve yerel Studio sunucusu için güvenlik iyileştirmeleri.',
  ],
  [
    'Safer bulk writes, faster queries and experimental mobile support for Tauri.',
    'Daha güvenli toplu yazma, daha hızlı sorgular ve Tauri için deneysel mobil destek.',
  ],
  [
    '8 December 2026 · a security fix in a JSON dependency and three bug fixes.',
    '8 Aralık 2026 · bir JSON bağımlılığında güvenlik düzeltmesi ve üç hata düzeltmesi.',
  ],
  [
    `<span>6 December 2026 · relations, totals, search, undo, encryption, files, Tauri, a bridge that refuses by default, atomic updates, migrations and faster queries. <a href="/guides/upgrading-to-2/">Upgrading</a>.</span>`,
    `<span>6 Aralık 2026 · ilişkiler, toplamlar, arama, geri alma, şifreleme, dosyalar, Tauri, varsayılan olarak kapalı köprü, atomik güncellemeler, migration'lar ve daha hızlı sorgular. <a href="/guides/upgrading-to-2/">Yükseltme</a>.</span>`,
  ],
  [
    '30 May 2026 · sorting, limits and paging on every read and on <code>live</code>.',
    "30 Mayıs 2026 · tüm okumalarda ve <code>live</code>'da sıralama, limit ve sayfalama.",
  ],
  [
    '25 May 2026 · fixed packages that could not be installed from npm.',
    "25 Mayıs 2026 · npm'den kurulamayan paketler düzeltildi.",
  ],
  ['25 May 2026 · first stable release.', '25 Mayıs 2026 · ilk kararlı sürüm.'],
  ['<h3>Links</h3>', '<h3>Bağlantılar</h3>'],
  ['>Changelog</a>', '>Sürüm notları</a>'],
  ['>Report a problem</a>', '>Sorun bildir</a>'],
];

const missing = [];
for (const [en, tr] of T) {
  if (!html.includes(en)) {
    missing.push(en);
    continue;
  }
  html = html.split(en).join(tr);
}
if (missing.length) {
  console.error(
    `build-tr: ${missing.length} phrase(s) not found in index.html:\n` +
      missing.map((m) => `  - ${m.slice(0, 110)}`).join('\n'),
  );
  process.exit(1);
}
html = html.replace(
  '<!doctype html>',
  '<!doctype html>\n<!-- Generated from ../index.html by docs/landing/tools/build-tr.cjs. Edit the English page and rebuild. -->',
);
fs.mkdirSync(path.join(root, 'tr'), { recursive: true });
fs.writeFileSync(path.join(root, 'tr', 'index.html'), html);
console.log(`build-tr: wrote tr/index.html (${T.length} phrases)`);
