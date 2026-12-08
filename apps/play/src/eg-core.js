/* Education game — eg-core.js, wersja Google Play (PWA/TWA). Kontrakt: docs/PLAY.md („PWA apps/play/ — agent WEB”).
 * Port eg-core.js z artefaktu claude.ai (kopia bazowa: apps/play/upstream/eg-core.js). Różnice względem artefaktu:
 *  - bez window.claude: stan użytkownika tylko w telefonie (RAM + localStorage), bez bazy artefaktu i synchronizacji;
 *  - transport: zamiast konektora MCP — fetch('/p/v1/...') z nagłówkiem X-EG-Device (uuid v4 trzymany lokalnie);
 *  - treść lektur offline: IndexedDB `eg-books` (v1), magazyny `manifests` (klucz num) i `batches` (klucz "<num>:<n>",
 *    wartość = tekst JSON batcha); odczyt batcha najpierw z IndexedDB, potem sieć (i zapis na stałe); API EG.offline;
 *  - odsłuch (06.12.2026): TEN SAM model audio co w artefakcie (EG.audio): gotowe MP3 Phonon 31m / głos Easton, pauzy gap_s,
 *    znaczniki wyrazów; transport = GET /p/v1/books/{num}/audio/{n}/meta i /audio/{n}?from=&to= (bajty, bez base64). Brak systemowego
 *    TTS (speechSynthesis usunięty). Nagrania tylko z książek pobranych przyciskiem „Pobierz całą książkę do trybu offline”
 *    (EG.audio.downloadBook / EG.offline.downloadBook, IndexedDB `eg-audio`, limit 300 MB, książki zostają na stałe);
 *    gdy nagrania nie ma w telefonie — komunikat „Trzeba pobrać książkę” (stan `nodl`);
 *  - z artefaktu przeniesione też EG.phrases (filtr fraz) i reszta zmian rdzenia do wersji 1.6 (bez plików częściowych `partial`);
 *  - brak dyktowania, uwag (uwagi.js) i zrzutów (h2c.js).
 * Interfejs dla ekranów (EG.storage, EG.books.*, EG.speak, EG.nav, …) — bez zmian względem artefaktu. */
