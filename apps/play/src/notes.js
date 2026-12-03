/* Education game (Play) — uwagi głosowe dla Claude'a: pływający przycisk 🎤 na każdym ekranie.
   Przeniesione zachowanie i wygląd z uwagi.js artefaktu claude.ai: przycisk omija kontrolki ekranu, zrzut widoku (h2c.js =
   html2canvas) robiony PRZED otwarciem okna, dyktowanie (Web Speech API, pl-PL, wyniki ciągłe), tekst do poprawienia.
   Różnice Play: zapis przez serwer (POST /p/v1/notes, nagłówek X-EG-Device), kolejka offline w IndexedDB (wysyłka po
   powrocie sieci i przy starcie, idempotencja po id), numer uwagi w potwierdzeniu (np. „U-P001”). Przycisk widzi tylko
   właściciel (GET /p/v1/notes/owner: owner=true albo claimed=false) — inni użytkownicy aplikacji go nie widzą.
   Ładowany w index.html (dokument nadrzędny; ekrany są w <iframe id="frame">). Moduł nie zmienia ekranów aplikacji.
   Czyste funkcje (bez DOM) są w window.EGNotesLib — testy jednostkowe: tests/unit/notes.test.mjs. */
(function (root) {
'use strict';

/* ====================================================================== */
/* część bez DOM (testowalna w Node)                                      */
/* ====================================================================== */
var MAX_TEXT = 4000, MAX_CONTEXT = 4096, MAX_SHOT = 400 * 1024;
var GAMES = {1: ['luka', 'Luka'], 2: ['rozsypanka', 'Rozsypanka'], 3: ['definicja', 'Definicja'],
  4: ['podstawienie', 'Podstawienie'], 5: ['krzyzowka', 'Krzyżówka'], 6: ['pary', 'Pary']};
var SCREEN_NAMES = {
  start: 'Ładowanie aplikacji',
  biblioteka: 'Biblioteka',
  'biblioteka.dodaj': 'Biblioteka · Dodaj lekturę',
  czytanie: 'Czytanie',
  kolekcja: 'Kolekcja',
  'kolekcja.ustawienia': 'Kolekcja · Ustawienia i dane',
  utrwalanie: 'Utrwalanie',
  info: 'Offline i internet',
  prywatnosc: 'Polityka prywatności',
  inny: 'Inny ekran'
};
for (var g in GAMES) SCREEN_NAMES['utrwalanie.' + GAMES[g][0]] = 'Utrwalanie · gra ' + g + ': ' + GAMES[g][1];

/* stan ekranu -> stały identyfikator i polska nazwa.
   st = {file: 'biblioteka'|'czytanie'|…|'privacy'|'' , view, game (1–6), settings (bool)} */
function screenFor(st) {
  st = st || {};
  var f = String(st.file || ''), id;
  if (!f || f === 'about:blank' || f === 'blank') id = 'start';
  else if (f === 'biblioteka') id = st.view === 'dodaj' ? 'biblioteka.dodaj' : 'biblioteka';
  else if (f === 'czytanie') id = 'czytanie';
  else if (f === 'kolekcja') id = st.settings ? 'kolekcja.ustawienia' : 'kolekcja';
  else if (f === 'utrwalanie') id = GAMES[+st.game] ? 'utrwalanie.' + GAMES[+st.game][0] : 'utrwalanie';
  else if (f === 'info') id = 'info';
  else if (f === 'privacy' || f === 'prywatnosc') id = 'prywatnosc';
  else id = 'inny';
  return {id: id, name: SCREEN_NAMES[id]};
}
function gameInfo(n) { var x = GAMES[+n]; return x ? {gameId: x[0], gameName: x[1]} : null; }

function byteLen(s) {
  s = String(s); var n = 0;
  for (var i = 0; i < s.length; i++) {
    var c = s.charCodeAt(i);
    if (c < 0x80) n += 1; else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) { n += 4; i++; } else n += 3;
  }
  return n;
}
/* kontekst ≤ 4 KB (JSON, UTF-8): najpierw skracamy widoczny tekst, potem nagłówki, na końcu pola opcjonalne */
function fitContext(ctx, max) {
  max = max || MAX_CONTEXT;
  var c = JSON.parse(JSON.stringify(ctx || {}));
  var size = function () { return byteLen(JSON.stringify(c)); };
  if (size() <= max) return c;
  if (typeof c.visibleText === 'string') {
    while (c.visibleText.length && size() > max) c.visibleText = c.visibleText.slice(0, Math.floor(c.visibleText.length * 0.8) - 1) + '…';
    if (c.visibleText === '…') delete c.visibleText;
  }
  while (Array.isArray(c.headings) && c.headings.length && size() > max) c.headings.pop();
  ['headings', 'dialog', 'tabs', 'url', 'title'].forEach(function (k) { if (size() > max) delete c[k]; });
  Object.keys(c).forEach(function (k) {
    if (size() > max && typeof c[k] === 'string' && c[k].length > 120) c[k] = c[k].slice(0, 120) + '…';
  });
  if (size() > max) c = {truncated: true, url: String(ctx.url || '').slice(0, 300)};
  return c;
}

function uuid4() {
  var b = new Uint8Array(16), cr = root.crypto;
  if (cr && cr.getRandomValues) cr.getRandomValues(b); else for (var i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  var h = Array.prototype.map.call(b, function (x) { return (x + 256).toString(16).slice(1); }).join('');
  return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
}

/* uwaga zgodna z kontraktem POST /p/v1/notes */
function makeNote(o) {
  o = o || {};
  var text = String(o.text || '').trim();
  if (!text) throw new Error('empty');
  if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT);
  var sc = o.screen && o.screen.id ? {id: String(o.screen.id), name: String(o.screen.name || '')} : screenFor({});
  var n = {
    id: o.id || uuid4(),
    text: text,
    screen: sc,
    context: fitContext(o.context || {}),
    app_version: String(o.app_version || ''),
    created_at: o.created_at || new Date().toISOString()
  };
  if (typeof o.shot === 'string' && /^data:image\/jpeg;base64,/.test(o.shot) && o.shot.length <= MAX_SHOT) n.shot = o.shot;
  return n;
}

/* wysyłka kolejki. store = {all(): Promise<[note]>, del(id): Promise}, send(note) -> Promise<{status, body}> (wyjątek = brak sieci).
   Zwraca {sent:[{id,number}], rejected:[{id,error}], stopped: null|'offline'|'not_owner'|'limit'|'server', pending}. */
function flushQueue(store, send) {
  var out = {sent: [], rejected: [], stopped: null, pending: 0};
  return Promise.resolve(store.all()).then(function (items) {
    items = (items || []).slice().sort(function (a, b) { return String(a.created_at).localeCompare(String(b.created_at)); });
    var i = 0;
    function next() {
      if (i >= items.length) return out;
      var it = items[i++];
      return Promise.resolve().then(function () { return send(it); }).then(function (r) {
        var s = r && r.status, body = (r && r.body) || {};
        if (s === 200 || s === 201) {
          out.sent.push({id: it.id, number: body.number || '', created_at: it.created_at, text: it.text, screen: it.screen});
          return Promise.resolve(store.del(it.id)).then(next);
        }
        if (s === 403) { out.stopped = 'not_owner'; out.error = body.error || 'not_owner'; return out; }
        if (s === 429) { out.stopped = 'limit'; return out; }
        if (s === 400 || s === 413 || s === 422) {     /* uwaga odrzucona na stałe — nie blokuje kolejki */
          out.rejected.push({id: it.id, error: body.error || ('http_' + s), message: body.message || '', text: it.text, screen: it.screen});
          return Promise.resolve(store.del(it.id)).then(next);
        }
        out.stopped = 'server'; out.status = s; return out;
      }, function () { out.stopped = 'offline'; return out; });
    }
    return next();
  }).then(function () {
    return Promise.resolve(store.all()).then(function (rest) { out.pending = (rest || []).length; return out; });
  });
}
function showButton(o) { return !!(o && (o.owner === true || o.claimed === false)); }

var lib = {screenFor: screenFor, gameInfo: gameInfo, fitContext: fitContext, byteLen: byteLen, makeNote: makeNote,
  flushQueue: flushQueue, showButton: showButton, uuid4: uuid4, SCREEN_NAMES: SCREEN_NAMES,
  MAX_TEXT: MAX_TEXT, MAX_CONTEXT: MAX_CONTEXT, MAX_SHOT: MAX_SHOT};
root.EGNotesLib = lib;
if (!root.document || !root.document.getElementById) return;

/* ====================================================================== */
/* przeglądarka                                                           */
/* ====================================================================== */
var document = root.document, window = root;
var API = '/p/v1/notes', OWNER_KEY = 'eg_notes_owner_v1', HIST_KEY = 'eg_notes_sent_v1';
var frame = document.getElementById('frame');
if (!frame || window.__egNotes) return;
window.__egNotes = true;
var pending = null, rec = null, micOn = false, micStopByUser = false, ownerState = null, pendingCount = 0, flushing = null, swVersion = '';
var notOwnerSession = false, limitUntil = 0;

function lsGet(k) { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
function deviceId() { try { return window.EG && window.EG.deviceId ? window.EG.deviceId() : ''; } catch (e) { return ''; } }
function appVersion() {
  var v = 'play'; try { if (window.EG && window.EG.version) v += ' ' + window.EG.version; } catch (e) {}
  return v + (swVersion ? ' sw:' + swVersion : '');
}
try {
  if (navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener('message', function (ev) { var d = ev.data || {}; if (d.type === 'EG_SW_VERSION') swVersion = String(d.version || ''); });
    navigator.serviceWorker.ready.then(function (reg) { var w = navigator.serviceWorker.controller || reg.active; if (w) w.postMessage({type: 'GET_VERSION'}); }).catch(function () {});
  }
} catch (e) {}

/* ---------- kolejka w IndexedDB (zapas: pamięć) ---------- */
var store = (function () {
  var mem = {}, dbp = null;
  function open() {
    if (dbp) return dbp;
    dbp = new Promise(function (res) {
      try {
        var rq = indexedDB.open('eg-notes', 1);
        rq.onupgradeneeded = function () { rq.result.createObjectStore('queue', {keyPath: 'id'}); };
        rq.onsuccess = function () { res(rq.result); };
        rq.onerror = function () { res(null); };
        rq.onblocked = function () { res(null); };
      } catch (e) { res(null); }
    });
    return dbp;
  }
  function tx(mode, fn) {
    return open().then(function (db) {
      if (!db) { var o = fn(null); return o && o.result !== undefined ? o.result : undefined; }
      return new Promise(function (res, rej) {
        var t = db.transaction('queue', mode), os = t.objectStore('queue'), out = fn(os);
        t.oncomplete = function () { res(out && out.result !== undefined ? out.result : undefined); };
        t.onerror = function () { rej(t.error); }; t.onabort = function () { rej(t.error); };
      });
    });
  }
  return {
    put: function (n) { return tx('readwrite', function (os) { if (!os) { mem[n.id] = n; return; } os.put(n); }); },
    del: function (id) { return tx('readwrite', function (os) { if (!os) { delete mem[id]; return; } os.delete(id); }); },
    all: function () { return tx('readonly', function (os) { if (!os) return {result: Object.keys(mem).map(function (k) { return mem[k]; })}; return os.getAll(); }); }
  };
})();

/* ---------- styl i znaczniki (wygląd jak w artefakcie) ---------- */
var css = document.createElement('style');
css.textContent = [
'#fbFab{position:fixed;right:10px;bottom:calc(10px + env(safe-area-inset-bottom));z-index:40;width:44px;height:44px;border-radius:50%;border:0;padding:0;',
' background:#2f5d50;color:#fff;font-size:19px;box-shadow:0 3px 10px rgba(0,0,0,.25);cursor:pointer;opacity:.92;transition:top .15s ease,left .15s ease}',
'#fbFab[hidden]{display:none}#fbFab.busy{opacity:.55}',
'#fbFab:focus-visible{outline:3px solid #f0a64a;outline-offset:2px}',
'#fbFab .n{position:absolute;top:-4px;right:-4px;min-width:20px;height:20px;border-radius:10px;background:#f0a64a;color:#1b1610;font:700 11px/20px -apple-system,sans-serif;padding:0 5px}',
'#fbFab .n[hidden]{display:none}',
'#fbScrim{position:fixed;inset:0;background:rgba(0,0,0,.3);z-index:41;display:none}#fbScrim.on{display:block}',
'.fbSheet{position:fixed;left:8px;right:8px;top:calc(8px + env(safe-area-inset-top));max-height:calc(var(--fbvh,100vh) - 16px);overflow:auto;z-index:42;background:#fdfcf8;color:#24211b;',
' border:1px solid #ddd6c8;border-radius:16px;padding:12px 14px 14px;box-sizing:border-box;',
' transform:translateY(calc(-100% - 30px));transition:transform .2s ease;box-shadow:0 10px 30px rgba(0,0,0,.2);font:15px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}',
'.fbSheet.open{transform:none}.fbSheet h2{margin:0;font-size:17px;flex:1;min-width:0}',
'.fbHead{display:flex;gap:8px;align-items:center;margin-bottom:8px}',
'@media (min-width:700px){.fbSheet{left:auto;right:14px;width:440px}}',
'.fbCtx{display:flex;gap:10px;align-items:flex-start;background:#f3efe6;border:1px solid #e3dccd;border-radius:10px;padding:8px;margin-bottom:10px}',
'.fbCtx img{width:64px;max-height:120px;object-fit:cover;object-position:top;border-radius:6px;border:1px solid #ddd6c8;background:#fff}',
'.fbCtx .t{font-size:13px;color:#5d574a;min-width:0}.fbCtx .t b{color:#24211b;display:block;font-size:14px}',
'.fbSheet textarea{width:100%;box-sizing:border-box;min-height:90px;resize:vertical;background:#fff;color:#24211b;border:1px solid #cfc7b6;border-radius:10px;padding:10px;font:16px/1.4 inherit}',
'.fbHint{font-size:12px;color:#5d574a;margin:6px 0 10px}#fbPartial{color:#5d574a;font-style:italic;font-size:13px;min-height:1em;margin-top:4px}',
'.fbRow{display:flex;gap:8px;justify-content:flex-end;align-items:center;flex-wrap:wrap}',
'.fbBtn{border:1px solid #cfc7b6;background:#fff;color:#24211b;border-radius:999px;min-height:44px;padding:0 16px;font:600 14px/1 inherit;cursor:pointer}',
'.fbBtn.acc{background:#2f5d50;border-color:#2f5d50;color:#fff}.fbBtn:disabled{opacity:.5}',
'.fbBtn.live{background:#c0453b;border-color:#c0453b;color:#fff}.fbBtn.link{border:0;background:none;color:#2f5d50;padding:0 6px;margin-right:auto}',
'#fbPend{font-size:12px;color:#a86a12;font-weight:600}#fbPend[hidden]{display:none}',
'#fbWarn{font-size:13px;color:#c0453b;margin-top:6px}#fbWarn:empty{display:none}',
'.fbItem{border:1px solid #e3dccd;border-radius:10px;padding:10px;margin-bottom:8px;background:#fff}',
'.fbItem .h{display:flex;justify-content:space-between;gap:8px;font-size:12px;color:#5d574a;margin-bottom:4px}.fbItem .h b{color:#2f5d50}',
'.fbItem .txt{white-space:pre-wrap}',
'.fbSt{font-size:11px;padding:1px 6px;border-radius:8px;border:1px solid #cfc7b6}.fbSt.oczekuje{color:#a86a12;border-color:#a86a12}',
'.fbSt.wyslana{color:#2f7d4f;border-color:#2f7d4f}.fbSt.odrzucona{color:#c0453b;border-color:#c0453b}',
'#fbToast{position:fixed;left:50%;bottom:calc(80px + env(safe-area-inset-bottom));transform:translateX(-50%);max-width:90vw;text-align:center;background:#2f5d50;color:#fff;padding:8px 14px;border-radius:20px;font:600 14px/1.3 -apple-system,sans-serif;z-index:45;display:none}'
].join('\n');
document.head.appendChild(css);

var wrap = document.createElement('div');
wrap.innerHTML =
 '<button id="fbFab" type="button" aria-label="Uwaga dla Claude\'a do tego ekranu" hidden>🎤<span class="n" id="fbCnt" hidden>0</span></button>' +
 '<div id="fbScrim"></div>' +
 '<section class="fbSheet" id="fbNote" role="dialog" aria-label="Uwaga do ekranu">' +
 ' <div class="fbHead"><h2>Uwaga</h2><button class="fbBtn" id="fbCancel" type="button">Anuluj</button><button class="fbBtn acc" id="fbSend" type="button">Wyślij</button></div>' +
 ' <div class="fbCtx"><img id="fbShot" alt="Zrzut ekranu" hidden><div class="t"><b id="fbCtxName">—</b><span id="fbCtxDetail"></span></div></div>' +
 ' <textarea id="fbTxt" maxlength="' + MAX_TEXT + '" placeholder="Powiedz albo wpisz, co chcesz zmienić na tym ekranie…"></textarea>' +
 ' <div id="fbPartial"></div>' +
 ' <div class="fbHint" id="fbHint">Na telefonie: stuknij w pole i użyj mikrofonu na klawiaturze.</div>' +
 ' <div class="fbRow"><button class="fbBtn link" id="fbListBtn" type="button">Moje uwagi</button><span id="fbPend" hidden></span>' +
 '  <button class="fbBtn" id="fbMic" type="button" hidden>🎤 Dyktuj</button></div>' +
 ' <div id="fbWarn" role="alert"></div>' +
 '</section>' +
 '<section class="fbSheet" id="fbList" role="dialog" aria-label="Moje uwagi">' +
 ' <div class="fbHead"><h2>Moje uwagi</h2><button class="fbBtn" id="fbClose" type="button">Zamknij</button></div><div id="fbItems"></div>' +
 '</section><div id="fbToast" role="status"></div>';
while (wrap.firstChild) document.body.appendChild(wrap.firstChild);
function $(s) { return document.querySelector(s); }

/* ---------- miejsce przycisku: nie zasłaniać kontrolek ekranu (jak w artefakcie) ---------- */
var CTRL = 'button,a[href],input,select,textarea,summary,label,[role="button"],[role="tab"],[role="link"],[role="checkbox"],[role="switch"],[tabindex]:not([tabindex="-1"])';
var FAB = 44, EDGE = 10, GAP = 6, STEP = 8;
function ctrlRects() {
  var out = [];
  try {
    var win = frame.contentWindow, doc = frame.contentDocument; if (!doc || !doc.body) return out;
    var fr = frame.getBoundingClientRect(), H = win.innerHeight, W = win.innerWidth;
    doc.querySelectorAll(CTRL).forEach(function (el) {
      var r = el.getBoundingClientRect(); if (r.width < 1 || r.height < 1) return;
      if (r.bottom <= 0 || r.top >= H || r.right <= 0 || r.left >= W) return;
      var cs = win.getComputedStyle(el); if (cs.visibility === 'hidden' || cs.pointerEvents === 'none' || +cs.opacity === 0) return;
      out.push({l: r.left + fr.left, t: r.top + fr.top, r: r.right + fr.left, b: r.bottom + fr.top});
    });
  } catch (e) {}
  return out;
}
function overlap(x, y, rs) {
  var a = 0, x2 = x + FAB, y2 = y + FAB;
  rs.forEach(function (r) {
    var w = Math.min(x2 + GAP, r.r) - Math.max(x - GAP, r.l), h = Math.min(y2 + GAP, r.b) - Math.max(y - GAP, r.t);
    if (w > 0 && h > 0) a += w * h;
  });
  return a;
}
function placeFab() {
  var fab = $('#fbFab'); if (!fab || fab.hidden) return;
  var W = document.documentElement.clientWidth, H = window.visualViewport ? window.visualViewport.height : window.innerHeight;
  var rs = ctrlRects(), xs = [W - FAB - EDGE, EDGE], best = null, top = 60;
  for (var y = H - FAB - EDGE; y >= top && !(best && best.a === 0); y -= STEP) {
    for (var i = 0; i < xs.length; i++) {
      var a = overlap(xs[i], y, rs);
      if (!best || a < best.a) best = {x: xs[i], y: y, a: a};
      if (a === 0) break;
    }
  }
  if (!best) best = {x: xs[0], y: H - FAB - EDGE, a: 0};
  fab.style.right = 'auto'; fab.style.bottom = 'auto';
  fab.style.left = best.x + 'px'; fab.style.top = best.y + 'px';
  fab.dataset.overlap = Math.round(best.a);
}
var placeQ = false;
function schedulePlace() { if (placeQ) return; placeQ = true; requestAnimationFrame(function () { placeQ = false; placeFab(); }); }
var mo = null;
function hookFrame() {
  try {
    var win = frame.contentWindow, doc = frame.contentDocument; if (!doc) return;
    doc.addEventListener('scroll', schedulePlace, true); win.addEventListener('resize', schedulePlace);
    doc.addEventListener('transitionend', schedulePlace, true);
    if (mo) mo.disconnect();
    mo = new MutationObserver(schedulePlace);
    mo.observe(doc.documentElement, {subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'disabled', 'open']});
  } catch (e) {}
  schedulePlace();
}
frame.addEventListener('load', hookFrame); hookFrame();
window.addEventListener('resize', schedulePlace); if (window.visualViewport) window.visualViewport.addEventListener('resize', schedulePlace);
setInterval(schedulePlace, 1000);
function fitVV() { var h = window.visualViewport ? window.visualViewport.height : window.innerHeight; document.documentElement.style.setProperty('--fbvh', Math.round(h) + 'px'); }
fitVV(); if (window.visualViewport) window.visualViewport.addEventListener('resize', fitVV); window.addEventListener('resize', fitVV);

/* ---------- kontekst ekranu ---------- */
function txt(el) { return (el && (el.innerText || el.textContent) || '').replace(/\s+/g, ' ').trim(); }
function visible(win, el) {
  var r = el.getBoundingClientRect(); if (!r.width && !r.height) return false;
  var cs = win.getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden') return false;
  return r.bottom > 0 && r.top < win.innerHeight;
}
function frameFile(win) {
  try {
    var u = win.location; if (!u || u.href === 'about:blank') return '';
    return (u.pathname.split('/').pop() || '').replace(/\.html$/, '');
  } catch (e) { return ''; }
}
function describe() {
  var out = {ctx: {}, screen: screenFor({})};
  var ctx = out.ctx;
  try {
    var win = frame.contentWindow, doc = frame.contentDocument, file = frameFile(win), st = {file: file};
    ctx.url = win.location.pathname + win.location.search + win.location.hash;
    ctx.viewport = win.innerWidth + 'x' + win.innerHeight;
    ctx.scrollY = Math.round(win.scrollY || (doc && doc.documentElement.scrollTop) || 0);
    ctx.online = navigator.onLine !== false;
    var qs = new URLSearchParams(win.location.search);
    if (file === 'biblioteka') {
      var vd = doc.getElementById('v-dodaj'); st.view = vd && !vd.hidden ? 'dodaj' : 'biblioteka'; ctx.view = st.view;
      var q = doc.getElementById('q'); if (st.view === 'dodaj' && q && q.value) ctx.query = q.value.slice(0, 80);
    } else if (file === 'czytanie') {
      var book = parseInt(qs.get('book'), 10) || (window.EG && window.EG.currentBook ? window.EG.currentBook() : 0);
      if (book) ctx.bookId = book;
      var t = doc.getElementById('bookTitle'); if (t && txt(t)) ctx.bookTitle = txt(t).slice(0, 120);
      try { var pos = window.EG.storage.getItem('eg_read_pos_' + book); if (pos) { ctx.sentenceId = pos; var m = /:c(\d+):s(\d+)$/.exec(pos); if (m) ctx.chapter = +m[1]; } } catch (e) {}
      var sents = doc.querySelectorAll('.stxt .sent[data-si]');
      for (var i = 0; i < sents.length; i++) { var r = sents[i].getBoundingClientRect(); if (r.bottom > 60 && r.top < win.innerHeight) { ctx.sentenceIndex = +sents[i].dataset.si; break; } }
      if (qs.get('ch')) ctx.chapterParam = +qs.get('ch');
    } else if (file === 'utrwalanie') {
      var gEl = doc.getElementById('game'), tab = doc.querySelector('.tab[role="tab"][aria-selected="true"]');
      st.game = (gEl && +gEl.dataset.game) || (tab && +tab.dataset.g) || 0;
      var gi = gameInfo(st.game); if (gi) { ctx.gameId = gi.gameId; ctx.gameName = gi.gameName; ctx.gameNo = st.game; }
      if (gEl && gEl.dataset.phase) ctx.phase = gEl.dataset.phase;
      if (gEl && gEl.dataset.empty) ctx.empty = true;
      try { ctx.bookId = window.EG.currentBook(); } catch (e) {}
    } else if (file === 'kolekcja') {
      /* „Ustawienia i dane” (sekcja Play pod listą) — gdy widać ją, a nagłówek „Kolekcja” jest już przewinięty pod nawigację */
      var sec = doc.querySelector('.eg-sec'), h1 = doc.querySelector('main h1, h1'), navEl = doc.querySelector('.appnav');
      var navB = navEl ? navEl.getBoundingClientRect().bottom : 0;
      st.settings = !!sec && sec.getBoundingClientRect().top < win.innerHeight && !(h1 && h1.getBoundingClientRect().bottom > navB);
    }
    out.screen = screenFor(st);
    var dl = [];
    doc.querySelectorAll('dialog[open], [role="dialog"], [aria-modal="true"]').forEach(function (el) {
      if (visible(win, el)) { var h = el.querySelector('h1,h2,h3,h4'); dl.push(txt(h) || txt(el).slice(0, 60)); }
    });
    if (dl.length) ctx.dialog = dl.join(' | ').slice(0, 200);
    var heads = [];
    doc.querySelectorAll('h1,h2,h3').forEach(function (h) { if (visible(win, h)) { var s = txt(h); if (s && heads.indexOf(s) < 0) heads.push(s.slice(0, 80)); } });
    if (heads.length) ctx.headings = heads.slice(0, 6);
    var walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT, null), n, buf = [], len = 0, range = doc.createRange();
    while ((n = walker.nextNode()) && len < 1200) {
      var s = n.nodeValue.replace(/\s+/g, ' ').trim(); if (!s) continue;
      var pe = n.parentElement; if (!pe || /^(SCRIPT|STYLE|NOSCRIPT)$/.test(pe.tagName)) continue;
      range.selectNodeContents(n); var rr = range.getBoundingClientRect();
      if (!rr.height || rr.bottom < 0 || rr.top > win.innerHeight) continue;
      var cs = win.getComputedStyle(pe); if (cs.visibility === 'hidden' || cs.opacity === '0') continue;
      buf.push(s); len += s.length + 1;
    }
    if (buf.length) ctx.visibleText = buf.join(' | ').slice(0, 1200);
  } catch (e) { ctx.error = String(e && e.message || e).slice(0, 200); }
  ctx.screenFile = ctx.url ? String(ctx.url).split('?')[0] : '';
  return out;
}