(function(){
'use strict';
if (window.EG && window.EG.__core) return;

var SCREENS = ['biblioteka','czytanie','utrwalanie','kolekcja'];
var API = '/p/v1';
var DEV_KEY = 'eg__device_uuid_v1';    // losowy identyfikator urządzenia (uuid v4) — tylko do limitów po stronie serwera

/* ---------- localStorage w try/catch ---------- */
var LS = (function(){
  try{ var t='eg__probe'; window.localStorage.setItem(t,'1'); window.localStorage.removeItem(t); return window.localStorage; }
  catch(e){ return null; }
})();
function lsGet(k){ try{ return LS ? LS.getItem(k) : null; }catch(e){ return null; } }
function lsSet(k,v){ try{ if(LS) LS.setItem(k,v); }catch(e){} }
function lsDel(k){ try{ if(LS) LS.removeItem(k); }catch(e){} }

/* ---------- pamięć RAM (kopia kluczy aplikacji eg_*; klucze techniczne eg__* nie są danymi użytkownika) ---------- */
var mem = Object.create(null);
function isAppKey(k){ return typeof k === 'string' && k.indexOf('eg_') === 0 && k.indexOf('eg__') !== 0; }
(function hydrateFromLocal(){
  if(!LS) return;
  try{ for(var i=0;i<LS.length;i++){ var k = LS.key(i); if(isAppKey(k)){ var v = LS.getItem(k); if(v !== null) mem[k] = v; } } }catch(e){}
})();

function uuid4(){
  try{ if(window.crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID(); }catch(e){}
  var b = new Uint8Array(16);
  try{ crypto.getRandomValues(b); }catch(e){ for(var i=0;i<16;i++) b[i] = Math.floor(Math.random()*256); }
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  var h = Array.prototype.map.call(b, function(x){ return (x < 16 ? '0' : '') + x.toString(16); }).join('');
  return h.slice(0,8)+'-'+h.slice(8,12)+'-'+h.slice(12,16)+'-'+h.slice(16,20)+'-'+h.slice(20);
}
var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
var deviceId = String(lsGet(DEV_KEY) || '').toLowerCase();
if(!UUID_RE.test(deviceId)){ deviceId = uuid4().toLowerCase(); lsSet(DEV_KEY, deviceId); }

/* ---------- słuchacze zmian (inny ekran / inna karta przeglądarki) ---------- */
var listeners = [];
function onStorage(cb){
  if(typeof cb !== 'function') return function(){};
  listeners.push(cb);
  return function(){ var i = listeners.indexOf(cb); if(i >= 0) listeners.splice(i,1); };
}
var coreHooks = [];
function emit(key){
  coreHooks.forEach(function(cb){ try{ cb(key); }catch(e){} });
  listeners.slice().forEach(function(cb){
    try{ cb(key); }catch(e){ var i = listeners.indexOf(cb); if(i >= 0) listeners.splice(i,1); }
  });
}
function clearListeners(){ listeners.length = 0; }
/* druga karta tej samej aplikacji zmieniła localStorage */
window.addEventListener('storage', function(ev){
  if(ev.storageArea !== LS) return;
  if(ev.key === null){ mem = Object.create(null); try{ for(var i=0;i<LS.length;i++){ var k = LS.key(i); if(isAppKey(k)) mem[k] = LS.getItem(k); } }catch(e){} emit(null); return; }
  if(!isAppKey(ev.key)) return;
  if(ev.newValue === null) delete mem[ev.key]; else mem[ev.key] = ev.newValue;
  emit(ev.key);
});

function withTimeout(p, ms, fallback){
  return new Promise(function(res){
    var done = false;
    var t = setTimeout(function(){ if(!done){ done = true; res(fallback); } }, ms);
    Promise.resolve(p).then(function(v){ if(!done){ done = true; clearTimeout(t); res(v); } },
                            function(){ if(!done){ done = true; clearTimeout(t); res(fallback); } });
  });
}

var ready = Promise.resolve();

/* ---------- EG.storage: synchroniczny zamiennik localStorage ---------- */
var storage = {
  getItem: function(key){ key = String(key); return Object.prototype.hasOwnProperty.call(mem,key) ? mem[key] : null; },
  setItem: function(key, value){
    key = String(key); value = String(value);
    if(mem[key] === value && Object.prototype.hasOwnProperty.call(mem,key)) return;
    mem[key] = value; lsSet(key, value);
    var mm = MAX_RE.exec(key); if(mm) setTimeout(function(){ markSeen(+mm[1], value); }, 0);
  },
  removeItem: function(key){
    key = String(key);
    if(!Object.prototype.hasOwnProperty.call(mem,key)) return;
    delete mem[key]; lsDel(key);
  },
  keys: function(){ return Object.keys(mem); }
};

/* ---------- komunikat w oknie aplikacji (nad ramką ekranu) ---------- */
function notice(id, html, ms){
  try{
    var doc = document, el = doc.getElementById(id);
    if(!el){
      if(!doc.getElementById('egNoticeCss')){
        var st = doc.createElement('style'); st.id = 'egNoticeCss';
        st.textContent = '.eg-notice{position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:80;max-width:min(560px,92vw);'
          + 'background:#fff8e6;color:#4a3b12;border:1px solid #e6d3a3;border-radius:14px;padding:12px 40px 12px 14px;'
          + 'font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;box-shadow:0 6px 20px rgba(29,27,22,.18)}'
          + '.eg-notice b{display:block;margin-bottom:2px}.eg-notice button{position:absolute;top:6px;right:6px;min-width:32px;min-height:32px;'
          + 'border:0;background:transparent;font-size:20px;line-height:1;color:inherit;cursor:pointer}';
        doc.head.appendChild(st);
      }
      el = doc.createElement('div'); el.id = id; el.className = 'eg-notice'; el.setAttribute('role','status');
      doc.body.appendChild(el);
    }
    el.innerHTML = html + '<button type="button" aria-label="Zamknij">&times;</button>';
    el.querySelector('button').onclick = function(){ el.remove(); };
    if(ms) setTimeout(function(){ if(el.parentNode) el.remove(); }, ms);
  }catch(e){}
}

/* ---------- głos ----------
 * Wersja Play (06.12.2026): brak systemowego TTS (speechSynthesis) — jedynym źródłem dźwięku są nagrania Kokoro/Phonon
 * (EG.audio, niżej): gotowe MP3 pobrane do telefonu przyciskiem „Pobierz całą książkę do trybu offline”. EG.stop() zatrzymuje nagranie. */
function stop(){ try{ audio.stop(); }catch(e){} return Promise.resolve(); }

/* ---------- sieć: /p/v1 ---------- */
var LOOKAHEAD = 3;                     // decyzja Marcina 03.12.2026: okno 1…k+3 (musi być równe LOOKAHEAD Workera)
var START_BATCHES = 3;                 // start nowej książki (bootstrap Workera)
var HEARTBEAT_MS = 120000;             // przy czytaniu: progress także co ~2 min
var POLL_MS = 18000;                   // odświeżanie manifestu, gdy coś się przygotowuje
var MAN_TTL_MS = 15000;                // ważność manifestu w pamięci
var PROGRESS_MIN_MS = 30000;
var LIMITED_BACKOFF_MS = 10 * 60 * 1000;
var LOCAL_INFLIGHT_MS = 10 * 60 * 1000;

var apiState = 'unknown';              // unknown | on (serwer odpowiada) | off (brak sieci / serwer nie odpowiada)
var apiLastErr = null;
function isOffline(){ return navigator.onLine === false; }
window.addEventListener('online', function(){ apiState = 'unknown'; apiLastErr = null; emit('__online'); });
window.addEventListener('offline', function(){ apiState = 'off'; emit('__offline'); });

function apiErr(code, msg, details, status){ var e = new Error(msg || code); e.code = code; e.details = details; e.status = status || 0; return e; }
function errCode(e){ return String(e && (e.code || e.name || e.message) || e || ''); }
function mcpErr(code, msg, details){ var e = new Error(msg || code); e.code = code; if(details !== undefined) e.details = details; return e; }   // błąd modułu audio (nazwa z wersji artefaktu)
function isNetErr(e){ var c = errCode(e); return c === 'network' || c === 'offline' || (e && e.status >= 500 && !/^daily_|^limit_|^book_/.test(c)); }

function api(path, opts){
  opts = opts || {};
  if(isOffline()){ apiState = 'off'; return Promise.reject(apiErr('offline', 'Brak połączenia z internetem.')); }
  var headers = {'Accept': 'application/json', 'X-EG-Device': deviceId};
  var init = {method: opts.method || 'GET', headers: headers, cache: opts.cache || 'default', credentials: 'same-origin'};
  if(opts.body !== undefined){ headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(opts.body); }
  return fetch(API + path, init).then(function(r){
    return r.text().then(function(t){
      var j = null; if(!opts.text || !r.ok){ try{ j = t ? JSON.parse(t) : null; }catch(e){ j = null; } }
      if(!r.ok){
        var code = j && j.error, msg = j && j.message;
        if(code && typeof code === 'object'){ msg = code.message; code = code.code; }   // np. odpowiedź zastępcza service workera
        code = code || ('http_' + r.status);
        if(code === 'offline'){ apiState = 'off'; apiLastErr = {code: code, at: Date.now()}; }
        else if(r.status >= 500){ apiLastErr = {code: code, at: Date.now()}; }
        else { apiState = 'on'; apiLastErr = null; }
        throw apiErr(code, msg || ('HTTP ' + r.status), j && j.details, r.status);
      }
      apiState = 'on'; apiLastErr = null;
      if(opts.text) return t;
      if(j === null) throw apiErr('bad_payload', 'Pusta odpowiedź serwera', null, r.status);
      return j;
    });
  }, function(){
    apiState = 'off'; apiLastErr = {code: 'network', at: Date.now()};
    throw apiErr('network', 'Brak połączenia z serwerem lektur.');
  });
}
/* dane błędu ({error, message, details}) — zgodność z wywołaniami toolErrData z wersji artefaktu */
function errData(e){
  if(!e) return {};
  return {error: e.code || null, message: e.message || '', details: e.details, limited: null, status: e.status || 0};
}
var toolErrData = errData;

/* godzina lokalna najbliższej północy UTC (reset limitów dziennych) */
function resetAtLocal(){ var d = new Date(); var r = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()+1));
  return (r.getHours() < 10 ? '0' : '') + r.getHours() + ':' + (r.getMinutes() < 10 ? '0' : '') + r.getMinutes(); }
function lekturForm(n){ var m10 = n % 10, m100 = n % 100;
  if(n === 1) return 'nową lekturę'; if(m10 >= 2 && m10 <= 4 && !(m100 >= 12 && m100 <= 14)) return 'nowe lektury'; return 'nowych lektur'; }
/* czytelny komunikat po polsku dla kodu błędu serwera */
function errorMessage(code, details, fallback){
  code = String(code || ''); var dd = details || {};
  var after = ' (po ' + resetAtLocal() + ')';
  if(code === 'limit_device_new_titles'){
    var mx = dd.device && +dd.device.new_titles_max > 0 ? +dd.device.new_titles_max : 1;
    return 'Dziś możesz dodać ' + mx + ' ' + lekturForm(mx) + ' — limit na dziś jest wykorzystany. Spróbuj jutro' + after + '. Lektury z biblioteki czytasz bez ograniczeń.';
  }
  if(code === 'limit_ip_new_titles') return 'Z tej sieci dodano dziś już najwięcej nowych lektur, ile można — spróbuj jutro' + after + '.';
  if(code === 'limit_global_new_titles') return 'Na dziś wyczerpał się wspólny limit nowych lektur dla wszystkich użytkowników — spróbuj jutro' + after + '. Lektury z biblioteki czytasz bez ograniczeń.';
  if(/^daily_/.test(code)) return 'Serwer wykorzystał już dzienny limit przygotowania tekstów — spróbuj jutro' + after + '.';
  if(code === 'rate_limited') return 'Za dużo zapytań naraz — spróbuj za chwilę.';
  if(code === 'offline') return 'Brak połączenia z internetem — dodawanie lektur wymaga sieci.';
  if(code === 'network') return 'Brak połączenia z serwerem lektur — spróbuj za chwilę.';
  if(code === 'device_required' || code === 'bad_device') return 'Błąd identyfikatora urządzenia — zamknij i otwórz aplikację ponownie.';
  if(code === 'source_unavailable') return 'Wyszukiwarka książek chwilowo nie odpowiada — spróbuj za chwilę.';
  if(code === 'dispatch_failed') return 'Nie udało się uruchomić przygotowania na serwerze — spróbuj za chwilę.';
  return fallback || '';
}
function isLimitCode(c){ return /^(limit_|daily_)/.test(String(c || '')); }

function workerUrl(){ return apiState !== 'off' && !isOffline() ? API : ''; }
function pollMs(){ var v = parseInt(lsGet('eg__poll_ms'), 10); return isFinite(v) && v >= 500 ? v : POLL_MS; }

var cache = Object.create(null);
function fetchJSON(path){
  return fetch(path, {cache:'no-cache'}).then(function(r){ if(!r.ok) throw new Error('HTTP ' + r.status + ' ' + path); return r.json(); });
}
function getJSON(path){
  if(!cache[path]){ cache[path] = fetchJSON(path); cache[path].catch(function(){ delete cache[path]; }); }
  return cache[path];
}
function pad2(n){ n = String(parseInt(n,10)); return n.length < 2 ? '0'+n : n; }
/* 07.12.2026: id zdania „z codziennego języka” d<książka>-b<batch>-NN niesie numer książki i batcha (nagranie leży w audio batcha) */
function dailySid(id){ var m = /^d(\d+)-b(\d{3})-\d{2,}$/.exec(String(id || '')); return m ? {book: +m[1], n: +m[2]} : null; }
function sidOrd(id){ var m = /:c(\d+):s(\d+)$/.exec(String(id || '')); return m ? (+m[1]) * 100000 + (+m[2]) : -1; }
function textHash(m){ return (m && (m.text_hash || (m.book && m.book.text_hash))) || ''; }

/* ---------- IndexedDB `eg-books` ---------- */
var IDB_NAME = 'eg-books', IDB_VER = 1;
var idbP = null;
function idb(){
  if(idbP) return idbP;
  idbP = new Promise(function(res, rej){
    if(!window.indexedDB){ rej(new Error('no-idb')); return; }
    var rq;
    try{ rq = indexedDB.open(IDB_NAME, IDB_VER); }catch(e){ rej(e); return; }
    rq.onupgradeneeded = function(){
      var db = rq.result;
      if(!db.objectStoreNames.contains('manifests')) db.createObjectStore('manifests');
      if(!db.objectStoreNames.contains('batches')) db.createObjectStore('batches');
    };
    rq.onsuccess = function(){ var db = rq.result; db.onversionchange = function(){ try{ db.close(); }catch(e){} idbP = null; }; res(db); };
    rq.onerror = function(){ rej(rq.error || new Error('idb-open')); };
    rq.onblocked = function(){ rej(new Error('idb-blocked')); };
  });
  idbP.catch(function(){ idbP = null; });
  return idbP;
}
function reqP(rq){ return new Promise(function(res, rej){ rq.onsuccess = function(){ res(rq.result); }; rq.onerror = function(){ rej(rq.error); }; }); }
function txDone(tx){ return new Promise(function(res, rej){ tx.oncomplete = function(){ res(); }; tx.onerror = tx.onabort = function(){ rej(tx.error || new Error('idb-tx')); }; }); }
function bkey(num, n){ return num + ':' + n; }
var enc = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
function byteLen(s){ try{ return enc ? enc.encode(s).length : s.length; }catch(e){ return s.length; } }

/* rekord manifestu: {num, json (tekst manifestu), title, author, text_hash, parts: {n: bajty}, pinned, saved_at, used_at} */
function idbGetRec(num){
  return idb().then(function(db){ return reqP(db.transaction('manifests').objectStore('manifests').get(num)); }).catch(function(){ return null; });
}
function idbAllRecs(){
  return idb().then(function(db){
    var st = db.transaction('manifests').objectStore('manifests');
    if(st.getAll) return reqP(st.getAll());
    return new Promise(function(res, rej){ var out = [], c = st.openCursor();
      c.onsuccess = function(){ var cur = c.result; if(cur){ out.push(cur.value); cur.continue(); } else res(out); }; c.onerror = function(){ rej(c.error); }; });
  }).then(function(a){ return (a || []).filter(Boolean); }).catch(function(){ return []; });
}
function recOf(num, m, old){
  var b = (m && m.book) || {};
  var r = old ? Object.assign({}, old) : {num: num, parts: {}, pinned: false, saved_at: Date.now()};
  if(m){ r.json = JSON.stringify(m); r.title = b.title || r.title || ''; r.author = b.author || r.author || ''; r.text_hash = textHash(m); }
  r.parts = r.parts || {};
  return r;
}
/* zapis manifestu; zmiana text_hash = inny tekst książki -> zapisane części tej książki są nieaktualne i znikają */
function idbPutManifest(num, m, opts){
  return idb().then(function(db){
    var tx = db.transaction(['manifests','batches'], 'readwrite'), ms = tx.objectStore('manifests'), bs = tx.objectStore('batches');
    reqP(ms.get(num)).then(function(old){
      if(!old && !(opts && opts.create)) return;            // książka bez zapisanych części — manifestu nie trzymamy
      var r = recOf(num, m, old);
      if(old && old.text_hash && r.text_hash && old.text_hash !== r.text_hash){
        Object.keys(old.parts || {}).forEach(function(n){ bs.delete(bkey(num, n)); });
        r.parts = {}; r.pinned = false;
      }
      if(opts && opts.pinned) r.pinned = true;
      r.used_at = Date.now();
      ms.put(r, num);
    });
    return txDone(tx);
  }).catch(function(){});
}
function idbGetBatch(num, n){
  return idb().then(function(db){ return reqP(db.transaction('batches').objectStore('batches').get(bkey(num, n))); })
    .then(function(v){ return typeof v === 'string' ? v : null; }).catch(function(){ return null; });
}
function idbPutBatch(num, n, text, m){
  return idb().then(function(db){
    var tx = db.transaction(['manifests','batches'], 'readwrite'), ms = tx.objectStore('manifests');
    tx.objectStore('batches').put(text, bkey(num, n));
    reqP(ms.get(num)).then(function(old){
      var r = recOf(num, old ? null : m, old);
      if(!old && !m) r.json = null;
      r.parts[n] = byteLen(text); r.used_at = Date.now();
      ms.put(r, num);
    });
    return txDone(tx);
  }).then(function(){ return true; }, function(e){
    try{ console.warn('[EG] zapis części do IndexedDB nieudany:', num, n, e && (e.name || e.message)); }catch(_){}
    if(e && e.name === 'QuotaExceededError') notice('egQuotaNotice', '<b>Brak miejsca w telefonie</b>Nie udało się zapisać części lektury do czytania offline. Usuń pobrane książki w Kolekcji → „Książki w telefonie”.', 12000);
    return false;
  });
}
function idbRemoveBook(num){
  return idb().then(function(db){
    var tx = db.transaction(['manifests','batches'], 'readwrite'), ms = tx.objectStore('manifests'), bs = tx.objectStore('batches');
    reqP(ms.get(num)).then(function(old){
      Object.keys((old && old.parts) || {}).forEach(function(n){ bs.delete(bkey(num, n)); });
      /* części zapisane bez wpisu w rekordzie (przerwany zapis): przegląd zakresu kluczy "<num>:" */
      try{ var range = IDBKeyRange.bound(num + ':', num + ':￿'); var c = bs.openKeyCursor ? bs.openKeyCursor(range) : bs.openCursor(range);
        c.onsuccess = function(){ var cur = c.result; if(cur){ bs.delete(cur.key); cur.continue(); } }; }catch(e){}
      ms.delete(num);
    });
    return txDone(tx);
  });
}
/* manifest z kopii w telefonie: batche niezapisane w IndexedDB nie są „ready” (bez sieci nie da się ich pobrać) */
function maskOffline(m, rec){
  var out = {}; Object.keys(m).forEach(function(k){ out[k] = m[k]; });
  var parts = (rec && rec.parts) || {};
  out.batches = (m.batches || []).map(function(b){
    if(!b || b.status !== 'ready' || parts[b.n]) return b;
    var c = {}; Object.keys(b).forEach(function(k){ c[k] = b[k]; }); c.status = 'not_downloaded'; return c;
  });
  return out;
}
function manifestFromRec(num, rec){
  if(!rec || !rec.json) return null;
  var m; try{ m = JSON.parse(rec.json); }catch(e){ return null; }
  if(!m || !Array.isArray(m.batches)) return null;
  var mm = maskOffline(m, rec);
  try{ Object.defineProperty(mm, '__inflight', {value: {}, enumerable: false}); Object.defineProperty(mm, '__wfailed', {value: [], enumerable: false}); }catch(e){}
  return tag(mm, 'idb');
}

/* manifest: krótka pamięć (MAN_TTL_MS); fresh = zawsze z sieci. Bez sieci — kopia z IndexedDB (tylko pobrane części). */
var manCache = Object.create(null);    // num -> {p, t}
function manifest(num, fresh){
  num = parseInt(num, 10);
  var c = manCache[num];
  if(c && !fresh && Date.now() - c.t < MAN_TTL_MS) return c.p;
  function fromIdb(e){
    return idbGetRec(num).then(function(rec){
      var m = manifestFromRec(num, rec);
      if(!m) throw (e && !isNetErr(e) ? e : apiErr('not_downloaded', 'Ta lektura nie jest pobrana do telefonu.'));
      return m;
    });
  }
  var p = isOffline() ? fromIdb(apiErr('offline')) : api('/books/' + num + '/manifest', {cache: fresh ? 'no-cache' : 'default'}).then(function(m){
      if(!m || typeof m !== 'object' || !Array.isArray(m.batches)) throw apiErr('bad_manifest', 'Manifest bez listy batches');
      var fl = {};
      var H = health[num];   // zlecenie z tej sesji (progress.requested) — zanim manifest pokaże „processing”
      if(H && H.at && Date.now() - H.at < LOCAL_INFLIGHT_MS) (H.requested || []).forEach(function(n){ fl[+n] = 1; });
      try{ Object.defineProperty(m, '__inflight', {value: fl, enumerable: false}); Object.defineProperty(m, '__wfailed', {value: [], enumerable: false}); }catch(e){}
      idbPutManifest(num, m);
      return tag(m, 'worker');
    }, function(e){
      if(isNetErr(e)) return fromIdb(e);
      throw e;
    });
  var prev = c;
  manCache[num] = {p: p, t: Date.now()};
  p.then(function(m){ onManifest(num, m); }, function(){
    if(manCache[num] && manCache[num].p === p){ if(prev) manCache[num] = prev; else delete manCache[num]; }
  });
  return p;
}
function tag(m, src){ try{ Object.defineProperty(m, '__src', {value: src, enumerable: false}); }catch(e){} return m; }

/* stan batchy z manifestu (null = lektura bez batchy) */
function batchInfo(m){
  if(!m || !Array.isArray(m.batches) || !m.batches.length) return null;
  var bs = m.batches.filter(function(b){ return b && +b.n > 0; }).slice().sort(function(a, b){ return a.n - b.n; });
  var front = 0;
  for(var i = 0; i < bs.length; i++){ if(bs[i].status === 'ready' && +bs[i].n === front + 1) front++; else break; }
  var chB = {};
  bs.forEach(function(b){ (b.chapters || []).forEach(function(c){
    c = +c; var x = chB[c]; if(!x) chB[c] = {a: b.n, z: b.n}; else { x.a = Math.min(x.a, b.n); x.z = Math.max(x.z, b.n); }
  }); });
  var nReady = bs.filter(function(b){ return b.status === 'ready'; }).length;
  var total = +m.batches_total || bs.length;
  var pct = total ? Math.round(nReady / total * 100) : 0;
  var inf = m.__inflight || {}, wf = m.__wfailed || [];
  var prep = bs.filter(function(b){ return b.status === 'processing' || (b.status !== 'ready' && b.status !== 'not_downloaded' && inf[b.n] && wf.indexOf(+b.n) < 0); });
  var failB = bs.filter(function(b){ return b.status !== 'ready' && wf.indexOf(+b.n) >= 0; })[0];
  /* rozdziały z oknem pliku częściowego (przeskok): rozdział bez gotowych batchy, ale z oknem zdań w batchu „processing” */
  var pw = m.__partials || {}, chP = {};
  Object.keys(pw).forEach(function(n){
    (pw[n].chapters || []).forEach(function(f){
      var c = f && f.chapter && f.chapter.n != null ? +f.chapter.n : NaN;
      if(c > 0 && chB[c] && chB[c].a > front && !chP[c]) chP[c] = {n: +n, en_only: !!pw[n].partial.en_only};
    });
  });
  /* rozdziały za frontem z gotowym batchem (przeskok: Worker robi batch czytelnika k i k+1…, bez dziur 1…k-1) —
     ciągły ciąg gotowych batchy od pierwszego gotowego w rozdziale */
  var chJ = {}, st = {};
  bs.forEach(function(b){ st[+b.n] = b.status; });
  Object.keys(chB).forEach(function(c){
    var x = chB[c]; if(x.a <= front) return;
    for(var b = x.a; b <= x.z; b++){
      if(st[b] !== 'ready') continue;
      var z = b; while(z + 1 <= x.z && st[z + 1] === 'ready') z++;
      chJ[c] = {a: b, z: z}; break;
    }
  });
  return { batches: bs, front: front, chB: chB, chP: chP, chJ: chJ, total: total,
           ready: nReady, pct: pct,
           processing: prep.length > 0, processing_n: prep.length ? +prep[0].n : 0, failed_n: failB ? +failB.n : 0,
           complete: nReady >= bs.length && front >= bs.length };
}
function batchOfSid(bi, sid){
  var d = dailySid(sid); if(d) return bi.batches.some(function(b){ return +b.n === d.n; }) ? d.n : 0;
  var o = sidOrd(sid); if(o < 0) return 0;
  var k = 0;
  bi.batches.forEach(function(b){ if(sidOrd(b.first_sid) >= 0 && sidOrd(b.first_sid) <= o) k = b.n; });
  return k;
}
function summary(num, m){
  var bi = batchInfo(m);
  if(!bi) return {num: +num, batched: false};
  return { num: +num, batched: true, progress_pct: bi.pct, batches_ready: bi.ready, batches_total: bi.total,
           ready_through: bi.front, processing: bi.processing, processing_n: bi.processing_n, failed_n: bi.failed_n, complete: bi.complete,
           offline: m.__src === 'idb',
           waiting: m.__src === 'worker' && bi.batches.some(function(b){ return b.n <= Math.max(bi.front + LOOKAHEAD, START_BATCHES) && b.status !== 'ready'; }) };
}

/* batch: najpierw IndexedDB, potem sieć (i zapis na stałe — części czytane zostają w telefonie) */
function batchFile(num, n, m){
  var key = 'B|' + num + '|' + n + '|' + textHash(m);
  if(!cache[key]){
    cache[key] = idbGetBatch(num, n).then(function(t){
      if(t){ try{ return JSON.parse(t); }catch(e){ /* uszkodzony zapis — pobierz ponownie */ } }
      return fetchBatchText(num, n, m).then(function(txt){ return JSON.parse(txt); });
    });
    cache[key].catch(function(){ delete cache[key]; });
  }
  return cache[key];
}
var batchFetches = Object.create(null);
function fetchBatchText(num, n, m){
  var k = num + ':' + n;
  if(!batchFetches[k]){
    batchFetches[k] = api('/books/' + num + '/batches/' + n, {text: true}).then(function(txt){
      JSON.parse(txt);                                   // walidacja przed zapisem
      return idbPutBatch(num, n, txt, m).then(function(){ return txt; });
    });
    batchFetches[k].then(function(){ delete batchFetches[k]; }, function(){ delete batchFetches[k]; });
  }
  return batchFetches[k];
}
/* LOOKAHEAD: czytając batch k, zapisz w tle gotowe k…k+LOOKAHEAD (żeby czytanie dalej działało też bez sieci) */
var prefetching = Object.create(null);
function prefetchAhead(num, sid){
  num = parseInt(num, 10);
  if(isOffline() || prefetching[num]) return Promise.resolve();
  return manifest(num).then(function(m){
    if(m.__src !== 'worker') return;
    var bi = batchInfo(m); if(!bi) return;
    var k = Math.max(1, Math.min(batchOfSid(bi, sid) || 1, bi.front));
    var want = bi.batches.filter(function(b){ return b.status === 'ready' && b.n >= k && b.n <= k + LOOKAHEAD; }).map(function(b){ return +b.n; });
    return idbGetRec(num).then(function(rec){
      var have = (rec && rec.parts) || {};
      var todo = want.filter(function(n){ return !have[n]; });
      if(!todo.length) return;
      prefetching[num] = true;
      var p = Promise.resolve();
      todo.forEach(function(n){ p = p.then(function(){ return isOffline() ? null : fetchBatchText(num, n, m).catch(function(){}); }); });
      return p.then(function(){ prefetching[num] = false; }, function(){ prefetching[num] = false; });
    });
  }).catch(function(){ prefetching[num] = false; });
}

/* sklejenie fragmentów rozdziału n z kolejnych batchy (format pliku rozdziału) — bez zmian względem artefaktu */
function fragOf(J, n){
  var arr = J && Array.isArray(J.chapters) ? J.chapters : [];
  for(var i = 0; i < arr.length; i++){
    var f = arr[i]; if(!f) continue;
    var fn = f.chapter && f.chapter.n != null ? +f.chapter.n : (f.sentences && f.sentences[0] ? +f.sentences[0].chapter : NaN);
    if(fn === n) return f;
  }
  return null;
}
/* ---------- filtr fraz (U035/U036, 04.12.2026) ----------
 * Frazą (jedną jednostką do nauki) jest tylko utrwalone wyrażenie w minimalnej formie. Port 1:1
 * pipeline/eg_pipeline/phrase_filter.py (opis reguł tam); wspólne przypadki: test/fixtures/phrase-cases.json.
 * Działa na JUŻ przetworzonych książkach: zakres wystąpienia przycięty do słów klucza („change the subject of
 * conversation” -> „change the subject”), wolne grupy odrzucone („in a low trembling voice”) — ich słowa są wtedy
 * zwykłymi słowami (stuknięcie pokazuje pojedyncze słowo, flaga po/phrase_only zdjęta). */
var phraseFilter = (function(){
  function S(a){ var o = Object.create(null); a.forEach(function(x){ o[x] = 1; }); return o; }
  var PLACE = S(['one', "one's", 'oneself', 'someone', "someone's", 'something', 'somebody', "somebody's", 'anyone', 'anything', 'sb', 'sth']);
  var PRON_BAD = S(['he', 'she', 'him', 'his', 'her', 'hers', 'they', 'them', 'their', 'theirs', 'we', 'us', 'our', 'ours']);
  var PRON_OK = S(['my', 'your', 'its', 'me', 'you', 'i']);
  var ART = S(['a', 'an', 'the']);
  var LIGHT = S(['be', 'have', 'do', 'make', 'take', 'get', 'give', 'go', 'come', 'put', 'keep', 'set', 'let', 'say', 'see']);
  var BE = S(['be', 'is', 'am', 'are', 'was', 'were', 'been', 'being', "'s", "'re", "'m"]);
  var CONTR = {ll: 'will', s: 'is', re: 'are', ve: 'have', d: 'would', m: 'am', t: 'not'};
  var MODAL = {could: 'can', would: 'will', might: 'may', should: 'shall', "'d": 'had'};
  var PLACE_UPOS = S(['PRON', 'PROPN', 'DET', 'NOUN']);
  var CONTENT = S(['NOUN', 'ADJ', 'PROPN', 'NUM']);
  var IDIOM_ADJ = S(['same', 'other', 'first', 'last', 'most', 'least', 'whole', 'own', 'very', 'such', 'mere', 'only', 'best', 'worst']);
  var GREET = S(['morning', 'afternoon', 'evening', 'night', 'day', 'bye', 'gracious', 'heavens', 'grief', 'lord']);
  var BINOM = S(['and', 'or', 'nor', 'till', 'until']);
  var FUNC = S(['a', 'an', 'the', 'of', 'to', 'in', 'on', 'at', 'by', 'for', 'with', 'from', 'as', 'and', 'or', 'be', 'it', 'not', 'no',
                'that', 'this', 'my', 'your', 'its'].concat(Object.keys(PLACE)));
  var MANNER = /\b(in|with)\s+(a|an|the)\s+(?:(\S+\s+)+(voice|tone|whisper|manner|accent|sort of way|kind of way)|(voice|tone|whisper|manner|accent)\s+of)\b/;
  var PL_STOP = S(['się', 'coś', 'ktoś', 'czegoś', 'kogoś', 'czymś', 'komuś', 'być', 'albo', 'lub', 'jak', 'też', 'tak', 'nie',
                   'przez', 'przy', 'pod', 'nad', 'dla', 'bez', 'czy', 'który', 'która', 'które',
                   'wiele', 'wielu', 'dużo', 'bardzo', 'mało', 'trochę', 'sporo', 'mnóstwo']);
  var PL_END = ['ami', 'ach', 'owi', 'ego', 'emu', 'ymi', 'imi', 'iej', 'ej', 'ym', 'im', 'om', 'ów', 'em', 'ie',
                'ą', 'ę', 'a', 'e', 'i', 'o', 'u', 'y'];   // dłuższe najpierw (jak sorted(..., key=len, reverse=True))
  function core(t){ return String(t || '').replace(/_/g, '').toLowerCase().replace(/’/g, "'").replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, ''); }
  function forms(tok){
    var c = core(tok.t), out = S([c, String(tok.lem || '').toLowerCase()]);
    if(MODAL[c]) out[MODAL[c]] = 1;
    var i = c.indexOf("'");
    if(i >= 0){
      var head = c.slice(0, i), tail = c.slice(i + 1);
      if(head.slice(-1) === 'n' && tail === 't'){
        out[head.slice(0, -1)] = 1; out.not = 1; out[head] = 1;
        if(head === 'won') out.will = 1;
        if(head === 'can') out.can = 1;
      } else {
        out[head] = 1; out[CONTR[tail] || tail] = 1; out["'" + tail] = 1;
        if(tail === 'd') out.had = 1;
      }
    }
    return out;
  }
  function match(w, tok){
    var f = forms(tok);
    if(PLACE[w] && !f[w]){ var c = core(tok.t); return !!PLACE_UPOS[tok.upos] || !!PRON_BAD[c] || !!PRON_OK[c]; }
    if(f[w]) return true;
    if(w === 'be'){ for(var k in f) if(BE[k]) return true; }
    if(w.indexOf("'") >= 0) return w === core(tok.t);
    return false;
  }
  function align(words, toks){
    var W = words.length, T = toks.length, i, j, hit = [], L = [];
    for(i = 0; i < W; i++){ hit.push([]); for(j = 0; j < T; j++) hit[i].push(match(words[i], toks[j])); }
    for(i = 0; i <= W; i++){ L.push([]); for(j = 0; j <= T; j++) L[i].push(0); }
    for(i = W - 1; i >= 0; i--) for(j = T - 1; j >= 0; j--)
      L[i][j] = hit[i][j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    var m = {}, used = {};
    i = 0; j = 0;
    while(i < W && j < T){
      if(hit[i][j] && L[i][j] === L[i + 1][j + 1] + 1){ m[i] = j; used[j] = 1; i++; j++; }
      else if(L[i + 1][j] >= L[i][j + 1]) i++;
      else j++;
    }
    for(i = 0; i < W; i++){
      if(i in m || FUNC[words[i]]) continue;
      for(j = 0; j < T; j++) if(!used[j] && hit[i][j]){ m[i] = j; used[j] = 1; break; }
    }
    return m;
  }
  function plWords(s){
    return (String(s || '').toLowerCase().match(/[a-ząćęłńóśźż]+/g) || []).filter(function(w){ return w.length >= 3 && !PL_STOP[w]; });
  }
  function stem(w){
    for(var k = 0; k < PL_END.length; k++){ var e = PL_END[k];
      if(w.length - e.length >= 3 && w.slice(-e.length) === e) return w.slice(0, -e.length); }
    return w;
  }
  function stemHit(a, b){
    a = stem(a); b = stem(b);
    if(a === b) return true;
    var s = a.length <= b.length ? a : b, l = a.length <= b.length ? b : a;
    if(s.length >= 3 && l.indexOf(s) === 0 && l.length - s.length <= 2) return true;
    var n = 0; while(n < s.length && a[n] === b[n]) n++;
    return n >= 5;
  }
  function glossed(tokGl, pl){
    var pw = plWords(pl), gw = plWords(tokGl);
    return gw.some(function(g){ return pw.some(function(p){ return stemHit(g, p); }); });
  }
  /* key, toks [{t, lem, upos, gl}], gl, ctx -> {keep, a, b, reason} (a/b względem toks) */
  function judge(key, toks, gl, ctx){
    var words = String(key || '').toLowerCase().replace(/’/g, "'").replace(/\s+/g, ' ').trim().split(' ');
    var n = toks.length, res = {keep: true, a: 0, b: n - 1, reason: ''};
    if(!words[0] || !n) return res;
    var m = align(words, toks), mk = Object.keys(m).map(Number), mv = mk.map(function(k){ return m[k]; });
    if(mk.length){
      if(0 in m) res.a = Math.min.apply(null, mv);
      if((words.length - 1) in m) res.b = Math.max.apply(null, mv);
      if(res.a !== 0 || res.b !== n - 1) res.reason = 'trim';
    }
    var wset = S(words), kind = {}, content = {};
    mk.forEach(function(wi){
      var t = toks[m[wi]], w = words[wi], up = t.upos, lem = String(t.lem || '').toLowerCase();
      if(up === 'AUX' && (w === lem || BE[w])) kind[wi] = 'verb';
      else if(up === 'VERB') kind[wi] = (w === lem || (BE[w] && lem === 'be')) ? 'verb' : 'content';
      else if(CONTENT[up] && !PLACE[w]) kind[wi] = 'content';
      else kind[wi] = 'other';
      if(kind[wi] === 'content') content[(t.lem || w).toLowerCase()] = m[wi];
    });
    var hasVerb = !!wset.be || mk.some(function(wi){ return kind[wi] === 'verb'; }) ||
      toks.slice(res.a, res.b + 1).some(function(t){ return (t.upos === 'VERB' || t.upos === 'AUX') && wset[String(t.lem || '').toLowerCase()]; });
    var hasPlace = words.some(function(w){ return PLACE[w]; });
    var pl = gl || ctx || '';
    function reject(why){ res.keep = false; res.reason = why; return res; }
    if(words.some(function(w){ return PRON_BAD[w.split("'")[0]]; })) return reject('pron');
    var nContent = mk.filter(function(wi){ return kind[wi] === 'content' || (kind[wi] === 'verb' && !LIGHT[words[wi]]); }).length;
    if(words.length >= 7 && nContent >= 3) return reject('long');
    if(ART[words[words.length - 1]]) return reject('edge');
    var li0 = (words[0] === 'very' && words[1] === 'like') ? 1 : 0;
    if(words[li0] === 'like' && words.length > li0 + 1 && ART[words[li0 + 1]] && !((li0 in m) && toks[m[li0]].upos === 'VERB')) return reject('simile');
    var li = words.indexOf('like');
    if(li >= 0 && words[0] !== 'as'){
      var nouns = []; for(var wi = li + 1; wi < words.length; wi++) if(kind[wi] === 'content') nouns.push(wi);
      if(nouns.length && nouns.every(function(x){ return glossed(toks[m[x]].gl || '', pl); })) return reject('simile');
    }
    if(MANNER.test(words.join(' '))) return reject('manner');
    var simileAs = words[0] === 'as' && words.indexOf('as', 2) >= 0;
    var binomial = words.some(function(w){ return BINOM[w]; });
    var greeting = words.length === 2 && words[0] === 'good' && !!GREET[words[1]];
    var cl = Object.keys(content);
    if(!hasVerb && !hasPlace && !simileAs && !binomial && !greeting && !words.some(function(w){ return IDIOM_ADJ[w]; }) && cl.length >= 2 &&
       cl.every(function(k){ return glossed(toks[content[k]].gl || '', pl); })) return reject('free');
    return res;
  }
  var EDGE = /^[\s.,;:!?"'“”‘’()\[\]—–\-_]+|[\s.,;:!?"'“”‘’()\[\]—–\-_]+$/g;
  /* paczka rozdziału -> kopia z odfiltrowanymi frazami (oryginał, np. z pamięci batchy, zostaje nietknięty) */
  function clean(pkg){
    if(!pkg || !Array.isArray(pkg.phrases) || !pkg.phrases.length || !Array.isArray(pkg.sentences)) return pkg;
    var out = {}; Object.keys(pkg).forEach(function(k){ out[k] = pkg[k]; });
    var bySid = Object.create(null);
    out.sentences = pkg.sentences.map(function(s){
      var c = {}; Object.keys(s).forEach(function(k){ c[k] = s[k]; });
      c.tokens = (s.tokens || []).map(function(t){ return Object.assign({}, t); });
      bySid[c.sentence_id] = c; return c;
    });
    var ph = [], remap = {}, stats = {kept: 0, trimmed: 0, dropped: 0, reasons: {}};
    pkg.phrases.forEach(function(P, pi){
      if(!P) return;
      var occ = [];
      (P.occurrences || []).forEach(function(o){
        var s = bySid[o.sentence_id]; if(!s || !(o.a <= o.b) || o.b >= s.tokens.length){ occ.push(o); return; }
        var r = judge(P.key || P.label, s.tokens.slice(o.a, o.b + 1), P.gl || '', o.ctx || P.ctx || '');
        if(!r.keep){ stats.dropped++; stats.reasons[r.reason] = (stats.reasons[r.reason] || 0) + 1; return; }
        if(r.reason === 'trim'){
          stats.trimmed++;
          var a = o.a + r.a, b = o.a + r.b;
          o = Object.assign({}, o, {a: a, b: b, label: s.tokens.slice(a, b + 1).map(function(t){ return String(t.t || '').replace(/_/g, ''); }).join(' ').replace(EDGE, '')});
        } else stats.kept++;
        occ.push(o);
      });
      if(!occ.length) return;
      remap[pi] = ph.length;
      ph.push(Object.assign({}, P, {occurrences: occ}));
    });
    out.phrases = ph;
    /* tokeny: ph tylko w zakresie zachowanego wystąpienia; słowa wolne tracą po */
    var inPh = Object.create(null), outside = Object.create(null);
    out.sentences.forEach(function(s){
      s.tokens.forEach(function(t, ti){
        if(t.ph == null) return;
        var np = remap[t.ph], P = np == null ? null : ph[np];
        var ok = P && P.occurrences.some(function(o){ return o.sentence_id === s.sentence_id && o.a <= ti && ti <= o.b; });
        if(ok) t.ph = np; else { delete t.ph; delete t.po; }
      });
      s.tokens.forEach(function(t){
        if(t.func || t.pn || !t.lem) return;
        (t.ph != null ? inPh : outside)[t.lem] = 1;
      });
    });
    out.sentences.forEach(function(s){ s.tokens.forEach(function(t){ if(t.po && outside[t.lem]) delete t.po; }); });
    if(pkg.lexicon && typeof pkg.lexicon === 'object'){
      var lx = {}; Object.keys(pkg.lexicon).forEach(function(k){
        var v = pkg.lexicon[k];
        lx[k] = (v && v.phrase_only && outside[k]) ? Object.assign({}, v, {phrase_only: false}) : v;
      });
      out.lexicon = lx;
    }
    try{ Object.defineProperty(out, '__phraseFilter', {value: stats, enumerable: false}); }catch(e){}
    return out;
  }
  return {judge: judge, clean: clean, version: 'phrase-filter@1'};
})();

function mergeChapter(n, parts, m, complete){
  return phraseFilter.clean(mergeChapterRaw(n, parts, m, complete));
}
function mergeChapterRaw(n, parts, m, complete){
  var out = null, seen = Object.create(null), phIdx = Object.create(null), phPos = Object.create(null);
  parts.forEach(function(J){
    var f = fragOf(J, n); if(!f) return;
    if(!out){
      out = {};
      Object.keys(f).forEach(function(k){ out[k] = f[k]; });
      out.sentences = []; out.phrases = []; out.lexicon = {}; out.games = {};
      out.chapter = {}; Object.keys(f.chapter || {}).forEach(function(k){ out.chapter[k] = f.chapter[k]; });
    }
    var loc = [];   // indeks frazy w tym fragmencie -> indeks w scalonej liście (tokeny `ph` są lokalne dla fragmentu)
    (f.phrases || []).forEach(function(ph, li){
      if(!ph) return; var k = String(ph.key || '');
      var cur = phIdx[k];
      if(!cur){
        cur = {}; Object.keys(ph).forEach(function(x){ cur[x] = ph[x]; }); cur.occurrences = [];
        phIdx[k] = cur; phPos[k] = out.phrases.length; out.phrases.push(cur);
      }
      loc[li] = phPos[k];
      (ph.occurrences || []).forEach(function(o){
        if(!cur.occurrences.some(function(q){ return q.sentence_id === o.sentence_id && q.a === o.a && q.b === o.b; })) cur.occurrences.push(o);
      });
    });
    (f.sentences || []).forEach(function(s){
      if(!s || seen[s.sentence_id]) return;
      seen[s.sentence_id] = 1;
      if((s.tokens || []).some(function(t){ return t && t.ph != null && loc[t.ph] !== t.ph; })){
        var c = {}; Object.keys(s).forEach(function(x){ c[x] = s[x]; });
        c.tokens = s.tokens.map(function(t){ return t && t.ph != null ? Object.assign({}, t, {ph: loc[t.ph] != null ? loc[t.ph] : null}) : t; });
        s = c;
      }
      out.sentences.push(s);
    });
    var lx = f.lexicon || {};
    Object.keys(lx).forEach(function(k){
      var a = out.lexicon[k], b = lx[k];
      if(!a){ out.lexicon[k] = b; return; }
      if(!a.gl && b && b.gl){ a = out.lexicon[k] = Object.assign({}, a, {gl: b.gl}); }
      if(b && Array.isArray(b.forms)){
        var fs = (a.forms || []).slice(); b.forms.forEach(function(x){ if(fs.indexOf(x) < 0) fs.push(x); });
        out.lexicon[k] = Object.assign({}, a, {forms: fs});
      }
      if(a.phrase_only && b && !b.phrase_only) out.lexicon[k] = Object.assign({}, out.lexicon[k], {phrase_only: false});
    });
    var gm = f.games || {};
    Object.keys(gm).forEach(function(k){
      if(Array.isArray(gm[k])) out.games[k] = (out.games[k] || []).concat(gm[k]);
      else if(out.games[k] == null) out.games[k] = gm[k];
    });
  });
  if(!out) throw new Error('chapter-missing ' + n);
  out.sentences.sort(function(a, b){ return sidOrd(a.sentence_id) - sidOrd(b.sentence_id); });
  var mc = (m.chapters || []).filter(function(c){ return +c.n === n; })[0];
  if(mc){ if(mc.title && !out.chapter.title) out.chapter.title = mc.title; if(mc.sentence_count) out.chapter.sentence_count = mc.sentence_count; }
  out.chapter.n = n;
  out.complete = !!complete;
  return out;
}
var merged = Object.create(null);
function chapter(num, n){
  num = parseInt(num, 10); n = parseInt(n, 10);
  return manifest(num).then(function(m){
    var bi = batchInfo(m);
    if(!bi) return getJSON('data/books/' + num + '/chapters/' + pad2(n) + '.json').then(phraseFilter.clean);
    var x = bi.chB[n];
    var P = bi.chP[n];
    var J = bi.chJ[n];
    if(x && x.a > bi.front && J && !(P && P.n < J.a)){
      /* przeskok: gotowe batche za frontem (od batcha czytelnika) — rozdział od pierwszego gotowego batcha, niepełny */
      var hj = m.text_hash || (m.book && m.book.text_hash) || '';
      var kj = num + '|' + n + '|j' + J.a + '-' + J.z + '|' + hj + '|' + (m.__src || '');
      if(!merged[kj]){
        var pj = []; for(var bj = J.a; bj <= J.z; bj++) pj.push(batchFile(num, bj, m));
        merged[kj] = Promise.all(pj).then(function(parts){ var o = mergeChapter(n, parts, m, false); o.jump = {a: J.a, z: J.z}; return o; });
        merged[kj].catch(function(){ delete merged[kj]; });
      }
      return merged[kj];
    }
    if(x && x.a > bi.front && P && m.__partials && m.__partials[P.n]){
      /* przeskok: tylko okno zdań z pliku częściowego (sam angielski albo z tłumaczeniem) — tymczasowe, bez pamięci na stałe */
      var D = m.__partials[P.n];
      var out = mergeChapter(n, [D], m, false);
      out.partial = {batch: P.n, en_only: !!D.partial.en_only, from_sid: D.partial.from_sid, last_sid: D.partial.last_sid};
      return out;
    }
    if(!x || x.a > bi.front) throw new Error('chapter-not-ready ' + n);
    var last = Math.min(x.z, bi.front);
    var key = num + '|' + n + '|' + last + '|' + textHash(m) + '|' + (m.__src || '');
    if(!merged[key]){
      var ps = []; for(var b = x.a; b <= last; b++) ps.push(batchFile(num, b, m));
      merged[key] = Promise.all(ps).then(function(parts){ return mergeChapter(n, parts, m, x.z <= bi.front); });
      merged[key].catch(function(){ delete merged[key]; });
    }
    return merged[key];
  });
}

function applyBatches(bk, m, bi){
  var out = {}; Object.keys(bk).forEach(function(k){ out[k] = bk[k]; });
  var src = Array.isArray(m.chapters) && m.chapters.length ? m.chapters : (bk.chapters || []);
  out.chapters = src.map(function(c){
    var x = bi.chB[+c.n], P = bi.chP[+c.n];
    var J = bi.chJ[+c.n];
    var o = { n: +c.n, title: c.title || '', sentence_count: c.sentence_count,
              ready: !!(x && x.a <= bi.front) || !!P || !!J, complete: !!(x && x.z <= bi.front) };
    if(J && !(x && x.a <= bi.front) && !(P && P.n < J.a)) o.jump = J.a + '-' + J.z;            // gotowe batche za frontem
    else if(P && !(x && x.a <= bi.front)) o.partial = P.en_only ? 'en' : 'pl';   // okno po przeskoku (tymczasowe)
    return o;
  }).sort(function(a, b){ return a.n - b.n; });
  if(!out.chapters_total) out.chapters_total = out.chapters.length;
  out.batched = true;
  out.progress_pct = bi.pct; out.batches_ready = bi.ready; out.batches_total = bi.total;
  out.ready_through = bi.front; out.processing = bi.processing; out.processing_n = bi.processing_n; out.failed_n = bi.failed_n; out.complete = bi.complete;
  if(m.__src === 'idb') out.offline = true;
  return out;
}
function decorate(bk){
  if(!bk || !(+bk.num > 0)) return Promise.resolve(bk);
  return manifest(bk.num).then(function(m){ var bi = batchInfo(m); return bi ? applyBatches(bk, m, bi) : bk; },
                               function(){ return bk; });
}
/* Promise.all z ograniczeniem równoległości (katalog może mieć wiele pozycji) */
function mapLimit(arr, lim, fn){
  var out = new Array(arr.length), i = 0;
  function next(){ if(i >= arr.length) return Promise.resolve(); var j = i++; return Promise.resolve(fn(arr[j])).then(function(v){ out[j] = v; return next(); }); }
  var ws = []; for(var w = 0; w < Math.min(lim, arr.length); w++) ws.push(next());
  return Promise.all(ws).then(function(){ return out; });
}
/* lektury znane lokalnie (prośby użytkownika, dodane wcześniej, pobrane do telefonu), a nieobecne w katalogu */
var WBOOKS_KEY = 'eg_worker_books_v1';
function localNumsList(){
  var nums = [];
  try{ (JSON.parse(storage.getItem('eg_book_requests_v1') || '[]') || []).forEach(function(r){ if(r && +r.num > 0) nums.push(+r.num); }); }catch(e){}
  try{ (JSON.parse(storage.getItem(WBOOKS_KEY) || '[]') || []).forEach(function(n){ if(+n > 0) nums.push(+n); }); }catch(e){}
  return nums;
}
function workerOnlyBooks2(have, extra){
  var nums = localNumsList().concat(extra || []);
  nums = nums.filter(function(n, i){ return nums.indexOf(n) === i && !have[n]; });
  return Promise.all(nums.map(function(n){
    return manifest(n).then(function(m){
      var bi = batchInfo(m); if(!bi) return null;
      var b = m.book || {};
      var known = []; try{ known = JSON.parse(storage.getItem(WBOOKS_KEY) || '[]') || []; }catch(e){}
      if(known.indexOf(n) < 0){ known.push(n); storage.setItem(WBOOKS_KEY, JSON.stringify(known)); }
      return applyBatches({ id: b.book_id || ('gutenberg:' + n), num: n, title: b.title || '', author: b.author || '', workerOnly: true }, m, bi);
    }, function(){ return null; });
  })).then(function(a){ return a.filter(Boolean); });
}
/* bez sieci: tylko książki z częściami zapisanymi w telefonie */
function offlineList(){
  return idbAllRecs().then(function(recs){
    return recs.filter(function(r){ return r && Object.keys(r.parts || {}).length; }).map(function(r){
      var m = manifestFromRec(r.num, r); if(!m) return null;
      var bi = batchInfo(m); if(!bi) return null;
      manCache[r.num] = {p: Promise.resolve(m), t: Date.now()};
      return applyBatches({ id: 'gutenberg:' + r.num, num: +r.num, title: r.title || '', author: r.author || '', workerOnly: true }, m, bi);
    }).filter(Boolean).sort(function(a, b){ return a.num - b.num; });
  });
}
var lastListOffline = false;
function catalog(){
  return api('/catalog', {cache: 'no-cache'}).then(function(c){ return (c && Array.isArray(c.books)) ? c.books : []; });
}
function listBooks(){
  if(isOffline()){ lastListOffline = true; return offlineList(); }
  return catalog().then(function(arr){
    lastListOffline = false;
    var have = {}, books = [];
    arr.forEach(function(b){ if(b && +b.num > 0 && !have[+b.num]){ have[+b.num] = 1;
      books.push({ id: 'gutenberg:' + (+b.num), num: +b.num, title: b.title || '', author: b.author || '', workerOnly: true, catalog: true }); } });
    return idbAllRecs().then(function(recs){
      var stored = recs.map(function(r){ return +r.num; });
      return Promise.all([mapLimit(books, 6, decorate), workerOnlyBooks2(have, stored)]);
    }).then(function(r){ return r[0].concat(r[1]); });
  }, function(e){
    if(isNetErr(e)){ lastListOffline = true; return offlineList(); }
    throw e;
  });
}

/* wyzwalanie kolejnych batchy: k = batch najdalej przeczytanego zdania; potrzebne 1…k+LOOKAHEAD */
var progSent = Object.create(null);
var progBusy = Object.create(null);
/* Play (publiczna, darmowa): postęp wysyłamy WYŁĄCZNIE dla lektur użytkownika — otwartych w Czytaniu, czytanych, dodanych albo
   zleconych przez niego. Samo wyświetlenie katalogu w Bibliotece nie może generować zleceń dla cudzych książek (koszt wspólny). */
var OWN_KEY = 'eg_own_books_v1';
function ownList(){ try{ var a = JSON.parse(storage.getItem(OWN_KEY) || '[]'); return Array.isArray(a) ? a : []; }catch(e){ return []; } }
function markOwn(num){
  num = parseInt(num, 10);
  if(!(num > 0)) return;
  var a = ownList();
  if(a.indexOf(num) < 0){ a.push(num); storage.setItem(OWN_KEY, JSON.stringify(a)); }
}
function isOwn(num){
  num = parseInt(num, 10);
  if(!(num > 0)) return false;
  if(ownList().indexOf(num) >= 0) return true;
  if(parseInt(storage.getItem('eg_current_book_v1'), 10) === num) return true;   // wybrana jawnie (Biblioteka → Czytaj)
  if(storage.getItem('eg_read_max_' + num) || storage.getItem('eg_read_pos_' + num)) return true;
  return localNumsList().indexOf(num) >= 0;   // prośby użytkownika i dodane przez niego lektury
}
function progress(num, sid, force, reading){
  num = parseInt(num, 10);
  if(!(num > 0) || isOffline()) return Promise.resolve({sent: false, reason: 'offline'});
  if(!isOwn(num)) return Promise.resolve({sent: false, reason: 'not-own'});
  if(progBusy[num]) return Promise.resolve({sent: false, reason: 'busy'});
  return manifest(num).then(function(m){
    var bi = batchInfo(m);
    if(!bi || m.__src !== 'worker') return {sent: false, reason: 'no-batches'};
    var k = batchOfSid(bi, sid);
    if(k > bi.front){
      sid = validSid[num] || ''; k = batchOfSid(bi, sid);
      if(k > bi.front){ sid = ''; k = 0; }
    } else if(sid) validSid[num] = sid;
    var need = bi.batches.some(function(b){ return b.n <= Math.max(k + LOOKAHEAD, START_BATCHES) && b.status === 'pending'; });
    var last = progSent[num], now = Date.now();
    var H = health[num] || {};
    if(!force){
      if(!need){
        var beat = reading && k > 0 && (!last || last.k !== k || now - last.t >= HEARTBEAT_MS);
        if(!beat) return {sent: false, reason: 'not-needed', k: k};
      } else if(last && last.k === k && now - last.t < (H.limited ? LIMITED_BACKOFF_MS : PROGRESS_MIN_MS)) return {sent: false, reason: 'throttle', k: k};
    }
    progSent[num] = {k: k, t: now};
    progBusy[num] = true;
    return api('/books/' + num + '/progress', {method: 'POST', body: {sentence_id: sid ? String(sid) : null}})
      .then(function(res){
              progBusy[num] = false;
              setHealth(num, {limited: res && res.limited || null, failed: res && res.failed && res.failed.length ? res.failed : null,
                              error: null, requested: (res && res.requested || []).concat(res && res.in_progress || []), usage: res && res.usage || null});
              manifest(num, true).catch(function(){}); return {sent: true, k: k, res: res}; },
            function(e){
              progBusy[num] = false;
              var d = errData(e);
              setHealth(num, {error: d.error || errCode(e), message: errorMessage(d.error, d.details, d.message), limited: isLimitCode(d.error) && /^daily_/.test(d.error) ? d.error : null});
              return {sent: false, reason: errCode(e), k: k};
            });
  }).catch(function(){ progBusy[num] = false; return {sent: false, reason: 'manifest'}; });
}
/* „Przygotuj dalej”: zleca kolejne (niegotowe) części książki NIEZALEŻNIE od pozycji czytania — serwer: POST /progress z polem ahead (max MAX_BATCHES_PER_CALL) */
function prepareAhead(num){
  num = parseInt(num, 10);
  if(!(num > 0) || isOffline()) return Promise.resolve({sent: false, reason: 'offline'});
  if(!isOwn(num)) return Promise.resolve({sent: false, reason: 'not-own'});
  if(progBusy[num]) return Promise.resolve({sent: false, reason: 'busy'});
  progBusy[num] = true;
  return api('/books/' + num + '/progress', {method: 'POST', body: {sentence_id: validSid[num] ? String(validSid[num]) : null, ahead: 3}})
    .then(function(res){
      progBusy[num] = false;
      setHealth(num, {limited: res && res.limited || null, failed: res && res.failed && res.failed.length ? res.failed : null,
                      error: null, requested: (res && res.requested || []).concat(res && res.in_progress || []), usage: res && res.usage || null});
      manifest(num, true).catch(function(){}); return {sent: true, res: res};
    }, function(e){
      progBusy[num] = false;
      var d = errData(e);
      setHealth(num, {error: d.error || errCode(e), message: errorMessage(d.error, d.details, d.message), limited: isLimitCode(d.error) && /^daily_/.test(d.error) ? d.error : null});
      return {sent: false, reason: errCode(e)};
    });
}
var health = Object.create(null);
function setHealth(num, h){
  h.at = Date.now(); health[num] = h;
  watchers.slice().forEach(function(w){ if(w.num === num && w.health){ try{ w.health(getHealth(num)); }catch(e){} } });
}
function getHealth(num){
  num = parseInt(num, 10);
  var h = health[num] || {}, out = {conn: isOffline() ? 'off' : apiState, connErr: apiLastErr ? apiLastErr.code : null};
  Object.keys(h).forEach(function(k){ out[k] = h[k]; });
  return out;
}
var seenSid = Object.create(null);
var validSid = Object.create(null);
function reportSid(num){ return seenSid[parseInt(num, 10)] || ''; }
function markSeen(num, sid){
  num = parseInt(num, 10); sid = String(sid || '');
  if(!(num > 0) || sidOrd(sid) < 0 || sidOrd(sid) <= sidOrd(seenSid[num])) return;
  markOwn(num); seenSid[num] = sid; progress(num, sid, false, true);
  prefetchAhead(num, sid);
}

/* nowa książka: POST progress {sentence_id:null} — walidacja na serwerze, limity nowych tytułów, batche 1–3.
   Wynik: {ok:true, res} albo {ok:false, code, message (po polsku), details, limit: bool}. */
function addBook(num){
  num = parseInt(num, 10);
  if(!(num > 0)) return Promise.resolve({ok: false, code: 'bad_book', message: 'Niepoprawny numer książki.'});
  if(isOffline()) return Promise.resolve({ok: false, code: 'offline', message: errorMessage('offline'), offline: true});
  return api('/books/' + num + '/progress', {method: 'POST', body: {sentence_id: null}}).then(function(res){
    var known = []; try{ known = JSON.parse(storage.getItem(WBOOKS_KEY) || '[]') || []; }catch(e){}
    if(known.indexOf(num) < 0){ known.push(num); storage.setItem(WBOOKS_KEY, JSON.stringify(known)); }
    markOwn(num);
    delete manCache[num];
    setHealth(num, {limited: res && res.limited || null, error: null, requested: res && res.requested || []});
    return {ok: true, res: res, via: 'p/v1/progress'};
  }, function(e){
    var d = errData(e), code = d.error || errCode(e);
    var msg = errorMessage(code, d.details, d.message);
    lsSet('eg__last_api_err', JSON.stringify({op: 'add', book: num, code: code, status: d.status, at: new Date().toISOString()}));
    setHealth(num, {error: code, message: msg, limited: /^daily_/.test(code) ? code : null});
    return {ok: false, code: code, message: msg, details: d.details, limit: isLimitCode(code), offline: isNetErr(e)};
  });
}
function searchBooks(q){
  q = String(q || '').slice(0, 120);
  return api('/search?q=' + encodeURIComponent(q)).then(function(r){
    return {ok: true, source: r.source, hits: Array.isArray(r.hits) ? r.hits : []};
  }, function(e){ return {ok: false, code: errCode(e), message: errorMessage(errCode(e), e.details, e.message), hits: []}; });
}
function limits(){ return api('/limits', {cache: 'no-store'}); }

/* obserwacja stanu lektury przez ekrany */
var watchers = [];
var polls = Object.create(null);
function sigOf(m){
  var bi = batchInfo(m);
  return (m.batches || []).map(function(b){ return b.n + (b.status || '').charAt(0); }).join(',') + '|' + (bi ? bi.processing_n + '/' + bi.failed_n : '') + '|' + m.progress_pct + '|' + textHash(m) + '|' + (m.__src || '');
}
function onManifest(num, m){
  var P = polls[num] || (polls[num] = {sig: null, timer: null});
  var s = sigOf(m);
  if(P.sig !== null && P.sig !== s){
    var sm = summary(num, m);
    watchers.slice().forEach(function(w){ if(w.num === num){ try{ w.cb(sm); }catch(e){} } });
  }
  P.sig = s;
  schedulePoll(num, m);
}
function schedulePoll(num, m){
  var P = polls[num]; if(!P) return;
  if(P.timer){ clearTimeout(P.timer); P.timer = null; }
  if(!watchers.some(function(w){ return w.num === num; })) return;
  var bi = batchInfo(m); if(!bi) return;
  var k = Math.min(batchOfSid(bi, reportSid(num)), bi.front);
  var waiting = m.__src === 'worker' && bi.batches.some(function(b){ return b.n <= Math.max(k + LOOKAHEAD, START_BATCHES) && b.status !== 'ready'; });
  if(!bi.processing && !waiting) return;
  P.timer = setTimeout(function(){
    P.timer = null;
    if(document.visibilityState === 'hidden' || isOffline()){ schedulePoll(num, m); return; }
    manifest(num, true).then(function(m2){ progress(num, reportSid(num)); return m2; }).catch(function(){ schedulePoll(num, m); });
  }, pollMs());
}
function watch(num, cb, healthCb){
  num = parseInt(num, 10);
  if(!(num > 0) || typeof cb !== 'function') return function(){};
  var w = {num: num, cb: cb, health: typeof healthCb === 'function' ? healthCb : null}; watchers.push(w);
  manifest(num).then(function(m){ schedulePoll(num, m); }).catch(function(){});
  return function(){ var i = watchers.indexOf(w); if(i >= 0) watchers.splice(i, 1); };
}
function clearWatchers(){
  watchers.length = 0;
  Object.keys(polls).forEach(function(n){ if(polls[n].timer){ clearTimeout(polls[n].timer); polls[n].timer = null; } });
}
function refreshWatched(){
  var nums = []; watchers.forEach(function(w){ if(nums.indexOf(w.num) < 0) nums.push(w.num); });
  nums.forEach(function(n){ manifest(n, true).catch(function(){}); });
}
document.addEventListener('visibilitychange', function(){ if(document.visibilityState === 'visible') refreshWatched(); });
window.addEventListener('online', refreshWatched);
var MAX_RE = /^eg_read_max_(\d+)$/;

var books = {
  list: listBooks,
  manifest: function(num, fresh){ return manifest(num, fresh); },
  health: getHealth,
  chapter: chapter,
  status: function(num, fresh){ return manifest(num, fresh).then(function(m){ return summary(num, m); }); },
  progress: function(num){ return progress(num, reportSid(num), false); },
  start: function(num){ return progress(num, reportSid(num), false); },
  seen: markSeen,
  prepareAhead: prepareAhead,
  own: markOwn,
  isOwn: isOwn,
  add: addBook,
  search: searchBooks,
  watch: watch,
  workerUrl: workerUrl,
  remote: function(){ return isOffline() ? 'off' : apiState; },
  catalog: catalog,
  limits: limits,
  lastListOffline: function(){ return lastListOffline; },
  api: API
};

/* ---------- EG.offline: treść lektur w telefonie (IndexedDB) ---------- */
function partsOf(rec){ return Object.keys((rec && rec.parts) || {}).map(Number).filter(function(n){ return n > 0; }).sort(function(a, b){ return a - b; }); }
function bytesOf(rec){ var s = 0; Object.keys((rec && rec.parts) || {}).forEach(function(n){ s += +rec.parts[n] || 0; }); return s; }
function readyOfRec(rec){
  if(!rec || !rec.json) return [];
  try{ var m = JSON.parse(rec.json); return (m.batches || []).filter(function(b){ return b && b.status === 'ready'; }).map(function(b){ return +b.n; }); }catch(e){ return []; }
}
function totalOfRec(rec){ try{ var m = JSON.parse(rec.json); return +m.batches_total || (m.batches || []).length; }catch(e){ return 0; } }
function textStatus(num){
  num = parseInt(num, 10);
  return idbGetRec(num).then(function(rec){
    var parts = partsOf(rec), ready = readyOfRec(rec);
    var missing = ready.filter(function(n){ return parts.indexOf(n) < 0; });
    return { num: num, supported: !!window.indexedDB, stored: parts, parts: parts.length, ready: ready.length, total: rec ? totalOfRec(rec) : 0,
             missing: missing, complete: !!rec && ready.length > 0 && missing.length === 0,
             textAll: !!rec && totalOfRec(rec) > 0 && partsOf(rec).filter(function(n){ return n <= totalOfRec(rec); }).length >= totalOfRec(rec),   // pobrane WSZYSTKIE części książki (nie tylko gotowe na serwerze) bytes: bytesOf(rec), pinned: !!(rec && rec.pinned),
             title: rec && rec.title || '' };
  });
}
var downloading = Object.create(null);
function downloadText(num, onProgress){
  num = parseInt(num, 10);
  if(downloading[num]) return downloading[num];
  if(isOffline()) return Promise.resolve({ok: false, code: 'offline', message: 'Brak internetu — pobieranie do offline wymaga połączenia.'});
  var cb = typeof onProgress === 'function' ? onProgress : function(){};
  try{ if(navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function(){}); }catch(e){}
  var p = manifest(num, true).then(function(m){
    if(m.__src !== 'worker') throw apiErr('offline', 'Brak połączenia z serwerem lektur.');
    var bi = batchInfo(m); if(!bi) throw apiErr('no_batches', 'Ta lektura nie ma części do pobrania.');
    return idbPutManifest(num, m, {create: true, pinned: true}).then(function(){ return idbGetRec(num); }).then(function(rec){
      var have = (rec && rec.parts) || {};
      var ready = bi.batches.filter(function(b){ return b.status === 'ready'; }).map(function(b){ return +b.n; });
      var todo = ready.filter(function(n){ return !have[n]; });
      var done = ready.length - todo.length, total = ready.length, failed = [];
      cb({done: done, total: total, n: null});
      var i = 0;
      function worker(){
        if(i >= todo.length) return Promise.resolve();
        var n = todo[i++];
        return fetchBatchText(num, n, m).then(function(){ done++; cb({done: done, total: total, n: n}); },
                                                function(e){ failed.push(n); if(isNetErr(e) && isOffline()) throw e; }).then(worker);
      }
      return Promise.all([worker(), worker()]).then(function(){
        return offStatus(num).then(function(st){
          st.ok = failed.length === 0; st.failed = failed;
          if(failed.length){ st.code = 'partial'; st.message = 'Nie udało się pobrać ' + failed.length + ' z ' + total + ' części — spróbuj ponownie.'; }
          return st;
        });
      });
    });
  }).catch(function(e){
    return {ok: false, code: errCode(e), message: e && e.code === 'offline' ? 'Brak internetu — pobieranie do offline wymaga połączenia.' : 'Nie udało się pobrać książki: ' + (e && e.message || e) + '.'};
  });
  downloading[num] = p;
  p.then(function(){ delete downloading[num]; }, function(){ delete downloading[num]; });
  return p;
}
function removeText(num){
  num = parseInt(num, 10);
  return idbRemoveBook(num).then(function(){
    Object.keys(cache).forEach(function(k){ if(k.indexOf('B|' + num + '|') === 0) delete cache[k]; });
    Object.keys(merged).forEach(function(k){ if(k.indexOf(num + '|') === 0) delete merged[k]; });
    delete manCache[num];
    return {ok: true, num: num};
  }, function(e){ return {ok: false, num: num, message: String(e && e.message || e)}; });
}
/* ----- całość (tekst + nagrania audio, 06.12.2026): jeden przycisk „Pobierz całą książkę do trybu offline” ----- */
function audioStatus(num){ return audio.bookStatus(num).catch(function(){ return null; }); }
function offStatus(num){
  num = parseInt(num, 10);
  return Promise.all([textStatus(num), audioStatus(num)]).then(function(r){
    var st = r[0], au = r[1];
    st.audio = au;                                                    // {total, have, bytes, complete, partial, usedKeep, max} albo null
    st.textComplete = st.complete;                                    // wszystkie GOTOWE części tekstu pobrane (reszta może być jeszcze w przygotowaniu)
    st.audioBytes = au ? au.bytes : 0;
    st.audioReady = !!(au && au.total > 0);                           // są gotowe nagrania do pobrania
    st.complete = st.textComplete && (!st.audioReady || !!au.complete);   // wszystko, co gotowe, jest pobrane
    st.allDone = !!st.textAll && (!st.audioReady || !!au.complete);       // pobrana CAŁA książka (wszystkie części, tekst i nagrania)
    st.bytes = (st.bytes || 0) + st.audioBytes;
    return st;
  });
}
function downloadBook(num, onProgress){
  num = parseInt(num, 10);
  var cb = typeof onProgress === 'function' ? onProgress : function(){};
  function emitP(o){ try{ cb(o); }catch(e){} }
  var TEXT_W = 10;                                                    // tekst to ułamek rozmiaru nagrań: 0–10% paska
  return downloadText(num, function(p){
    emitP({phase: 'text', done: p.done, total: p.total, n: p.n, pct: p.total ? Math.round(TEXT_W * p.done / p.total) : 0});
  }).then(function(tr){
    if(!tr || !tr.ok) return tr;                                      // tekst nie pobrany — komunikat z downloadText
    return audio.downloadBook(num, function(p){
      emitP({phase: 'audio', done: p.batchesDone, total: p.batchesTotal, n: p.batch, bytes: p.done, bytesTotal: p.total,
             pct: Math.min(100, TEXT_W + Math.round((100 - TEXT_W) * p.pct / 100))});
    }).then(function(ar){
      if(ar && ar.ok === false && ar.code === 'nothing'){             // nagrania jeszcze nieprzygotowane — tekst jest, audio dojdzie później
        return offStatus(num).then(function(st){ st.ok = true; st.audioPending = true; st.message = 'Tekst jest w telefonie, ale nagrania tej książki nie są jeszcze gotowe — wróć do pobierania później.'; return st; });
      }
      return offStatus(num).then(function(st){
        if(ar && ar.ok === false){ st.ok = false; st.code = ar.code; st.message = ar.message; }
        else st.ok = true;
        return st;
      });
    });
  });
}
function removeBook(num){
  num = parseInt(num, 10);
  return Promise.all([removeText(num), audio.removeBook(num).catch(function(){ return null; })]).then(function(r){ return r[0]; });
}
function usage(){
  return Promise.all([idbAllRecs(), audio.usage().catch(function(){ return {max: audio.limitBytes, keepBytes: 0, usedBytes: 0, books: []}; })]).then(function(x){
    var recs = x[0], au = x[1], ab = {}; au.books.forEach(function(b){ ab[b.book] = b.bytes; });
    var list = recs.map(function(r){ return { num: +r.num, title: r.title || '', author: r.author || '', parts: partsOf(r).length,
      ready: readyOfRec(r).length, total: totalOfRec(r), bytes: bytesOf(r) + (ab[+r.num] || 0), audioBytes: ab[+r.num] || 0, pinned: !!r.pinned }; })
      .filter(function(b){ return b.parts > 0 || b.audioBytes > 0; }).sort(function(a, b){ return b.bytes - a.bytes; });
    var bytes = list.reduce(function(s, b){ return s + b.bytes; }, 0);
    var est = (navigator.storage && navigator.storage.estimate) ? navigator.storage.estimate().catch(function(){ return null; }) : Promise.resolve(null);
    return est.then(function(e){
      return { supported: !!window.indexedDB, bytes: bytes, quota: e && e.quota || null, used: e && e.usage || null, books: list,
               audioBytes: au.keepBytes, audioLimit: au.max };
    });
  });
}
var offline = { status: offStatus, downloadBook: downloadBook, removeBook: removeBook, usage: usage,
                list: function(){ return usage().then(function(u){ return u.books; }); },
                isOffline: isOffline, supported: function(){ return !!window.indexedDB; } };

/* ---------- kopia zapasowa (eksport / import kluczy EG.storage) ---------- */
var BACKUP_KIND = 'education-game-backup';
function exportData(){
  var keys = {}; Object.keys(mem).sort().forEach(function(k){ keys[k] = mem[k]; });
  return { kind: BACKUP_KIND, version: 1, app: 'Education game', exported_at: new Date().toISOString(), keys: keys };
}
/* tryb: 'replace' (domyślnie) — klucze spoza kopii są usuwane; 'merge' — tylko dopisanie/nadpisanie */
function importData(obj, mode){
  if(typeof obj === 'string'){ try{ obj = JSON.parse(obj); }catch(e){ throw apiErr('bad_backup', 'To nie jest plik kopii zapasowej (niepoprawny JSON).'); } }
  if(!obj || obj.kind !== BACKUP_KIND || !obj.keys || typeof obj.keys !== 'object') throw apiErr('bad_backup', 'To nie jest plik kopii zapasowej Education game.');
  if(+obj.version > 1) throw apiErr('bad_backup', 'Kopia pochodzi z nowszej wersji aplikacji — zaktualizuj aplikację.');
  var keys = Object.keys(obj.keys).filter(function(k){ return isAppKey(k) && typeof obj.keys[k] === 'string'; });
  var n = 0;
  if(mode !== 'merge') Object.keys(mem).forEach(function(k){ if(!Object.prototype.hasOwnProperty.call(obj.keys, k)){ storage.removeItem(k); } });
  keys.forEach(function(k){ storage.setItem(k, obj.keys[k]); n++; });
  emit(null);
  return {ok: true, keys: n};
}

/* ---------- AUDIO: nagrania Kokoro (EG.audio) ----------
 * Decyzja Marcina 04.12.2026: TYLKO Kokoro — bez głosu claude.ai i bez syntezy przeglądarki. Brak nagrania = stan
 * „Audio w przygotowaniu” + krótki komunikat na ekranie.
 * KONTRAKT (konektor „Education game batches”):
 *   book_audio_meta {book, n} -> {v, book, n, voice, format:'mp3', bitrate, sample_rate, bytes, asset, release,
 *                                 sentences:[{sid, b0, b1, dur, words:[[ti, start, end]]|null}]}  albo błąd audio_not_ready
 *   book_audio {book, n, from, to} -> {from, to, total, data_b64, etag}  (maks. 196608 bajtów na wywołanie)
 *   book_manifest: batches[i].audio = pending|processing|ready|failed
 * Zdanie b0..b1 (b1 bez bajtu b1) jest niezależnie dekodowalnym MP3 (CBR 32 kb/s, mono, 24 kHz); kwestia = sklejone bajty
 * kolejnych zdań w jednym Blobie. words[].ti = indeks tokenu w sentence.tokens; start/end w sekundach od początku zdania.
 * Pamięć: bajty pliku batcha w kawałkach po 196608 B (kawałek k = bajty k*CH … (k+1)*CH): RAM (LRU ~48 MB, kawałki
 * bieżącego rozdziału przypięte) + IndexedDB „eg-audio” (limit 300 MB, best effort — IndexedDB może nie istnieć albo rzucać). Kawałki czytanych części to LRU (najstarsze
 * wypadają po przekroczeniu limitu); kawałki książek pobranych przyciskiem „Pobierz całą książkę do trybu offline” mają znacznik keep
 * i NIGDY nie wypadają z LRU — znikają tylko po jawnym removeBook (EG.audio.removeBook).
 * Odtwarzanie: jeden współdzielony <audio> w dokumencie nadrzędnym, src = blob: URL. play() zawsze synchronicznie w handlerze
 * kliknięcia (iOS: WebKit 259925), więc dane muszą już być w RAM — inaczej stan „loading” i pobranie w tle (bez autostartu).
 * Zdanie = Blob z bajtów b0..b1; kwestia = jeden Blob z bajtów kolejnych zdań; wyraz = mały Blob z ramek MP3 pokrywających
 * słowo wg words (cutWord) — bez przewijania currentTime.
 * Pauza między zdaniami kwestii (04.12.2026): pipeline nie dokleja już 0,30 s ciszy po zdaniu, tylko podaje meta.gap_s;
 * aplikacja wstawia między zdania kwestii ramki ciszy MP3 (gapFrames) w TYM SAMYM Blobie — nadal jedno play() w geście
 * (bez kolejnych play() poza gestem i bez timerów). Meta bez gap_s (stare batche: cisza jest w pliku) = pauza 0.
 * Pierwszy dotyk w ramce odblokowuje element krótkim cichym MP3 (data: URL) w tym samym synchronicznym handlerze. */
var audio = (function(){
  var CH = 196608;                          // bajtów na wywołanie book_audio = kawałek pamięci
  var RAM_MAX = 48 * 1024 * 1024;
  var IDB_MAX = 300 * 1024 * 1024;          // limit pamięci offline (IndexedDB „eg-audio”): 300 MB (decyzja Marcina 06.12.2026, było 120 MB)
  var PAR = 2;                              // równoległe wywołania book_audio
  var META_TTL_MS = 10 * 60 * 1000;         // meta z sieci odświeżana najwyżej co 10 min (offline: z IndexedDB)
  var PENDING_RECHECK_MS = 60000;           // batch „w przygotowaniu”: ponowne sprawdzenie manifestu
  var QUICK_RECHECK_MS = 15000;             // batch processing (szybki start: meta partial kilku zdań) — częściej
  var PARTIAL_TTL_MS = 15000;               // meta partial:true (tymczasowa) — krótko, pełna podmienia ją po scaleniu
  var QUICK_MAX = 40;                       // najwyżej ~10 min szybkiego sprawdzania na rozdział, potem co PENDING_RECHECK_MS
  var SILENT = 'data:audio/mpeg;base64,//NExAAAAANIAAAAAExBTUUzLjEwMFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVTEFNRTMu//NExFMAAANIAAAAADEwMFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVTEFNRTMu//NExKYAAANIAAAAADEwMFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV//NExKwAAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV//NExKwAAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV';
  var MSG = {
    loading: 'Ładuję nagranie… Stuknij ponownie za chwilę.',
    pending: 'Audio w przygotowaniu — nagranie tego fragmentu będzie wkrótce.',
    missing: 'Brak nagrania dla tego zdania.',
    noword:  'Brak nagrania dla tego słowa.',
    off:     'Audio niedostępne — brak połączenia z serwerem nagrań.',
    error:   'Nie udało się odtworzyć — stuknij jeszcze raz.',
    failed:  'Nagranie tego fragmentu nie powiodło się — zlecono je ponownie, spróbuj za kilka minut.',
    nodl:    'Trzeba pobrać książkę, żeby jej słuchać — stuknij „Pobierz całą książkę do trybu offline” na karcie w Bibliotece.'
  };

  /* ---- stan ---- */
  var batchLists = Object.create(null);     // book -> {list:[{n, first, last, audio}], t, src}
  var metas = Object.create(null);          // 'book|n' -> {m, V, t, p}
  var sidLoc = Object.create(null);         // 'book|sid' -> {mk, e}
  var statusOf = Object.create(null);       // 'book|n' -> 'pending'|'failed' (z manifestu albo audio_not_ready)
  var ram = new Map();                      // 'V|k' -> Uint8Array (kolejność = LRU)
  var ramBytes = 0;
  var pinned = Object.create(null);         // 'V' -> 1 (batche bieżącego rozdziału)
  var inflight = Object.create(null);       // 'V|k' -> Promise
  var etags = Object.create(null);          // V -> etag
  var queue = [], running = 0, bgGen = 0;
  var audioOff = false;                     // (Play: nieużywane — transport to fetch /p/v1)
  var dlKnown = Object.create(null);        // Play: book -> rekord pobrania z IndexedDB (K|<book>); odsłuch tylko z pobranych książek
  var listeners = [];

  function bookOf(req){
    var b = req && req.book != null ? parseInt(req.book, 10) : NaN;
    if(b > 0) return b;
    var sid = req && (req.sid || (req.sids && req.sids[0]) || (req.word && req.word.sid));
    var m = /^g(\d+):/.exec(String(sid || ''));
    if(m) return +m[1];
    var d = dailySid(sid);
    return d ? d.book : 0;
  }
  function emit(ev){ listeners.slice().forEach(function(cb){ try{ cb(ev); }catch(e){} }); }
  function onState(cb){
    if(typeof cb !== 'function') return function(){};
    listeners.push(cb);
    return function(){ var i = listeners.indexOf(cb); if(i >= 0) listeners.splice(i, 1); };
  }

  /* ---- IndexedDB (best effort: każdy błąd = brak pamięci trwałej, działa sam RAM) ---- */
  var idbP = null, idbOk = false, lru = null, lruBytes = 0;
  function idb(){
    if(idbP) return idbP;
    idbP = new Promise(function(res){
      var done = false; function fin(v){ if(!done){ done = true; res(v); } }
      try{
        var r = window.indexedDB.open('eg-audio', 1);
        r.onupgradeneeded = function(){
          try{ var d = r.result;
            ['chunks', 'lru', 'meta'].forEach(function(s){ if(!d.objectStoreNames.contains(s)) d.createObjectStore(s); });
          }catch(e){}
        };
        r.onsuccess = function(){ var d = r.result; try{ d.onversionchange = function(){ try{ d.close(); }catch(e){} idbP = Promise.resolve(null); }; }catch(e){} fin(d); };
        r.onerror = function(){ fin(null); };
        r.onblocked = function(){ fin(null); };
      }catch(e){ fin(null); }
      setTimeout(function(){ fin(null); }, 3000);
    }).then(function(d){ idbOk = !!d; return d; }, function(){ return null; });
    return idbP;
  }
  function idbReq(store, mode, fn){
    return idb().then(function(d){
      if(!d) return null;
      return new Promise(function(res){
        try{
          var tx = d.transaction(store, mode), st = tx.objectStore(store), r = fn(st);
          tx.oncomplete = function(){ res(r && 'result' in r ? r.result : true); };
          tx.onerror = tx.onabort = function(){ res(null); };
        }catch(e){ res(null); }
      });
    }).catch(function(){ return null; });
  }
  function idbGet(store, key){ return idbReq(store, 'readonly', function(st){ return st.get(key); }).then(function(v){ return v == null ? null : v; }); }
  function idbPut(store, key, val){ return idbReq(store, 'readwrite', function(st){ st.put(val, key); return null; }); }
  function idbDel(store, key){ return idbReq(store, 'readwrite', function(st){ st.delete(key); return null; }); }
  function lruLoad(){
    if(lru) return Promise.resolve(lru);
    return idbReq('lru', 'readonly', function(st){
      var out = {}; var c = st.openCursor();
      c.onsuccess = function(){ var cur = c.result; if(cur){ out[cur.key] = cur.value; cur.continue(); } };
      return {get result(){ return out; }};
    }).then(function(o){
      lru = o || {}; lruBytes = 0; Object.keys(lru).forEach(function(k){ lruBytes += +(lru[k] && lru[k].size) || 0; });
      return lru;
    });
  }
  function lruTouch(key){
    if(!lru || !lru[key] || Date.now() - lru[key].at < 60000) return;
    lru[key].at = Date.now(); idbPut('lru', key, lru[key]);
  }
  /* keep = kawałek książki pobranej przyciskiem (nie podlega wypieraniu). Zwraca Promise<bool>: czy kawałek jest w IndexedDB. */
  function idbSaveChunk(key, u8, keep){
    return lruLoad().then(function(){
      var ab = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);   // ArrayBuffer (starsze iOS źle trzymają Bloby w IDB)
      return idbPut('chunks', key, ab).then(function(ok){
        if(!ok) return false;
        if(lru[key]) lruBytes -= lru[key].size;
        lru[key] = {size: u8.byteLength, at: Date.now()}; if(keep) lru[key].keep = 1; lruBytes += u8.byteLength;
        idbPut('lru', key, lru[key]);
        if(lruBytes > IDB_MAX) evictIdb();
        return true;
      });
    });
  }
  /* kawałek już jest w IndexedDB (czytany wcześniej) — dopisanie znacznika keep */
  function idbMarkKeep(key){
    return lruLoad().then(function(){
      if(!lru[key] || lru[key].keep) return !!lru[key];
      lru[key].keep = 1; return idbPut('lru', key, lru[key]).then(function(){ return true; });
    });
  }
  function evictIdb(){
    var keys = Object.keys(lru).sort(function(a, b){ return lru[a].at - lru[b].at; });
    for(var i = 0; i < keys.length && lruBytes > IDB_MAX * 0.9; i++){
      var k = keys[i]; if(lru[k].keep || pinned[k.slice(0, k.lastIndexOf('|'))]) continue;   // keep = pobrana książka, nie wypieramy
      lruBytes -= lru[k].size; delete lru[k]; idbDel('chunks', k); idbDel('lru', k);
    }
  }
  function keepBytes(exceptBook){
    var s = 0, pre = exceptBook ? String(exceptBook) + '|' : null;
    Object.keys(lru || {}).forEach(function(k){ if(lru[k].keep && !(pre && k.indexOf(pre) === 0)) s += +lru[k].size || 0; });
    return s;
  }

  /* ---- RAM ---- */
  function ramGet(key){ var u = ram.get(key); if(u){ ram.delete(key); ram.set(key, u); } return u || null; }
  function ramPut(key, u8){
    if(ram.has(key)) ramBytes -= ram.get(key).byteLength;
    ram.delete(key); ram.set(key, u8); ramBytes += u8.byteLength;
    if(ramBytes <= RAM_MAX) return;
    var it = ram.keys(), k;
    while(ramBytes > RAM_MAX * 0.85 && !(k = it.next()).done){
      if(pinned[k.value.slice(0, k.value.lastIndexOf('|'))]) continue;
      ramBytes -= ram.get(k.value).byteLength; ram.delete(k.value);
    }
  }

  /* ---- transport (Play): publiczne API /p/v1, bez tokenu (kontrakt: docs/PLAY.md, „Audio”) ----
     GET /p/v1/books/{num}/audio/{n}/meta -> JSON jak book_audio_meta (albo błąd audio_not_ready)
     GET /p/v1/books/{num}/audio/{n}?from=&to= -> bajty MP3 (zakres bajtów, Content-Range), bez base64 */
  function notReady(e){
    return /audio_not_ready|not_ready/.test(errCode(e)) || /audio_not_ready/.test(String(e && e.message || ''));
  }
  function audioMetaNet(book, n){ return api('/books/' + book + '/audio/' + n + '/meta', {cache: 'no-cache'}); }
  /* 06.12.2026: diagnoza — błąd kawałka idzie na serwer (POST /p/v1/diag, wpis w logach Workera; bez treści lektury) */
  function reportErr(code, status, route, book, n){
    try{
      fetch(API + '/diag', {method: 'POST', keepalive: true,
        headers: {'content-type': 'application/json', 'X-EG-Device': deviceId},
        body: JSON.stringify({code: String(code || '').slice(0, 64), status: status || 0, route: route,
          book: String(book || '').slice(0, 8), n: n || 0, online: navigator.onLine !== false, at: Date.now()})
      }).catch(function(){});
    }catch(e){}
  }
  /* kawałek audio: po 429 (rate_limited) pauza wg retry_after (1–5 s), najwyżej 3 ponowienia; każdy błąd raportowany */
  function audioChunkNet(book, n, from, to, tries){
    tries = tries || 0;
    return audioChunkOnce(book, n, from, to).catch(function(e){
      var code = errCode(e);
      reportErr(code, e && e.status, 'chunk', book, n);
      if(code === 'rate_limited' && tries < 3){
        var ra = e && e.details && +e.details.retry_after;
        var ms = Math.min(5000, Math.max(1000, (ra || 1) * 1000));
        return new Promise(function(res){ setTimeout(res, ms); }).then(function(){ return audioChunkNet(book, n, from, to, tries + 1); });
      }
      throw e;
    });
  }
  function audioChunkOnce(book, n, from, to){
    if(isOffline()) return Promise.reject(apiErr('offline', 'Brak połączenia z internetem.'));
    return fetch(API + '/books/' + book + '/audio/' + n + '?from=' + from + '&to=' + to,
                 {headers: {'X-EG-Device': deviceId}, cache: 'no-store', credentials: 'same-origin'}).then(function(r){
      if(!r.ok) return r.text().then(function(t){
        var j = null; try{ j = t ? JSON.parse(t) : null; }catch(e){}
        var code = j && j.error; if(code && typeof code === 'object') code = code.code;
        throw apiErr(code || ('http_' + r.status), (j && j.message) || ('HTTP ' + r.status), j && j.details, r.status);
      });
      return r.arrayBuffer().then(function(ab){
        var u = new Uint8Array(ab), cr = /\/(\d+)\s*$/.exec(r.headers.get('Content-Range') || ''), total = cr ? +cr[1] : null;
        if(r.status === 200 && !cr && u.length > to - from && u.length >= to){ total = u.length; u = u.subarray(from, to); }   // serwer zignorował zakres
        return {from: from, total: total, etag: r.headers.get('ETag') || '', u: u};
      });
    }, function(){ throw apiErr('network', 'Brak połączenia z serwerem nagrań.'); });
  }
  /* stan pobrania książki z IndexedDB (K|<book>) — potrzebny synchronicznie w resolve() */
  function dlEnsure(book){
    if(dlKnown[book]) return Promise.resolve(dlKnown[book]);
    return idbGet('meta', 'K|' + book).then(function(r){ return dlKnown[book] || (dlKnown[book] = r && r.batches ? r : {book: book, batches: {}, at: 0}); });
  }
  function dlHas(book, n){ var r = dlKnown[book]; return !!(r && r.batches[n] && r.batches[n].done); }

  /* ---- batche książki (z manifestu; offline — ostatnia znana lista z IndexedDB) ---- */
  function batchList(book){
    return manifest(book).then(function(m){
      if(!m || m.__src !== 'worker' || !Array.isArray(m.batches)) throw mcpErr('no_mcp', 'manifest lokalny');
      var list = m.batches.filter(function(b){ return b && +b.n > 0; }).map(function(b){
        return {n: +b.n, first: b.first_sid || '', last: b.last_sid || '', audio: b.audio || '', text: b.status || ''};
      }).sort(function(a, b){ return a.n - b.n; });
      list.forEach(function(b){
        var k = book + '|' + b.n;
        if(b.audio === 'ready'){ if(statusOf[k] && statusOf[k] !== 'notready') delete statusOf[k]; }
        else if(b.audio) statusOf[k] = b.audio === 'failed' ? 'failed' : 'pending';
      });
      batchLists[book] = {list: list, t: Date.now(), src: 'worker'};
      idbPut('meta', 'B|' + book, {list: list, at: Date.now()});
      return list;
    }).catch(function(e){
      if(batchLists[book]) return batchLists[book].list;
      return idbGet('meta', 'B|' + book).then(function(r){
        if(r && Array.isArray(r.list)){ batchLists[book] = {list: r.list, t: 0, src: 'idb'}; return r.list; }
        throw e;
      });
    });
  }
  function batchOf(list, sid){
    var d = dailySid(sid); if(d) return list.some(function(b){ return +b.n === d.n; }) ? d.n : 0;
    var o = sidOrd(sid); if(o < 0) return 0;
    var k = 0;
    list.forEach(function(b){ if(sidOrd(b.first) >= 0 && sidOrd(b.first) <= o) k = b.n; });
    return k;
  }

  /* ---- meta batcha ---- */
  function indexMeta(book, n, m){
    var mk = book + '|' + n;
    // partial: ta sama nazwa assetu co plik pełny (podmieniany --clobber) — created odróżnia każdą wersję tymczasową
    var V = book + '|' + n + '|' + String(m.release || '') + '|' + String(m.asset || '') + '|' + (+m.bytes || 0) +
            (m.partial ? '|p' + String(m.created || '') : '');
    var old = metas[mk], alt = null;
    if(old && old.V && old.V !== V){
      if(old.m && old.m.partial){                                   // partial -> nowa wersja: stare kawałki tylko jako zapas
        alt = Object.create(null); delete pinned[old.V]; delete etags[old.V];
      }
      Object.keys(sidLoc).forEach(function(k){
        if(sidLoc[k].mk !== mk) return;
        if(alt) alt[k] = {V: old.V, e: sidLoc[k].e};
        delete sidLoc[k];
      });
    }
    (m.sentences || []).forEach(function(e){
      if(!(e && e.sid != null && +e.b1 > +e.b0)) return;
      var k = book + '|' + e.sid;
      sidLoc[k] = alt && alt[k] ? {mk: mk, e: e, alt: alt[k]} : {mk: mk, e: e};
    });
    metas[mk] = {m: m, V: V, t: Date.now(), p: null};
    if(m.partial) statusOf[mk] = 'pending'; else delete statusOf[mk];
    return metas[mk];
  }
  function validMeta(m){ return m && typeof m === 'object' && Array.isArray(m.sentences) && +m.bytes > 0; }
  /* force: pomiń pamięć (manifest mówi „ready”, a w pamięci jest jeszcze meta partial) */
  function getMeta(book, n, force, net){        // Play: sieć tylko z net=true (pobieranie książki); odsłuch czyta meta z IndexedDB
    var mk = book + '|' + n, c = metas[mk];
    if(!force && c && c.m && Date.now() - c.t < (c.m.partial ? PARTIAL_TTL_MS : META_TTL_MS)) return Promise.resolve(c);
    if(c && c.p) return c.p;
    var p = (net ? audioMetaNet(book, n) : Promise.reject(mcpErr('not_downloaded', 'Nagranie nie jest pobrane'))).then(function(r){
      var m = r && r.meta && !r.sentences ? r.meta : r;
      if(!validMeta(m)) throw mcpErr('bad_meta', 'book_audio_meta: zły format');
      if(!m.partial) idbPut('meta', 'M|' + mk, {m: m, at: Date.now()});   // tymczasowej meta nie utrwalamy
      return indexMeta(book, n, m);
    }).catch(function(e){
      if(notReady(e)){ statusOf[mk] = statusOf[mk] === 'failed' ? 'failed' : 'notready'; if(metas[mk]) metas[mk].p = null; throw mcpErr('pending', 'audio_not_ready'); }
      if(c && c.m){ c.p = null; return c; }                       // sieć padła — zostaje poprzednia meta
      return idbGet('meta', 'M|' + mk).then(function(r){
        if(r && validMeta(r.m)){ var x = indexMeta(book, n, r.m); x.t = 0; return x; }
        if(metas[mk]) metas[mk].p = null;
        throw e;
      });
    });
    if(!c) metas[mk] = c = {m: null, V: null, t: 0, p: null};
    c.p = p;
    return p;
  }

  /* ---- kawałki bajtów ---- */
  function fetchChunk(book, n, k, M){
    var total = +M.m.bytes, from = k * CH, to = Math.min(from + CH, total), parts = [], got = 0;
    function step(off){
      return audioChunkNet(book, n, off, to).then(function(r){
        if(r.from != null && +r.from !== off) throw mcpErr('bad_chunk', 'book_audio: from ' + r.from + ' != ' + off);
        if(r.total != null && +r.total !== total) throw mcpErr('audio_changed', 'book_audio: total ' + r.total + ' != ' + total);
        var et = r.etag == null ? '' : String(r.etag);
        if(etags[M.V] == null) etags[M.V] = et;
        else if(etags[M.V] !== et){ var cm = metas[book + '|' + n]; if(cm && cm.V === M.V) delete metas[book + '|' + n]; delete etags[M.V]; throw mcpErr('audio_changed', 'book_audio: plik zmienił się'); }
        var u = r.u;
        if(!u || !u.length) throw mcpErr('bad_chunk', 'audio: pusty kawałek');
        if(off + u.length > to) u = u.subarray(0, to - off);          // `to` włącznie po stronie serwera — nadmiar odcięty
        parts.push(u); got += u.length;
        if(off + u.length < to) return step(off + u.length);            // serwer oddał mniej — dobieramy resztę
        if(parts.length === 1) return parts[0];
        var out = new Uint8Array(got), p = 0; parts.forEach(function(x){ out.set(x, p); p += x.length; });
        return out;
      });
    }
    return step(from);
  }
  function ensureChunk(book, n, k, M, prio, gen, keep, auto){
    var key = M.V + '|' + k;
    var u = ramGet(key);
    if(u && !keep) return Promise.resolve(u);
    if(inflight[key] && !keep){ bump(key, prio); return inflight[key]; }
    var tmp = !!M.m.partial;                                       // plik tymczasowy (szybki start): tylko RAM, nigdy IndexedDB
    var p = (tmp ? Promise.resolve(null) : idbGet('chunks', key)).then(function(ab){
      if(ab && ab.byteLength){
        var x = new Uint8Array(ab); ramPut(key, x); lruTouch(key);
        return keep ? idbMarkKeep(key).then(function(){ return x; }) : x;
      }
      if(!keep && !u && !auto) throw mcpErr('not_downloaded', 'Nagranie nie jest pobrane');   // Play: sieć tylko przy pobieraniu książki (albo buforze Czytania: auto)
      if(u && keep) return idbSaveChunk(key, u, true).then(function(ok){ if(!ok) throw mcpErr('idb_failed', 'IndexedDB: zapis nieudany'); return u; });
      return new Promise(function(res, rej){
        queue.push({key: key, prio: prio, gen: gen, run: function(){ return auto ? autoPaced(function(){ return fetchChunk(book, n, k, M); }) : fetchChunk(book, n, k, M); }, res: res, rej: rej});
        pump();
      }).then(function(x){
        ramPut(key, x);
        if(tmp) return x;
        if(!keep){ idbSaveChunk(key, x); return x; }
        return idbSaveChunk(key, x, true).then(function(ok){ if(!ok) throw mcpErr('idb_failed', 'IndexedDB: zapis nieudany'); return x; });
      });
    });
    if(!keep){
      inflight[key] = p;
      p.then(function(){ delete inflight[key]; }, function(){ delete inflight[key]; });
    }
    return p;
  }
  function bump(key, prio){ queue.forEach(function(q){ if(q.key === key && prio < q.prio){ q.prio = prio; q.gen = bgGen; } }); }
  function pump(){
    while(running < PAR && queue.length){
      queue.sort(function(a, b){ return a.prio - b.prio; });
      var q = queue.shift();
      if(q.prio > 0 && q.gen !== bgGen && q.gen !== -1){ q.rej(mcpErr('cancelled', 'cancelled')); continue; }   // tło poprzedniego rozdziału (gen -1 = „Czytaj dalej”, bez anulowania)
      running++;
      (function(q){
        Promise.resolve().then(q.run).then(function(x){ running--; q.res(x); pump(); }, function(e){ running--; q.rej(e); pump(); });
      })(q);
    }
  }
  function chunksOf(e){ var a = Math.floor(+e.b0 / CH), z = Math.floor((+e.b1 - 1) / CH), out = []; for(var k = a; k <= z; k++) out.push(k); return out; }

  /* ---- pobieranie ---- */
  /* sids: zdania potrzebne od razu (priorytet 0); opts.whole: całe batche tych zdań w tle (priorytet 2) */
  function fetchSids(book, sids, opts){
    opts = opts || {};
    var gen = bgGen;
    return dlEnsure(book).then(function(){ return batchList(book); }).then(function(list){
      var byN = {};
      sids.forEach(function(sid){ var n = batchOf(list, sid); if(n) (byN[n] = byN[n] || []).push(sid); });
      (opts.wholeNs || []).forEach(function(n){ byN[n] = byN[n] || []; });
      var ns = Object.keys(byN).map(Number);
      return Promise.all(ns.map(function(n){
        var mk = book + '|' + n;
        var B = list.filter(function(b){ return b.n === n; })[0] || {}, st = B.audio;
        // tekst batcha jeszcze w drodze (przeskok, audio-from-en): szybki start audio z samego angielskiego może już być
        var early = !!B.text && B.text !== 'ready';
        if(early && st !== 'ready' && st !== 'failed') st = 'processing';
        // processing: może już być szybki start (meta partial z kilkoma zdaniami od miejsca czytelnika)
        // failed: meta mimo to (poprzednie pełne nagranie mogło zostać); brak meta = stan „failed” + ponowne zlecenie
        if(st && st !== 'ready' && st !== 'processing' && st !== 'failed'){ statusOf[mk] = 'pending'; return {n: n, pending: true}; }
        var cm = metas[mk];
        return getMeta(book, n, st === 'ready' && !!(cm && cm.m && cm.m.partial)).then(function(M){
          if(opts.pin) pinned[M.V] = 1;
          var ks = {};
          byN[n].forEach(function(sid){ var L = sidLoc[book + '|' + sid]; if(L) chunksOf(L.e).forEach(function(k){ ks[k] = 1; }); });
          var first = Promise.all(Object.keys(ks).map(function(k){ return ensureChunk(book, n, +k, M, 0, gen); }));
          if(opts.whole && (opts.wholeNs || ns).indexOf(n) >= 0){
            var nk = Math.ceil(+M.m.bytes / CH);
            for(var k = 0; k < nk; k++) if(!ks[k]) ensureChunk(book, n, k, M, 2, gen).catch(function(){});
          }
          var part = !!M.m.partial;
          if(part) statusOf[mk] = 'pending';                       // reszta batcha jeszcze w przygotowaniu
          return first.then(function(){ return part ? {n: n, pending: true, processing: true} : {n: n}; });
        }, function(e){
          if(errCode(e) !== 'pending') throw e;
          if(st === 'failed'){ statusOf[mk] = 'failed'; requestResume(book, byN[n][0] || B.first); }
          return {n: n, pending: true, processing: st === 'processing'};
        });
      }));
    });
  }
  var chapterKey = '', recheck = null, quickN = 0, onVisible = null;
  /* karta ukryta: ponowne sprawdzenie dopiero po powrocie (bez wywołań MCP w tle) */
  document.addEventListener('visibilitychange', function(){
    if(document.hidden || !onVisible) return;
    var f = onVisible; onVisible = null; f();
  });
  /* Czytanie: wejście w rozdział / zmiana strony. Najpierw zdania bieżącej strony, potem całe batche rozdziału w tle. */
  function prepare(book, chapterSids, pageSids){
    book = parseInt(book, 10); if(!(book > 0)) return Promise.resolve(null);
    chapterSids = (chapterSids || []).filter(Boolean);
    var ck = book + '|' + (chapterSids[0] || '') + '|' + chapterSids.length;
    var fresh = ck !== chapterKey;
    if(fresh){ chapterKey = ck; bgGen++; pinned = Object.create(null); quickN = 0; }
    clearTimeout(recheck); onVisible = null;
    var g = bgGen;
    return dlEnsure(book).then(function(){ return batchList(book); }).then(function(list){
      var ns = {}; chapterSids.forEach(function(sid){ var n = batchOf(list, sid); if(n) ns[n] = 1; });
      return fetchSids(book, (pageSids || []).filter(Boolean), {whole: true, pin: true, wholeNs: Object.keys(ns).map(Number)});
    }).then(function(r){
      if((r || []).some(function(x){ return x.pending; }) && g === bgGen){
        // processing: co 15 s (manifest z pamięci 15 s + book_audio_meta na batch), najwyżej QUICK_MAX razy na rozdział
        var quick = (r || []).some(function(x){ return x.processing; }) && quickN < QUICK_MAX;
        if(quick) quickN++;
        var tick = function(){
          if(g !== bgGen) return;
          if(document.hidden){ onVisible = tick; return; }
          manifest(book, !quick).catch(function(){}).then(function(){ if(g === bgGen) prepare(book, chapterSids, pageSids); });
        };
        recheck = setTimeout(tick, quick ? QUICK_RECHECK_MS : PENDING_RECHECK_MS);
      }
      return r;
    }).catch(function(e){ return null; });
  }
  /* Utrwalanie / Kolekcja: tylko podane zdania (bez całych batchy) */
  function prefetch(sids, book){
    var by = {};
    (sids || []).filter(Boolean).forEach(function(sid){ var b = bookOf({book: book, sid: sid}); if(b) (by[b] = by[b] || []).push(sid); });
    return Promise.all(Object.keys(by).map(function(b){
      return fetchSids(+b, by[b], {}).catch(function(){ return null; });
    }));
  }

  /* ---- punkt 5 (Czytanie): bufor audio bieżącego batcha i kolejnych BUF_AHEAD ----
     Batch z pozycją czytelnika (k) i k+1…k+5 dogrywa się w tle do RAM + IndexedDB (LRU, nie keep: to nie „pobrana książka”).
     Generowanie audio robi serwer sam: cron „Czytaj dalej” (resumeTick: batch z pozycją i następny) i „cała książka”
     (audioTick). Tu tylko kawałki MP3: PAR z kolejki, start co AUTO_GAP_MS (≤100 wywołań/min; limit /p/v1: 120/min).
     Batch bez audio na serwerze = „w przygotowaniu”: ponowne sprawdzenie z rosnącą przerwą (BUF_WAIT_MS), najwyżej BUF_MAX
     razy; karta ukryta = czekanie na powrót. Każde wywołanie (zmiana strony) unieważnia poprzednie przerwy (buf.gen). */
  var BUF_AHEAD = 5, BUF_WAIT_MS = [30000, 60000, 120000, 300000], BUF_MAX = 20;
  var AUTO_GAP_MS = 600, autoNext = 0;
  var buf = {book: 0, k: 0, gen: 0, tries: 0, timer: null, busy: false, pending: 0, have: 0, total: 0};
  var autoWant = Object.create(null);       // 'book|n' -> 1: batch objęty buforem Czytania
  var bufCbs = [];
  function autoPaced(fn){
    var now = Date.now(), at = Math.max(now, autoNext);
    autoNext = at + AUTO_GAP_MS;
    return at > now ? new Promise(function(r){ setTimeout(r, at - now); }).then(fn) : Promise.resolve().then(fn);
  }
  function bufStatus(){ return {book: buf.book, k: buf.k, busy: buf.busy, pending: buf.pending, have: buf.have, total: buf.total}; }
  function bufNotify(){ var st = bufStatus(); bufCbs.slice().forEach(function(cb){ try{ cb(st); }catch(e){} }); }
  function onBuffer(cb){
    if(typeof cb !== 'function') return function(){};
    bufCbs.push(cb);
    return function(){ bufCbs = bufCbs.filter(function(x){ return x !== cb; }); };
  }
  /* jeden batch: 'have' (kawałki w RAM/IDB), 'pending' (w przygotowaniu albo szybki start), 'notext' (tekst w drodze), 'error' */
  function bufOne(book, B){
    var n = B.n, mk = book + '|' + n;
    if(B.text && B.text !== 'ready') return Promise.resolve('notext');
    autoWant[mk] = 1;
    if(B.audio !== 'ready') return Promise.resolve('pending');
    var cm = metas[mk];
    return getMeta(book, n, !!(cm && cm.m && cm.m.partial), true).then(function(M){
      if(M.m.partial) return 'pending';                          // szybki start: pełny plik jeszcze w drodze
      pinned[M.V] = 1;
      var nk = Math.ceil(+M.m.bytes / CH), ps = [];
      for(var j = 0; j < nk; j++) ps.push(ensureChunk(book, n, j, M, 2, -1, false, true));
      return Promise.all(ps).then(function(){ return 'have'; }, function(){ return 'error'; });
    }, function(e){ return errCode(e) === 'pending' ? 'pending' : 'error'; });
  }
  function bufRun(list, book, k, g){
    var ns = list.filter(function(b){ return b && b.n >= k && b.n <= k + BUF_AHEAD; });
    buf.busy = true; bufNotify();
    return Promise.all(ns.map(function(B){ return bufOne(book, B); })).then(function(res){
      if(g !== buf.gen) return null;                              // zmiana strony w międzyczasie — nowy przebieg
      buf.busy = false;
      buf.pending = res.filter(function(x){ return x === 'pending' || x === 'error'; }).length;
      buf.have = res.filter(function(x){ return x === 'have'; }).length;
      buf.total = res.filter(function(x){ return x !== 'notext'; }).length;
      bufNotify();
      if(buf.pending && buf.tries < BUF_MAX){
        var wait = BUF_WAIT_MS[Math.min(buf.tries, BUF_WAIT_MS.length - 1)];
        buf.tries++;
        buf.timer = setTimeout(function(){ buf.timer = null; bufWake(book, k, g); }, wait);
      }
      return res;
    });
  }
  function bufWake(book, k, g){
    if(g !== buf.gen) return;
    if(document.hidden){
      var f = function(){ document.removeEventListener('visibilitychange', f); bufWake(book, k, g); };
      document.addEventListener('visibilitychange', f);
      return;
    }
    manifest(book, true).catch(function(){}).then(function(){
      if(g !== buf.gen) return null;
      return batchList(book).then(function(list){ return bufRun(list, book, k, g); }, function(){ return null; });
    });
  }
  /* wejście w Czytanie / zmiana strony: bufor dla batcha z pozycją czytelnika (sid) i kolejnych BUF_AHEAD */
  function bufferAhead(book, sid){
    book = parseInt(book, 10);
    var g = ++buf.gen;
    clearTimeout(buf.timer); buf.timer = null;
    if(!(book > 0) || !sid) return Promise.resolve(null);
    return batchList(book).then(function(list){
      var k = batchOf(list, sid);
      if(!k) return null;
      if(buf.book !== book || buf.k !== k){ buf.book = book; buf.k = k; buf.tries = 0; }
      list.forEach(function(b){ if(b && b.n >= k && b.n <= k + BUF_AHEAD){ var c = metas[book + '|' + b.n]; if(c && c.V) pinned[c.V] = 1; } });
      return bufRun(list, book, k, g);
    }).catch(function(){ return null; });
  }

  /* ---- „Czytaj dalej” (wymóg Marcina 04.12.2026 15:12) ----
     Przy otwarciu Biblioteki (index.html -> warmResume) dla KAŻDEJ książki z zapisaną pozycją (eg_read_pos_<num> — to
     zdanie, od którego „Czytaj dalej” otwiera stronę):
      1) gdy audio batcha z pozycją albo następnego nie jest „ready” w manifeście — book_progress {audio_only:true}: Worker
         zapamiętuje pozycję i dogrywa audio tych batchy (batch czytelnika z szybkim startem od pozycji); tekstu NIE zleca.
         Gdy konektor odrzuci audio_only (stara lista narzędzi w claude.ai), zwykły book_progress z pozycją — tylko jeśli
         nie zleci płatnego tekstu (żaden batch okna 1…k+LOOKAHEAD nie jest „pending”);
      2) pobiera do pamięci (RAM + IndexedDB) nagrania WARM_SENTENCES zdań od pozycji (batch k, w razie potrzeby k+1) —
         „Czytaj dalej” gra od razu, także offline (meta i kawałki z IndexedDB);
      3) audio jeszcze w przygotowaniu — ponowne sprawdzenie co WARM_RECHECK_MS (najwyżej WARM_MAX razy, karta ukryta =
         czekanie na powrót); szybki start (meta partial, kilka zdań) trafia tylko do RAM, pełny plik do IndexedDB. */
  var WARM_SENTENCES = 40, WARM_RECHECK_MS = 20000, WARM_MAX = 30, RESUME_REQ_MS = 10 * 60 * 1000;
  var warm = Object.create(null);           // book -> {sid, tries, timer}
  var resumeReq = Object.create(null);      // book -> {sid, t}
  /* zgłoszenie pozycji tylko dla audio (throttling per książka; nowa pozycja = od razu) */
  function requestResume(){ return Promise.resolve(null); }     // Play: publiczne API nie zleca audio z aplikacji; nagrania są gotowe na serwerze
  /* pobranie nagrań n zdań od pozycji: sentences z meta batcha k (i k+1) -> kawałki (priorytet 1, bez anulowania) */
  function warmFetch(book, sid, k, list){
    var o = sidOrd(sid), left = WARM_SENTENCES, state = 'ready', ns = [k];
    if(list.some(function(b){ return b.n === k + 1 && b.text === 'ready'; })) ns.push(k + 1);
    var step = function(i){
      if(i >= ns.length || left <= 0) return Promise.resolve(state);
      var n = ns[i];
      return getMeta(book, n).then(function(M){
        var es = (M.m.sentences || []).filter(function(e){ return e && e.sid != null && +e.b1 > +e.b0 && sidOrd(e.sid) >= o; }).slice(0, left);
        left -= es.length;
        if(M.m.partial) state = 'partial';
        var ks = {}; es.forEach(function(e){ chunksOf(e).forEach(function(c){ ks[c] = 1; }); });
        return Promise.all(Object.keys(ks).map(function(c){ return ensureChunk(book, n, +c, M, 1, -1).catch(function(){ state = 'error'; }); }))
          .then(function(){ return M.m.partial ? state : step(i + 1); });   // partial: dalsze zdania tego batcha jeszcze w drodze
      }, function(e){
        if(i === 0) state = errCode(e) === 'pending' ? 'pending' : 'error';
        return state;
      });
    };
    return step(0);
  }
  function warmBook(book, sid){
    var W = warm[book] || (warm[book] = {sid: sid, tries: 0, timer: null});
    if(W.sid !== sid){ W.sid = sid; W.tries = 0; }
    clearTimeout(W.timer); W.timer = null;
    return batchList(book).then(function(list){
      var k = batchOf(list, sid), B = list.filter(function(b){ return b.n === k; })[0];
      if(!k || !B) return {book: book, state: 'nopos'};
      if(B.text && B.text !== 'ready') return {book: book, k: k, state: 'notext'};
      var want = list.filter(function(b){ return (b.n === k || b.n === k + 1) && b.text === 'ready'; });
      var req = want.some(function(b){ return b.audio !== 'ready'; }) ? requestResume(book, sid, list) : Promise.resolve(null);
      return req.then(function(){ return warmFetch(book, sid, k, list); }).then(function(st){ return {book: book, k: k, state: st}; });
    }).catch(function(){ return {book: book, state: 'error'}; }).then(function(r){
      // dalsze sprawdzanie: w przygotowaniu albo szybki start; Czytanie tej książki samo odpytuje (prepare)
      if((r.state === 'pending' || r.state === 'partial' || r.state === 'error') && ++W.tries < WARM_MAX && W.sid === sid){
        var tick = function(){
          W.timer = null;
          if(chapterKey.indexOf(book + '|') === 0 || W.sid !== sid) return;
          if(document.hidden){ var f = function(){ document.removeEventListener('visibilitychange', f); if(!document.hidden) tick(); }; document.addEventListener('visibilitychange', f); return; }
          manifest(book, true).catch(function(){}).then(function(){ warmBook(book, sid); });
        };
        W.timer = setTimeout(tick, WARM_RECHECK_MS);
      }
      return r;
    });
  }
  /* Biblioteka: wszystkie książki z pozycją, po kolei (bieżąca najpierw), żeby nie zalać konektora */
  function warmResume(){ return Promise.resolve([]); }          // Play: bez pobierania w tle — nagrania tylko z książek pobranych przyciskiem

  /* ---- pobieranie całej książki do trybu offline (06.12.2026) ----
     downloadBook(book, onProgress) pobiera nagrania WSZYSTKICH gotowych batchów książki, batch po batchu (rozdziałami), do IndexedDB
     ze znacznikiem keep (nie wypierane przez LRU). Wznawianie: stan w IndexedDB meta „K|<book>” (batche ukończone) + kawałki już
     zapisane są pomijane — ponowne wywołanie po przerwaniu (sieć, zamknięcie karty) kontynuuje od miejsca przerwania.
     Limit: kawałki keep razem nie mogą przekroczyć IDB_MAX (300 MB) — wtedy {ok:false, code:'limit'} (nic nie wypieramy).
     onProgress({done, total, pct, batch, batchesDone, batchesTotal}) w bajtach nagrań. */
  var dlRuns = Object.create(null);         // book -> {p, cancel}
  function fmtMB(b){ return (b / 1048576).toFixed(b < 10485760 ? 1 : 0).replace('.', ','); }
  function dlSave(book, rec){ rec.at = Date.now(); return idbPut('meta', 'K|' + book, rec); }
  function readyNs(list){ return list.filter(function(b){ return b.audio === 'ready' && (!b.text || b.text === 'ready'); }); }
  function dropChunks(V, nk){
    for(var k = 0; k < nk; k++){
      var key = V + '|' + k;
      if(lru && lru[key]){ lruBytes -= lru[key].size; delete lru[key]; }
      idbDel('chunks', key); idbDel('lru', key);
      if(ram.has(key)){ ramBytes -= ram.get(key).byteLength; ram.delete(key); }
    }
  }
  function bookStatus(book){
    book = parseInt(book, 10);
    return lruLoad().then(function(){
      return Promise.all([batchList(book).catch(function(){ return null; }), dlEnsure(book)]);
    }).then(function(x){
      var ns = x[0] ? readyNs(x[0]).map(function(b){ return b.n; }) : [], rec = x[1], have = 0, bytes = 0;
      Object.keys(rec.batches).forEach(function(n){ var b = rec.batches[n]; if(b && b.done){ bytes += +b.bytes || 0; if(ns.indexOf(+n) >= 0) have++; } });
      var total = x[0] ? ns.length : Object.keys(rec.batches).length;
      return {book: book, total: total, have: have, bytes: bytes, complete: total > 0 && have >= total,
              partial: have > 0 && have < total, downloading: !!dlRuns[book], known: !!x[0], max: IDB_MAX, usedKeep: keepBytes()};
    });
  }
  function cancelDownload(book){ var r = dlRuns[parseInt(book, 10)]; if(r) r.cancel = true; return !!r; }
  function downloadBook(book, onProgress){
    book = parseInt(book, 10);
    if(!(book > 0)) return Promise.resolve({ok: false, code: 'bad_book', message: 'Zły numer książki.'});
    if(dlRuns[book]) return dlRuns[book].p;
    var run = {cancel: false, p: null};
    var cb = typeof onProgress === 'function' ? onProgress : function(){};
    function fail(code, message, extra){ var o = {ok: false, code: code, message: message}; if(extra) Object.keys(extra).forEach(function(k){ o[k] = extra[k]; }); return o; }
    var doneBytes = 0, totalBytes = 0, bDone = 0, bTotal = 0;
    function prog(n){ try{ cb({done: doneBytes, total: totalBytes, pct: totalBytes ? Math.min(100, Math.round(100 * doneBytes / totalBytes)) : 0, batch: n || null, batchesDone: bDone, batchesTotal: bTotal}); }catch(e){} }
    run.p = idb().then(function(d){
      if(!d) return fail('no_idb', 'Ta przeglądarka nie pozwala zapisać nagrań na stałe (brak IndexedDB) — nie da się pobrać książki do trybu offline.');
      try{ if(navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function(){}); }catch(e){}
      return lruLoad().then(function(){ return manifest(book, true).catch(function(){ return null; }); })
        .then(function(){ return batchList(book); }).then(function(list){
          var ready = readyNs(list);
          if(!ready.length) return fail('nothing', 'Nagrania tej książki nie są jeszcze gotowe — spróbuj za jakiś czas.');
          return dlEnsure(book).then(function(rec){
            var metaP = ready.reduce(function(acc, b){
              return acc.then(function(arr){ return getMeta(book, b.n, true, true).then(function(M){ arr.push({n: b.n, M: M}); return arr; }); });
            }, Promise.resolve([]));
            return metaP.then(function(items){
              items = items.filter(function(it){ return !it.M.m.partial; });          // tymczasowy szybki start nie jest „gotowym nagraniem”
              if(!items.length) return fail('nothing', 'Nagrania tej książki nie są jeszcze gotowe — spróbuj za jakiś czas.');
              items.forEach(function(it){ totalBytes += +it.M.m.bytes || 0; });
              bTotal = items.length;
              var free = IDB_MAX - keepBytes(book);
              if(totalBytes > free) return fail('limit', 'Limit pamięci offline (' + fmtMB(IDB_MAX) + ' MB) — ta książka zajmuje ' + fmtMB(totalBytes) + ' MB, wolne jest ' + fmtMB(Math.max(0, free)) + ' MB. Usuń inną pobraną książkę i spróbuj ponownie.', {need: totalBytes, free: Math.max(0, free)});
              prog(null);
              function chunkTry(it, k){
                var tries = 0;
                function go(){
                  if(run.cancel) return Promise.reject(mcpErr('cancelled', 'cancelled'));
                  return ensureChunk(book, it.n, k, it.M, 1, -1, true).catch(function(e){
                    var c = errCode(e);
                    if(c === 'cancelled' || c === 'idb_failed' || c === 'audio_changed' || ++tries >= 3) throw e;
                    return new Promise(function(r){ setTimeout(r, 1200 * tries); }).then(go);
                  });
                }
                return go();
              }
              function batchStep(i){
                if(i >= items.length) return Promise.resolve();
                var it = items[i], M = it.M, nk = Math.ceil(+M.m.bytes / CH), old = rec.batches[it.n];
                if(old && old.done && old.V === M.V){ doneBytes += +M.m.bytes || 0; bDone++; prog(it.n); return batchStep(i + 1); }
                if(old && old.V && old.V !== M.V) dropChunks(old.V, +old.chunks || 0);   // nagranie zostało wygenerowane od nowa
                var next = 0;
                function worker(){
                  if(next >= nk || run.cancel) return Promise.resolve();
                  var k = next++, sz = Math.min(CH, +M.m.bytes - k * CH);
                  return chunkTry(it, k).then(function(){ doneBytes += sz; prog(it.n); }).then(worker);
                }
                return Promise.all([worker(), worker()]).then(function(){
                  if(run.cancel) throw mcpErr('cancelled', 'cancelled');
                  rec.batches[it.n] = {V: M.V, bytes: +M.m.bytes || 0, chunks: nk, done: true, at: Date.now()};
                  bDone++; prog(it.n);
                  return dlSave(book, rec);
                }).then(function(ok){
                  if(ok === null) throw mcpErr('idb_failed', 'IndexedDB: zapis stanu nieudany');
                  return batchStep(i + 1);
                });
              }
              return batchStep(0).then(function(){
                return bookStatus(book).then(function(st){ st.ok = true; return st; });
              }, function(e){
                var c = errCode(e);
                return bookStatus(book).then(function(st){
                  var pc = totalBytes ? Math.round(100 * doneBytes / totalBytes) : 0;
                  if(c === 'cancelled') return fail('cancelled', 'Pobieranie wstrzymane (' + pc + '%). Stuknij „Pobierz” ponownie, aby wznowić od tego miejsca.', st);
                  if(c === 'idb_failed') return fail('quota', 'Brak miejsca w pamięci urządzenia — nie udało się zapisać nagrań. Zwolnij miejsce i spróbuj ponownie (pobrane części zostały zapisane).', st);
                  if(c === 'audio_changed') return fail('changed', 'Nagranie zmieniło się w trakcie pobierania — stuknij „Pobierz” ponownie.', st);
                  return fail('network', 'Pobieranie przerwane (' + pc + '%) — brak połączenia z serwerem nagrań. Stuknij „Pobierz” ponownie, aby wznowić od tego miejsca.', st);
                });
              });
            });
          });
        });
    }).catch(function(e){
      return fail('network', 'Nie udało się rozpocząć pobierania (' + errCode(e) + '). Sprawdź połączenie i spróbuj ponownie.');
    });
    dlRuns[book] = run;
    run.p.then(function(){ delete dlRuns[book]; }, function(){ delete dlRuns[book]; });
    return run.p;
  }
  /* usunięcie pobranej książki: znaczniki keep i kawałki (pozostałe kawałki czytane „po drodze” zostają jako zwykły LRU) */
  function removeBook(book){
    book = parseInt(book, 10);
    return lruLoad().then(function(){
      var pre = book + '|', n = 0;
      Object.keys(lru).forEach(function(k){
        if(k.indexOf(pre) !== 0 || !lru[k].keep) return;
        lruBytes -= lru[k].size; delete lru[k]; idbDel('chunks', k); idbDel('lru', k); n++;
        if(ram.has(k)){ ramBytes -= ram.get(k).byteLength; ram.delete(k); }
      });
      delete dlKnown[book];
      return idbDel('meta', 'K|' + book).then(function(){ return dlEnsure(book); }).then(function(){ return {ok: true, book: book, removed: n}; });
    });
  }
  function usage(){
    return lruLoad().then(function(){
      var by = {}; Object.keys(lru).forEach(function(k){ if(lru[k].keep){ var b = parseInt(k, 10); by[b] = (by[b] || 0) + (+lru[k].size || 0); } });
      return {max: IDB_MAX, keepBytes: keepBytes(), usedBytes: lruBytes,
              books: Object.keys(by).map(function(b){ return {book: +b, bytes: by[b]}; }).sort(function(a, b){ return b.bytes - a.bytes; })};
    });
  }

  /* ---- stan synchroniczny ---- */
  function sidsOf(req){
    if(req.word) return [req.word.sid];
    return (req.sids || (req.sid ? [req.sid] : [])).filter(Boolean);
  }
  /* -> {state:'ready', parts, segs, clip} | {state:'loading'|'pending'|'missing'|'noword'|'off'} */
  function resolve(req){
    req = req || {};
    if(req.word && !req.word.sid) return {state: 'noword'};
    var book = bookOf(req), sids = sidsOf(req);
    if(!book || !sids.length) return {state: req.word ? 'noword' : 'missing'};
    var parts = [], segs = [], t = 0, need = false, st = null, wordE = null, prevGap = null;
    for(var i = 0; i < sids.length; i++){
      var L = sidLoc[book + '|' + sids[i]];
      if(!L){
        var bl = batchLists[book], n = bl ? batchOf(bl.list, sids[i]) : 0, mk = book + '|' + n;
        if(n && statusOf[mk] === 'failed') st = st || 'failed';
        else if(n && (statusOf[mk] || (metas[mk] && metas[mk].m && metas[mk].m.partial))) st = st || 'pending';  // partial: reszta w drodze
        else if(n && metas[mk] && metas[mk].m) st = st || 'missing';      // meta jest, zdania w niej brak
        else if(n && autoWant[mk]) need = true;                                 // punkt 5: batch w buforze Czytania — dogrywa się
        else if(n && dlKnown[book] && !dlHas(book, n)) st = st || 'nodl';          // Play: tej części nie ma w telefonie
        else need = true;
        continue;
      }
      var M = metas[L.mk], e = L.e, ps = M && M.V ? partsOf(M.V, e) : null;
      // po podmianie partial -> pełne: dopóki kawałki pełnego pliku nie dotrą, te same bajty zdania z pliku tymczasowego
      // (b0/b1 i words zawsze z TEJ SAMEJ wersji co kawałki)
      if(!ps && L.alt){ var ap = partsOf(L.alt.V, L.alt.e); if(ap){ ps = ap; e = L.alt.e; } }
      if(!ps){ need = true; continue; }
      if(req.word && sids[i] === req.word.sid) wordE = e;
      if(prevGap){ prevGap.forEach(function(x){ parts.push(x.u); t += x.d; }); prevGap = null; }
      ps.forEach(function(x){ parts.push(x); });
      var d = +e.dur || 0;
      segs.push({sid: sids[i], t0: t, t1: t + d}); t += d;
      if(!req.word && i < sids.length - 1){ var gm = M && M.m || {}; prevGap = gapFrames(ps, L.alt && e === L.alt.e ? metaOfV(L.alt.V) || gm : gm); }
    }
    if(need) return {state: st === 'pending' || st === 'failed' ? st : 'loading'};
    if(st) return {state: st};
    var clip = null;
    if(req.word){
      var E = wordE || sidLoc[book + '|' + req.word.sid].e, a = +req.word.a, b = req.word.b == null ? a : +req.word.b, s0 = Infinity, s1 = -1;
      (E.words || []).forEach(function(w){ if(w && w[0] >= a && w[0] <= b){ s0 = Math.min(s0, +w[1]); s1 = Math.max(s1, +w[2]); } });
      if(!(s1 > s0)) return {state: 'noword'};
      clip = cutWord(concat(parts), s0, s1, metas[sidLoc[book + '|' + req.word.sid].mk].m);
      if(!clip) return {state: 'noword'};
      return {state: 'ready', parts: [clip.bytes], segs: [{sid: req.word.sid, t0: 0, t1: clip.dur}], clip: clip, dur: clip.dur};
    }
    return {state: 'ready', parts: parts, segs: segs, clip: clip, dur: t};
  }
  function partsOf(V, e){
    var ks = chunksOf(e), out = [];
    for(var j = 0; j < ks.length; j++){
      var k = ks[j], u = ram.get(V + '|' + k);
      if(!u) return null;
      out.push(u.subarray(Math.max(+e.b0, k * CH) - k * CH, Math.min(+e.b1, (k + 1) * CH) - k * CH));
    }
    return out;
  }
  function status(req){ var r = resolve(req); return r.state; }

  /* ---- pauza między zdaniami: ramki ciszy MP3 ----
     Ramka ciszy = nagłówek ramki zdania (bez CRC i paddingu) + same zera: side info z main_data_begin = 0 i part2_3_length
     = 0 (brak współczynników) -> dekoder daje 576 (MPEG-2) / 1152 (MPEG-1) próbek zer, a nakładka IMDCT poprzedniej ramki
     wybrzmiewa w pierwszej z nich jak przy zwykłym sklejeniu zdań. Rozmiar stały dla danego bitrate/częstotliwości
     (32 kb/s @ 24 kHz: 96 B, 24 kb/s: 72 B; zawsze 24 ms). Zgodność dekodowania (mpg123/ffmpeg) sprawdza test pipeline'u
     test_app_silence_frames_decode_to_zeros, przeglądarek — test/gap.spec.cjs. */
  var GAP_MAX_S = 2;
  var silenceCache = Object.create(null);
  function metaOfV(V){ for(var k in metas){ if(metas[k] && metas[k].V === V) return metas[k].m; } return null; }
  function gapOf(m){ var g = m ? +m.gap_s : 0; return isFinite(g) && g > 0 ? Math.min(g, GAP_MAX_S) : 0; }
  function head4(ps){
    var h = [];
    for(var i = 0; i < ps.length && h.length < 4; i++) for(var j = 0; j < ps[i].length && h.length < 4; j++) h.push(ps[i][j]);
    return h.length === 4 ? h : null;
  }
  function silenceFrame(h){
    if(!h || h[0] !== 0xFF || (h[1] & 0xE0) !== 0xE0) return null;
    var ver = (h[1] >> 3) & 3, layer = (h[1] >> 1) & 3, bri = h[2] >> 4, sri = (h[2] >> 2) & 3;
    if(ver === 1 || layer !== 1 || !(bri > 0 && bri < 15) || sri > 2) return null;
    var br = (ver === 3 ? BR1 : BR2)[bri] * 1000, sr = SR[ver][sri];
    var len = Math.floor((ver === 3 ? 144 : 72) * br / sr), d = (ver === 3 ? 1152 : 576) / sr;
    var key = h[1] + '|' + (h[2] & 0xFC) + '|' + h[3];
    if(!silenceCache[key]){
      var u = new Uint8Array(len);                            // zera = side info i dane bez współczynników
      u[0] = 0xFF; u[1] = h[1] | 1; u[2] = h[2] & 0xFC; u[3] = h[3];   // bez CRC, bez paddingu i bitu prywatnego
      silenceCache[key] = {u: u, d: d};
    }
    return silenceCache[key];
  }
  /* -> [{u, d}] ramki ciszy na pauzę gap_s z meta (zaokrąglone do całych ramek) albo null */
  function gapFrames(ps, m){
    var g = gapOf(m); if(!g) return null;
    var f = silenceFrame(head4(ps)); if(!f) return null;
    var k = Math.round(g / f.d), out = [];
    for(var i = 0; i < k; i++) out.push(f);
    return out.length ? out : null;
  }

  /* ---- wyraz = wycinek bajtów MP3 zdania na granicach ramek ----
     Przewijanie (currentTime) w blob: MP3 bez indeksu bywa zawodne (WebKit/GStreamer w teście wracał do 0), więc wyraz
     to osobny mały Blob z ramek MP3 pokrywających słowo. Ramka MPEG-2 L3 przy 24 kHz = 576 próbek = 24 ms (96 B przy
     32 kb/s). Zapas: 1 ramka przed (pipeline koduje bez rezerwuaru bitów) i 1 po.
     Opóźnienie enkodera (LAME 576 + 529 próbek ≈ 46 ms): pipeline (audio_build.py) dodaje je do czasów wyrazów i zapisuje
     w meta.encoder_delay — wtedy aplikacja nic nie dodaje. Meta bez tego pola: czasy traktowane jako czasy WAV, dodawane
     WORD_DELAY_S. Ręczna korekta do kalibracji na telefonie: localStorage eg__audio_word_delay (sekundy, nadpisuje). */
  var WORD_DELAY_S = 0.046;
  function wordDelay(m){
    var v = parseFloat(lsGet('eg__audio_word_delay')); if(isFinite(v) && v > -0.5 && v < 0.5) return v;
    return m && m.encoder_delay != null ? 0 : WORD_DELAY_S;
  }
  function concat(parts){
    if(parts.length === 1) return parts[0];
    var n = 0; parts.forEach(function(x){ n += x.length; });
    var out = new Uint8Array(n), p = 0; parts.forEach(function(x){ out.set(x, p); p += x.length; });
    return out;
  }
  var BR1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
  var BR2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
  var SR = {3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000]};
  function mp3Frames(u){
    var out = [], i = 0;
    if(u.length > 10 && u[0] === 0x49 && u[1] === 0x44 && u[2] === 0x33)                      // ID3v2 (kontrakt: bez, ale na wszelki wypadek)
      i = 10 + ((u[6] & 127) << 21 | (u[7] & 127) << 14 | (u[8] & 127) << 7 | (u[9] & 127));
    while(i + 4 <= u.length){
      if(u[i] === 0xFF && (u[i + 1] & 0xE0) === 0xE0){
        var ver = (u[i + 1] >> 3) & 3, layer = (u[i + 1] >> 1) & 3, bri = u[i + 2] >> 4, sri = (u[i + 2] >> 2) & 3, pad = (u[i + 2] >> 1) & 1;
        if(ver !== 1 && layer === 1 && bri > 0 && bri < 15 && sri < 3){
          var br = (ver === 3 ? BR1 : BR2)[bri] * 1000, sr = SR[ver][sri];
          var len = Math.floor((ver === 3 ? 144 : 72) * br / sr) + pad, d = (ver === 3 ? 1152 : 576) / sr;
          if(len > 4){
            var tag = false;                                                                  // ramka Xing/Info (LAME) — bez dźwięku
            if(!out.length){ for(var j = i + 4; j < Math.min(i + 48, u.length - 4); j++){
              if((u[j] === 0x58 && u[j + 1] === 0x69 && u[j + 2] === 0x6E && u[j + 3] === 0x67) || (u[j] === 0x49 && u[j + 1] === 0x6E && u[j + 2] === 0x66 && u[j + 3] === 0x6F)){ tag = true; break; } } }
            if(!tag) out.push({o: i, len: len, d: d});
            i += len; continue;
          }
        }
      }
      i++;
    }
    return out;
  }
  function cutWord(u, s0, s1, m){
    var F = mp3Frames(u); if(!F.length) return null;
    var D = wordDelay(m), fd = F[0].d;
    var fa = Math.max(0, Math.floor((s0 + D - 0.03) / fd) - 1), fz = Math.min(F.length, Math.ceil((s1 + D + 0.06) / fd) + 1);
    if(fz <= fa) return null;
    var a = F[fa].o, z = F[fz - 1].o + F[fz - 1].len;
    return {bytes: u.subarray(a, Math.min(z, u.length)), dur: (fz - fa) * fd, f0: fa, f1: fz, b0: a, b1: z, s0: s0, s1: s1};
  }

  /* ---- odtwarzacz ---- */
  /* tempo odtwarzania (08.12.2026): 0,5–2,0 co 0,1, zapamiętane lokalnie; wysokość głosu bez zmian */
  var rate = (function(){ try{ var v = parseFloat(localStorage.getItem('eg__audio_rate')); if(v >= 0.5 && v <= 2) return Math.round(v * 10) / 10; }catch(e){} return 1; })();
  function applyRate(a){ try{ a.defaultPlaybackRate = rate; a.playbackRate = rate; a.preservesPitch = true; a.webkitPreservesPitch = true; }catch(e){} }
  function setRate(v){
    v = Math.round(Math.max(0.5, Math.min(2, +v || 1)) * 10) / 10; rate = v;
    try{ localStorage.setItem('eg__audio_rate', String(v)); }catch(e){}
    if(el) applyRate(el);
    return v;
  }
  var el = null, curUrl = null, cur = null, seq = 0, unlocked = false, silentOn = false, wd = null, lastClip = null, lastSegs = null;
  function elem(){
    if(el) return el;
    el = document.createElement('audio');
    el.setAttribute('playsinline', ''); el.setAttribute('webkit-playsinline', '');
    el.preload = 'auto'; el.style.display = 'none';
    (document.body || document.documentElement).appendChild(el);
    el.addEventListener('ended', function(){ if(cur && !silentOn) finish(cur.seq, 'ended'); });
    el.addEventListener('error', function(){ if(cur && !silentOn) finish(cur.seq, 'error'); });
    el.addEventListener('pause', function(){ if(cur && !silentOn && !cur.stopping && !el.ended && cur.started) finish(cur.seq, 'paused'); });
    el.addEventListener('timeupdate', function(){
      if(!cur || !cur.segs || cur.segs.length < 2) return;
      // przełączenie na zdanie i+1 dopiero od jego początku (w pauzie gap_s podświetlone zostaje poprzednie)
      var t = el.currentTime, i = 0; while(i < cur.segs.length - 1 && t >= cur.segs[i + 1].t0) i++;
      if(i !== cur.seg){ cur.seg = i; emit({id: cur.id, state: 'playing', seg: i, sid: cur.segs[i].sid}); }
    });
    return el;
  }
  /* pierwszy dotyk w ramce (index.html, faza capture): cichy klip w tym samym geście */
  function unlock(){
    if(unlocked || cur || silentOn) return;              // już odblokowany / gra / odblokowanie w toku (pointerup + click)
    try{ if(navigator.audioSession && navigator.audioSession.type !== 'playback') navigator.audioSession.type = 'playback'; }catch(e){}
    var a = elem(); silentOn = true;
    try{
      a.muted = false; a.src = SILENT;
      var p = a.play();
      if(p && p.then) p.then(function(){ unlocked = true; if(silentOn){ silentOn = false; a.pause(); } }, function(){ silentOn = false; });
      else silentOn = false;
    }catch(e){ silentOn = false; }
  }
  function revoke(){ if(curUrl){ try{ URL.revokeObjectURL(curUrl); }catch(e){} curUrl = null; } }
  function finish(s, reason){
    if(!cur || cur.seq !== s) return;
    var c = cur; cur = null;
    clearTimeout(wd);
    try{ c.stopping = true; if(el && !el.paused) el.pause(); }catch(e){}
    emit({id: c.id, state: reason === 'error' ? 'error' : 'idle', reason: reason});
  }
  function stop(){ if(cur) finish(cur.seq, 'stop'); }
  function current(){ return cur ? cur.id : null; }
  /* SYNCHRONICZNIE w handlerze kliknięcia. Zwraca {state}: playing | loading | pending | missing | noword | off | error */
  function play(id, req){
    stop();
    var r = resolve(req);
    if(r.state !== 'ready'){
      if(r.state === 'loading'){
        var b = bookOf(req);
        emit({id: id, state: 'loading'});
        prefetch(sidsOf(req), b).then(function(){
          var s2 = resolve(req).state;
          emit({id: id, state: s2 === 'ready' ? 'idle' : s2, reason: 'loaded'});
        });
      } else emit({id: id, state: r.state});
      if(r.state === 'failed') requestResume(bookOf(req), sidsOf(req)[0]);
      return {state: r.state, message: MSG[r.state]};
    }
    var a = elem(), s = ++seq;
    silentOn = false;
    revoke();
    curUrl = URL.createObjectURL(new Blob(r.parts, {type: 'audio/mpeg'}));
    cur = {id: id, seq: s, segs: r.segs, seg: 0, clip: r.clip, started: false, stopping: false};
    var clip = r.clip;
    lastSegs = r.segs.map(function(x){ return {sid: x.sid, t0: x.t0, t1: x.t1}; });
    lastClip = clip ? {f0: clip.f0, f1: clip.f1, b0: clip.b0, b1: clip.b1, dur: clip.dur, s0: clip.s0, s1: clip.s1} : null;
    a.muted = false;
    a.src = curUrl; applyRate(a);
    var p;
    try{ p = a.play(); }catch(e){ p = Promise.reject(e); }
    if(p && p.then) p.then(function(){ if(cur && cur.seq === s){ cur.started = true; unlocked = true; } }, function(err){
      if(!cur || cur.seq !== s) return;
      var c = cur; cur = null; clearTimeout(wd);
      emit({id: c.id, state: 'error', reason: String(err && err.name || 'play')});
    });
    else cur.started = true;
    wd = setTimeout(function(){ finish(s, 'watchdog'); }, (r.dur / rate + 4) * 1000);
    emit({id: id, state: 'playing', seg: 0, sid: r.segs[0] && r.segs[0].sid});
    return {state: 'playing'};
  }
  /* drugi tap w ten sam przycisk zatrzymuje, tap w inny przełącza */
  function toggle(id, req){
    if(cur && cur.id === id){ stop(); return {state: 'stopped'}; }
    return play(id, req);
  }
  document.addEventListener('visibilitychange', function(){ if(document.hidden) stop(); });
  window.addEventListener('pagehide', stop);

  /* 07.12.2026 (jednorazowe czyszczenie biblioteki, EG.__resetDaily): kasuje WSZYSTKIE nagrania w IndexedDB „eg-audio”
     (chunks, lru, meta) i stan w RAM. Zwraca Promise<true>; best effort (brak IndexedDB = nic do kasowania). */
  function wipeAll(){
    try{ stop(); }catch(e){}
    try{ Object.keys(dlRuns).forEach(function(b){ if(dlRuns[b]) dlRuns[b].cancel = true; }); }catch(e){}
    try{ ram.clear(); ramBytes = 0; lru = null; lruBytes = 0; queue.length = 0; }catch(e){}
    [typeof batchLists !== 'undefined' ? batchLists : null, typeof metas !== 'undefined' ? metas : null, typeof sidLoc !== 'undefined' ? sidLoc : null,
     typeof statusOf !== 'undefined' ? statusOf : null, typeof pinned !== 'undefined' ? pinned : null, typeof etags !== 'undefined' ? etags : null,
     typeof dlKnown !== 'undefined' ? dlKnown : null].forEach(function(o){ if(o) Object.keys(o).forEach(function(k){ delete o[k]; }); });
    return Promise.all(['chunks', 'lru', 'meta'].map(function(st){
      return idbReq(st, 'readwrite', function(os){ os.clear(); return null; });
    })).then(function(){ lru = null; lruBytes = 0; return true; }, function(){ return false; });
  }

  return {
    unlock: unlock, play: play, toggle: toggle, stop: stop, current: current, onState: onState,
    status: status, prepare: prepare, prefetch: prefetch, warmResume: warmResume, message: function(st){ return MSG[st] || ''; },
    bufferAhead: bufferAhead, bufferStatus: bufStatus, onBuffer: onBuffer,
    downloadBook: downloadBook, cancelDownload: cancelDownload, bookStatus: bookStatus, removeBook: removeBook, usage: usage, limitBytes: IDB_MAX,
    wipeAll: wipeAll, setRate: setRate, getRate: function(){ return rate; },
    __clear: function(){ listeners.length = 0; },
    __warm: function(){ var o = {}; Object.keys(warm).forEach(function(b){ o[b] = {sid: warm[b].sid, tries: warm[b].tries, timer: !!warm[b].timer}; }); return o; },
    __debug: function(){ return {ramBytes: ramBytes, chunks: ram.size, metas: Object.keys(metas), queue: queue.length, running: running,
                                 idb: idbOk, lruBytes: lruBytes, unlocked: unlocked, off: audioOff, el: el, lastClip: lastClip, lastSegs: lastSegs}; }
  };
})();