/* ---------- zrzut widoku (h2c.js = html2canvas, jak w artefakcie), JPEG ≤ 400 KB ---------- */
function loadH2C(win) {
  return new Promise(function (res, rej) {
    if (win.html2canvas) return res();
    var s = win.document.createElement('script'); s.src = '/h2c.js';
    s.onload = function () { res(); }; s.onerror = function () { rej(new Error('h2c')); };
    win.document.head.appendChild(s);
  });
}
function toJpeg(c) {
  var qs = [0.7, 0.55, 0.4, 0.3];
  for (var k = 0; k < 4; k++) {
    for (var i = 0; i < qs.length; i++) { var u = c.toDataURL('image/jpeg', qs[i]); if (u.length <= MAX_SHOT && /^data:image\/jpeg/.test(u)) return u; }
    var d = document.createElement('canvas'); d.width = Math.max(1, Math.round(c.width * 0.7)); d.height = Math.max(1, Math.round(c.height * 0.7));
    d.getContext('2d').drawImage(c, 0, 0, d.width, d.height); c = d;
  }
  return null;
}
function screenshot() {
  var win = frame.contentWindow, doc = frame.contentDocument;
  if (!doc || !doc.body || frameFile(win) === '') return Promise.reject(new Error('brak ekranu'));
  var work = loadH2C(win).then(function () {
    return win.html2canvas(doc.documentElement, {x: win.scrollX, y: win.scrollY, width: win.innerWidth, height: win.innerHeight,
      windowWidth: win.innerWidth, windowHeight: win.innerHeight, scale: Math.min(1.5, win.devicePixelRatio || 1), logging: false, useCORS: false});
  }).then(function (c) { var u = toJpeg(c); if (!u) throw new Error('zrzut za duży'); return u; });
  var to = new Promise(function (res, rej) { setTimeout(function () { rej(new Error('timeout')); }, 8000); });
  return Promise.race([work, to]);
}