/* ---------- nawigacja (ramka ustawia EG.__navImpl) ---------- */
function nav(screen, params){
  screen = String(screen || '').replace(/\.html$/,'');
  if(SCREENS.indexOf(screen) < 0) throw new Error('EG.nav: nieznany ekran ' + screen);
  if(typeof EG.__navImpl === 'function') return EG.__navImpl(screen, params || {});
  var qs = params ? new URLSearchParams(params).toString() : '';
  location.href = 'screens/' + screen + '.html' + (qs ? '?' + qs : '');
}

/* ---------- bieżąca lektura ---------- */
var CUR_KEY = 'eg_current_book_v1';
function currentBook(){ var v = parseInt(storage.getItem(CUR_KEY), 10); return isFinite(v) && v > 0 ? v : 45; }
function setCurrentBook(num){ var v = parseInt(num,10); if(isFinite(v) && v > 0){ storage.setItem(CUR_KEY, String(v)); markOwn(v); } }

/* ---------- rekordy kolekcji (eg_saved_v1) — bez zmian względem artefaktu ---------- */
var SAVED_KEY = 'eg_saved_v1';
var titleToNum = Object.create(null);
function indexTitles(list){
  (list || []).forEach(function(b){ if(b && b.title && +b.num > 0) titleToNum[String(b.title).trim().toLowerCase()] = +b.num; });
}
function bookNum(rec){
  if(!rec) return null;
  var n = parseInt(rec.bookNum, 10); if(isFinite(n) && n > 0) return n;
  var t = typeof rec.book === 'string' ? rec.book.trim().toLowerCase() : '';
  return t && titleToNum[t] ? titleToNum[t] : null;
}
function meaning(rec){
  var u = rec && typeof rec.userGloss === 'string' ? rec.userGloss.trim() : '';
  var d = rec && rec.gloss ? String(rec.gloss).trim() : '';
  return u ? {main: u, dict: d && d.toLowerCase() !== u.toLowerCase() ? d : '', user: true} : {main: d, dict: '', user: false};
}
function migrateSaved(){
  return books.list().then(function(list){
    indexTitles(list);
    var raw = storage.getItem(SAVED_KEY); if(!raw) return false;
    var arr; try{ arr = JSON.parse(raw); }catch(e){ return false; }
    if(!Array.isArray(arr)) return false;
    var changed = false;
    var out = arr.map(function(x){
      if(!x || typeof x !== 'object' || (parseInt(x.bookNum,10) > 0)) return x;
      var n = bookNum(x); if(!n) return x;
      var y = {}; Object.keys(x).forEach(function(k){ y[k] = x[k]; }); y.bookNum = n; changed = true; return y;
    });
    if(changed) storage.setItem(SAVED_KEY, JSON.stringify(out));
    return changed;
  }).catch(function(){ return false; });
}
function setUserGloss(key, text){
  var arr; try{ arr = JSON.parse(storage.getItem(SAVED_KEY) || '[]'); }catch(e){ arr = []; }
  if(!Array.isArray(arr)) return false;
  var t = String(text == null ? '' : text).replace(/\s+/g, ' ').trim().slice(0, 200), hit = false;
  arr = arr.map(function(x){
    if(!x || String(x.key).toLowerCase() !== String(key).toLowerCase()) return x;
    hit = true; var y = {}; Object.keys(x).forEach(function(k){ y[k] = x[k]; });
    if(t) y.userGloss = t; else delete y.userGloss;
    return y;
  });
  if(hit) storage.setItem(SAVED_KEY, JSON.stringify(arr));
  return hit;
}
/* przesunięcia numerów zdań po zmianie segmentacji (02.12.2026) — jak w artefakcie */
var ID_MAPS = {
  '45': { from: 'ea84f4e452d8c888e47bd025e3d4b675831c22b2fa7e44c25688627691524658',
          rules: [[1, [[1, 0], [2, -1]]], [2, [[1, 0], [4, -1]]], [17, [[1, 0], [82, -1]]], [19, [[1, 0], [139, -1]]], [33, [[1, 0], [62, -1]]]] }
};
function mapSid(num, sid){
  var M = ID_MAPS[num]; var m = /^(g\d+:c)(\d+)(:s)(\d+)$/.exec(String(sid || ''));
  if(!M || !m) return sid;
  var ch = parseInt(m[2], 10), n = parseInt(m[4], 10), d = 0;
  M.rules.forEach(function(r){ if(r[0] === ch) r[1].forEach(function(seg){ if(n >= seg[0]) d = seg[1]; }); });
  if(!d) return sid;
  var nn = String(Math.max(1, n + d)); while(nn.length < 4) nn = '0' + nn;
  return m[1] + m[2] + m[3] + nn;
}
function migrateIds(){
  return Promise.all(Object.keys(ID_MAPS).map(function(num){
    var key = 'eg_ids_hash_' + num;
    return books.manifest(num).then(function(man){
      var h = man && man.book && man.book.text_hash; if(!h) return;
      var rec = storage.getItem(key); if(rec === h) return;
      if((rec || ID_MAPS[num].from) === ID_MAPS[num].from && h !== ID_MAPS[num].from){
        ['eg_read_pos_' + num, 'eg_read_max_' + num].forEach(function(k){
          var v = storage.getItem(k); if(v){ var w = mapSid(num, v); if(w !== v) storage.setItem(k, w); }
        });
        var arr; try{ arr = JSON.parse(storage.getItem(SAVED_KEY) || '[]'); }catch(e){ arr = null; }
        if(Array.isArray(arr)){
          var ch = false;
          arr = arr.map(function(x){
            if(!x || !x.sentence_id || String(x.sentence_id).indexOf('g' + num + ':') !== 0) return x;
            var w = mapSid(num, x.sentence_id); if(w === x.sentence_id) return x;
            var y = {}; Object.keys(x).forEach(function(k){ y[k] = x[k]; }); y.sentence_id = w; ch = true; return y;
          });
          if(ch) storage.setItem(SAVED_KEY, JSON.stringify(arr));
        }
      }
      storage.setItem(key, h);
    }).catch(function(){});
  }));
}
coreHooks.push(function(k){ if(k === SAVED_KEY || k == null) migrateSaved(); });
/* start aplikacji nie czeka dłużej niż 2,5 s na listę lektur (migracja dokończy się w tle) */
/* ---------- jednorazowe czyszczenie biblioteki (07.12.2026) ----------
 * Decyzja Marcina: wszystkie książki mają zostać przetworzone od nowa (nowe zdania „z codziennego języka”), więc przy PIERWSZYM
 * starcie tej wersji aplikacja kasuje lokalnie wszystko, co dotyczy lektur: listę lektur użytkownika (prośby, dodane, własne,
 * bieżąca), pozycje czytania i postępy per książka, pobrane teksty i nagrania (IndexedDB „eg-books” i „eg-audio”), pamięć
 * podręczną listy/manifestów (RAM i Cache Storage). NIE rusza: kolekcji słów (eg_saved_v1), powtórek (eg_review_v1), skrótów
 * migracji ID (eg_ids_hash_*), ustawień (np. eg__audio_word_delay) ani identyfikatora urządzenia.
 * Flagi: eg_reset_daily_v1 (magazyn aplikacji — lokalny; kasowanie kluczy raz) oraz eg__reset_daily_v1
 * (tylko to urządzenie: kasowanie pobranych tekstów/nagrań w IndexedDB tego urządzenia raz). Wszystko w try/catch; drugi start = nic. */