/* ---------- serwer ---------- */
function sendNote(n) {
  return fetch(API, {method: 'POST', headers: {'Content-Type': 'application/json', 'Accept': 'application/json', 'X-EG-Device': deviceId()},
    body: JSON.stringify(n), cache: 'no-store'}).then(function (r) {
    return r.json().catch(function () { return {}; }).then(function (b) { return {status: r.status, body: b}; });
  });
}
function checkOwner() {
  return fetch(API + '/owner', {headers: {'Accept': 'application/json', 'X-EG-Device': deviceId()}, cache: 'no-store'}).then(function (r) {
    if (!r.ok) { if (r.status === 404) return {owner: false, claimed: true, missing: true}; throw new Error('http ' + r.status); }
    return r.json();
  }).then(function (o) {
    if (o && typeof o.claimed === 'boolean') { ownerState = {owner: !!o.owner, claimed: o.claimed}; if (!o.missing) lsSet(OWNER_KEY, ownerState); }
    else if (o && o.missing) ownerState = {owner: false, claimed: true};
    applyOwner();
  }).catch(function () { if (!ownerState) { ownerState = lsGet(OWNER_KEY); applyOwner(); } });
}
function applyOwner() {
  var fab = $('#fbFab'), vis = showButton(ownerState) || pendingCount > 0;
  fab.hidden = !vis; if (vis) schedulePlace();
}

/* ---------- historia lokalna („Moje uwagi”) ---------- */
function hist() { return lsGet(HIST_KEY) || []; }
function histAdd(e) { var h = hist().filter(function (x) { return x.id !== e.id; }); h.unshift(e); lsSet(HIST_KEY, h.slice(0, 50)); }

/* ---------- licznik i wysyłka kolejki ---------- */
function setPending(n) {
  pendingCount = n;
  var c = $('#fbCnt'); c.textContent = n; c.hidden = !n;
  var p = $('#fbPend'); p.textContent = 'oczekuje: ' + n; p.hidden = !n;
  $('#fbFab').setAttribute('aria-label', 'Uwaga dla Claude\'a do tego ekranu' + (n ? ' (oczekuje: ' + n + ')' : ''));
  applyOwner();
}
function refreshCount() { return store.all().then(function (a) { setPending((a || []).length); }, function () {}); }
function flush(opts) {
  opts = opts || {};
  if (flushing) return flushing;
  if (navigator.onLine === false) return refreshCount().then(function () { return {stopped: 'offline', sent: [], rejected: []}; });
  if (!opts.force && (notOwnerSession || Date.now() < limitUntil)) return refreshCount().then(function () { return {stopped: notOwnerSession ? 'not_owner' : 'limit', sent: [], rejected: []}; });
  flushing = flushQueue(store, sendNote).then(function (r) {
    r.sent.forEach(function (s) { histAdd({id: s.id, number: s.number, status: 'wyslana', text: String(s.text || '').slice(0, 300), screen: s.screen && s.screen.name, at: s.created_at}); });
    r.rejected.forEach(function (s) { histAdd({id: s.id, status: 'odrzucona', error: s.message || s.error, text: String(s.text || '').slice(0, 300), screen: s.screen && s.screen.name}); });
    if (r.stopped === 'not_owner') notOwnerSession = true;
    if (r.stopped === 'limit') limitUntil = Date.now() + 60000;
    setPending(r.pending);
    return r;
  }, function (e) { return {stopped: 'error', sent: [], rejected: [], error: e}; }).then(function (r) { flushing = null; return r; });
  return flushing;
}
function bgFlush() {
  if (!pendingCount) return;
  flush().then(function (r) {
    if (r.sent && r.sent.length) toast('Wysłano zaległe uwagi: ' + r.sent.map(function (s) { return s.number || '✓'; }).join(', '), 3500);
    else if (r.stopped === 'not_owner') toast('Uwagi nie zostały przyjęte: to urządzenie nie jest urządzeniem właściciela.', 4500);
  });
}
window.addEventListener('online', function () { if (!ownerState || !ownerState.claimed || !ownerState.owner) checkOwner(); bgFlush(); });
document.addEventListener('visibilitychange', function () { if (!document.hidden) bgFlush(); });
setInterval(bgFlush, 60000);