var RESET_FLAG = 'eg_reset_daily_v2', RESET_LOCAL = 'eg__reset_daily_v2';
var RESET_KEYS = ['eg_book_requests_v1', 'eg_worker_books_v1', 'eg_own_books_v1', 'eg_current_book_v1', 'eg_prep_tries_v1', 'eg_done_v1', 'eg_saved_v1', 'eg_review_v1'];
var RESET_RE = /^(eg_read_(pos|max)_\d+|eg_ids_hash_.*)$/;
function resetDaily(){
  var info = {keys: [], lsTech: [], idb: false, audio: false, caches: 0, skipped: false};
  var syncDone = false, localDone = false;
  try{ syncDone = !!storage.getItem(RESET_FLAG); }catch(e){}
  try{ localDone = !!lsGet(RESET_LOCAL); }catch(e){}
  if(syncDone && localDone){ info.skipped = true; return Promise.resolve(info); }
  /* 1) klucze aplikacji (w artefakcie removeItem synchronizuje usunięcie z bazą) */
  if(!syncDone){
    try{
      storage.keys().slice().forEach(function(k){
        if(RESET_KEYS.indexOf(k) >= 0 || RESET_RE.test(k)){ try{ storage.removeItem(k); info.keys.push(k); }catch(e){} }
      });
    }catch(e){}
    /* klucze techniczne tego urządzenia (nie synchronizowane): stan gotowości/limitów Biblioteki per książka */
    try{
      if(LS){ var del = []; for(var i = 0; i < LS.length; i++){ var lk = LS.key(i); if(lk && (lk.indexOf('eg__lib_ready_') === 0 || lk === 'eg__lib_limit')) del.push(lk); }
        del.forEach(function(k){ lsDel(k); info.lsTech.push(k); }); }
    }catch(e){}
    try{ ['eg_lastkey_v1'].forEach(function(k){ sessionStorage.removeItem(k); }); var sk = []; for(var j = 0; j < sessionStorage.length; j++){ var sn = sessionStorage.key(j); if(sn && sn.indexOf('eg_qstyle_') === 0) sk.push(sn); } sk.forEach(function(k){ sessionStorage.removeItem(k); }); }catch(e){}
    try{ storage.setItem(RESET_FLAG, String(Date.now())); }catch(e){}
  }
  /* 2) pamięć w RAM (listy, manifesty, części) */
  try{ [cache, manCache, merged].forEach(function(o){ Object.keys(o).forEach(function(k){ delete o[k]; }); }); }catch(e){}
  if(localDone) return Promise.resolve(info);
  /* 3) IndexedDB „eg-books” + „eg-audio”, Cache Storage (best effort; brak IndexedDB = nic do kasowania) */
  var tasks = [];
  tasks.push(window.indexedDB ? idb().then(function(db){
    var tx = db.transaction(['manifests', 'batches'], 'readwrite');
    tx.objectStore('manifests').clear(); tx.objectStore('batches').clear();
    return new Promise(function(res, rej){ tx.oncomplete = function(){ res(); }; tx.onerror = tx.onabort = function(){ rej(tx.error || new Error('idb-tx')); }; });
  }).then(function(){ info.idb = true; }, function(){ info.idb = false; }) : Promise.resolve());
  tasks.push(Promise.resolve().then(function(){ return audio.wipeAll(); }).then(function(ok){ info.audio = !!ok; }, function(){}));
  tasks.push(Promise.resolve().then(function(){
    if(!window.caches || !caches.keys) return;
    return caches.keys().then(function(ks){
      return Promise.all(ks.filter(function(k){ return k.indexOf('eg-runtime-') === 0; }).map(function(k){ info.caches++; return caches.delete(k); }));
    });
  }).catch(function(){}));
  return withTimeout(Promise.all(tasks).then(function(){ return true; }), 5000, false).then(function(done){
    if(done){ lsSet(RESET_LOCAL, String(Date.now())); }
    else info.timeout = true;
    return info;
  });
}
var resetDone = ready.then(resetDaily).catch(function(){ return {error: true}; });

var readyAll = ready.then(function(){ return withTimeout(resetDone, 6000, null); }).then(function(){ return withTimeout(migrateSaved().then(migrateIds), 2500, false); }).then(function(){});

var EG = {
  __core: true,
  version: '1.6-play',
  platform: 'play',
  ready: readyAll,
  storage: storage,
  onStorage: onStorage,
  stop: stop, audio: audio,
  books: books, mapSid: mapSid,
  phrases: phraseFilter,
  offline: offline,
  backup: { export: exportData, import: importData },
  errorMessage: errorMessage,
  deviceId: function(){ return deviceId; },
  isOffline: isOffline,
  notice: notice,
  nav: nav,
  screens: SCREENS.slice(),
  currentBook: currentBook, setCurrentBook: setCurrentBook,
  bookNum: bookNum, meaning: meaning, setUserGloss: setUserGloss, migrateSaved: migrateSaved,
  __resetDaily: function(){ return resetDone; },
  syncStatus: function(){ return 'local'; },
  flush: function(){},
  __clearListeners: function(){ clearListeners(); clearWatchers(); audio.__clear(); },
  __navImpl: null
};
window.EG = EG;
window.__appStop = stop;
})();