/* ---------- arkusze ---------- */
function openSheet(id) { document.querySelectorAll('.fbSheet').forEach(function (s) { s.classList.remove('open'); }); $(id).classList.add('open'); $('#fbScrim').classList.add('on'); }
function closeSheets() { document.querySelectorAll('.fbSheet').forEach(function (s) { s.classList.remove('open'); }); $('#fbScrim').classList.remove('on'); stopMic(); }
$('#fbScrim').onclick = closeSheets; $('#fbClose').onclick = closeSheets;
$('#fbCancel').onclick = function () { pending = null; closeSheets(); };

var opening = false;
$('#fbFab').onclick = function () {
  if (opening) return; opening = true;
  var d = describe(), fab = $('#fbFab');
  var p = pending = {screen: d.screen, ctx: d.ctx, shot: null};
  fab.classList.add('busy');
  /* zrzut PRZED otwarciem okna uwagi */
  screenshot().then(function (u) { p.shot = u; }, function (e) { p.ctx.shotErr = String(e && e.message || e).slice(0, 120); }).then(function () {
    opening = false; fab.classList.remove('busy');
    if (pending !== p) return;
    var sheet = $('#fbNote');
    sheet.dataset.screenId = d.screen.id;
    $('#fbCtxName').textContent = d.screen.name;
    var det = [];
    if (d.ctx.bookTitle) det.push(d.ctx.bookTitle);
    if (d.ctx.sentenceIndex != null) det.push('zdanie ' + d.ctx.sentenceIndex);
    if (d.ctx.dialog) det.push('okno: ' + d.ctx.dialog);
    var hs = (d.ctx.headings || []).filter(function (h) { return h !== d.ctx.bookTitle; });
    if (hs.length) det.push('Widać: ' + hs.slice(0, 3).join(' / '));
    det.push('przewinięcie ' + (d.ctx.scrollY || 0) + ' px');
    $('#fbCtxDetail').textContent = det.join(' · ');
    var img = $('#fbShot'); if (p.shot) { img.src = p.shot; img.hidden = false; } else { img.hidden = true; img.removeAttribute('src'); }
    $('#fbWarn').textContent = ''; $('#fbTxt').value = ''; $('#fbPartial').textContent = ''; $('#fbSend').disabled = false;
    openSheet('#fbNote');
    setTimeout(function () { if (SR && !micOn) startMic(); else if (!SR) $('#fbTxt').focus(); }, 250);
  });
};

/* ---------- dyktowanie: Web Speech API (pl-PL, ciągłe); bez niego — pole tekstowe / mikrofon klawiatury ---------- */
var SR = window.SpeechRecognition || window.webkitSpeechRecognition || null;
function micUi() { var b = $('#fbMic'); b.classList.toggle('live', micOn); b.textContent = micOn ? '■ Stop' : '🎤 Dyktuj'; }
if (SR) { $('#fbMic').hidden = false; $('#fbHint').textContent = 'Mów — dyktowanie włącza się samo. „■ Stop” kończy; tekst możesz poprawić przed „Wyślij”.'; }
function startMic() {
  if (!SR || micOn) return;
  try {
    rec = new SR(); rec.lang = 'pl-PL'; rec.continuous = true; rec.interimResults = true; rec.maxAlternatives = 1;
    micStopByUser = false;
    rec.onresult = function (e) {
      var ta = $('#fbTxt'), interim = '';
      for (var i = e.resultIndex; i < e.results.length; i++) {
        var r = e.results[i], t = (r[0] && r[0].transcript || '').trim();
        if (!t) continue;
        if (r.isFinal) ta.value = ((ta.value ? ta.value.replace(/\s*$/, ' ') : '') + t).slice(0, MAX_TEXT);
        else interim += (interim ? ' ' : '') + t;
      }
      $('#fbPartial').textContent = interim;
    };
    rec.onerror = function (e) {
      var c = e && e.error;
      if (c === 'not-allowed' || c === 'service-not-allowed') { $('#fbMic').hidden = true; $('#fbHint').textContent = 'Brak zgody na mikrofon — wpisz albo użyj mikrofonu klawiatury.'; }
      else if (c === 'no-speech') $('#fbHint').textContent = 'Nic nie usłyszałem — stuknij „🎤 Dyktuj” i mów.';
      else if (c === 'network') $('#fbHint').textContent = 'Dyktowanie wymaga internetu — wpisz tekst albo użyj mikrofonu klawiatury.';
    };
    rec.onend = function () { micOn = false; micUi(); $('#fbPartial').textContent = ''; rec = null; };
    rec.start(); micOn = true; micUi();
  } catch (e) { micOn = false; micUi(); }
}
function stopMic() { if (rec && micOn) { micStopByUser = true; try { rec.stop(); } catch (e) {} } }
$('#fbMic').onclick = function () { if (micOn) stopMic(); else startMic(); };

/* ---------- wysłanie ---------- */
$('#fbSend').onclick = function () {
  var text = $('#fbTxt').value.trim();
  if (!text) { $('#fbWarn').textContent = 'Uwaga jest pusta.'; return; }
  if (!pending) return;
  stopMic();
  var p = pending, btn = $('#fbSend'), note;
  try { note = makeNote({text: text, screen: p.screen, context: p.ctx, app_version: appVersion(), shot: p.shot}); }
  catch (e) { $('#fbWarn').textContent = 'Nie da się przygotować uwagi: ' + (e && e.message || e); return; }
  btn.disabled = true; $('#fbWarn').textContent = 'Zapisuję…';
  store.put(note).then(function () { return refreshCount(); }).then(function () { return flush({force: true}); }).then(function (r) {
    var mine = (r.sent || []).filter(function (s) { return s.id === note.id; })[0];
    var rej = (r.rejected || []).filter(function (s) { return s.id === note.id; })[0];
    btn.disabled = false;
    if (mine) {
      pending = null; $('#fbWarn').textContent = ''; closeSheets();
      toast('Wysłano uwagę ' + (mine.number || '') + (r.sent.length > 1 ? ' (oraz zaległe: ' + (r.sent.length - 1) + ')' : ''), 3500);
    } else if (rej) {
      $('#fbWarn').textContent = 'Serwer odrzucił uwagę' + (rej.message ? ': ' + rej.message : '') + '. Tekst został w polu.';
    } else if (r.stopped === 'not_owner') {
      return store.del(note.id).then(refreshCount).then(function () {
        $('#fbWarn').textContent = 'Nie wysłano: to urządzenie nie jest urządzeniem właściciela uwag (serwer przyjmuje je tylko z telefonu, z którego wysłano pierwszą uwagę). Tekst został w polu.';
      });
    } else {
      pending = null; $('#fbWarn').textContent = ''; closeSheets();
      histAdd({id: note.id, status: 'oczekuje', text: note.text.slice(0, 300), screen: note.screen.name, at: note.created_at});
      var why = r.stopped === 'limit' ? 'Limit uwag na teraz' : r.stopped === 'offline' ? 'Brak sieci' : 'Serwer chwilowo niedostępny';
      toast(why + ' — uwaga zapisana w telefonie, wyślę ją później (oczekuje: ' + pendingCount + ').', 4000);
    }
  }, function (e) { btn.disabled = false; $('#fbWarn').textContent = 'Nie zapisano: ' + (e && e.message || e) + '. Tekst został w polu.'; });
};
var toastT = 0;
function toast(m, ms) { var t = $('#fbToast'); t.textContent = m; t.style.display = 'block'; clearTimeout(toastT); toastT = setTimeout(function () { t.style.display = 'none'; }, ms || 2000); }

$('#fbListBtn').onclick = function () { stopMic(); renderList(); openSheet('#fbList'); };
function renderList() {
  var box = $('#fbItems'); box.textContent = '';
  store.all().then(function (q) {
    var ids = {}; (q || []).forEach(function (n) { ids[n.id] = 1; });
    var list = (q || []).map(function (n) { return {id: n.id, status: 'oczekuje', text: n.text, screen: n.screen && n.screen.name, at: n.created_at}; })
      .concat(hist().filter(function (h) { return !ids[h.id] && h.status !== 'oczekuje'; }));
    if (!list.length) { var e = document.createElement('p'); e.className = 'fbHint'; e.textContent = 'Brak uwag z tego telefonu.'; box.appendChild(e); return; }
    list.forEach(function (it) {
      var d = document.createElement('div'); d.className = 'fbItem';
      var h = document.createElement('div'); h.className = 'h';
      var l = document.createElement('span'); var b = document.createElement('b'); b.textContent = it.number || (it.status === 'oczekuje' ? '…' : '—');
      l.appendChild(b); l.appendChild(document.createTextNode(' ' + (it.screen || '')));
      var st = document.createElement('span'); st.className = 'fbSt ' + it.status;
      st.textContent = it.status === 'wyslana' ? 'wysłana' : it.status === 'odrzucona' ? 'odrzucona' : 'oczekuje';
      h.appendChild(l); h.appendChild(st); d.appendChild(h);
      var t = document.createElement('div'); t.className = 'txt'; t.textContent = it.text || ''; d.appendChild(t);
      box.appendChild(d);
    });
  });
}

/* ---------- start ---------- */
refreshCount().then(function () { checkOwner(); bgFlush(); });
window.EGNotes = {flush: flush, describe: describe, pendingCount: function () { return pendingCount; }, store: store};
})(typeof window !== 'undefined' ? window : globalThis);
