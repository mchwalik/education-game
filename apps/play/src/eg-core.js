/* Education game — eg-core.js, wersja Google Play (PWA/TWA). Kontrakt: docs/PLAY.md („PWA apps/play/ — agent WEB”).
 * Port eg-core.js z artefaktu claude.ai (kopia bazowa: apps/play/upstream/eg-core.js). Różnice względem artefaktu:
 *  - bez window.claude: stan użytkownika tylko w telefonie (RAM + localStorage), bez bazy artefaktu i synchronizacji;
 *  - transport: zamiast konektora MCP — fetch('/p/v1/...') z nagłówkiem X-EG-Device (uuid v4 trzymany lokalnie);
 *  - treść lektur offline: IndexedDB `eg-books` (v1), magazyny `manifests` (klucz num) i `batches` (klucz "<num>:<n>",
 *    wartość = tekst JSON batcha); odczyt batcha najpierw z IndexedDB, potem sieć (i zapis na stałe); API EG.offline;
 *  - odsłuch: speechSynthesis z wyborem głosu angielskiego i komunikatem, gdy w telefonie brak głosu `en`;
 *    opcjonalnie pobrany „głos wysokiej jakości” (voice.js → EG.voice, Kokoro w Web Workerze), speechSynthesis jako zapas;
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

/* ---------- TTS: speechSynthesis (Android: systemowy silnik TTS, offline, gdy głos angielski jest pobrany) ---------- */
var synth = window.speechSynthesis || null;
var ttsCbs = [];
function ttsEmit(state){ ttsCbs.slice().forEach(function(cb){ try{ cb({state: state}); }catch(e){ var i = ttsCbs.indexOf(cb); if(i>=0) ttsCbs.splice(i,1); } }); }
var VOICE_KEY = 'eg__tts_voice';        // wybrany głos (voiceURI), opcjonalnie
function voicesNow(){ try{ return synth ? (synth.getVoices() || []) : []; }catch(e){ return []; } }
/* głosy ładują się asynchronicznie (zdarzenie voiceschanged) — czekamy najwyżej ~1,5 s */
var voicesP = null;
function voicesReady(){
  if(!synth) return Promise.resolve([]);
  var v = voicesNow(); if(v.length) return Promise.resolve(v);
  if(!voicesP) voicesP = new Promise(function(res){
    var done = false;
    function fin(){ if(done) return; done = true; voicesP = null; res(voicesNow()); }
    try{ synth.addEventListener('voiceschanged', fin, {once: true}); }catch(e){}
    setTimeout(fin, 1500);
  });
  return voicesP;
}
function enVoices(vs){ return vs.filter(function(v){ return /^en([-_]|$)/i.test(v.lang || ''); }); }
function pickVoice(vs, want){
  var en = enVoices(vs); if(!en.length) return null;
  var pref = want || lsGet(VOICE_KEY);
  if(pref){ var p = en.filter(function(v){ return v.voiceURI === pref || v.name === pref; })[0]; if(p) return p; }
  return en.filter(function(v){ return /^en[-_]GB/i.test(v.lang) && v.localService; })[0] ||
         en.filter(function(v){ return /^en[-_]GB/i.test(v.lang); })[0] ||
         en.filter(function(v){ return /^en[-_]US/i.test(v.lang) && v.localService; })[0] ||
         en.filter(function(v){ return v.localService; })[0] || en[0];
}
function noVoiceNotice(){
  if(noVoiceNotice.shown) return; noVoiceNotice.shown = true;
  notice('egTtsNotice', '<b>Brak angielskiego głosu w telefonie</b>Odsłuch potrzebuje głosu angielskiego w systemie. Android: Ustawienia → System → '
    + 'Języki → Zamiana tekstu na mowę → silnik (np. Google) → zainstaluj dane głosowe → angielski. Potem otwórz aplikację ponownie.', 20000);
}
/* długie zdania dzielone na frazy (Chrome urywa wypowiedź po ok. 15 s) */
function ttsChunks(text){
  if(text.length <= 160) return [text];
  var parts = text.split(/(?<=[.;:!?—,])\s+/), out = [], cur = '';
  parts.forEach(function(p){ if(cur && (cur + ' ' + p).length > 160){ out.push(cur); cur = p; } else cur = cur ? cur + ' ' + p : p; });
  if(cur) out.push(cur);
  return out;
}
var speakSeq = 0;
var lastEngine = null;                  // 'kokoro' | 'system' — który głos zagrał ostatnio (diagnostyka, testy)
/* odsłuch: głos wysokiej jakości (EG.voice z voice.js — Kokoro w Web Workerze), gdy pobrany i włączony;
   każdy jego błąd/przekroczenie czasu → głos systemowy (speechSynthesis) */
function speak(text, opts){
  var V = window.EG && window.EG.voice;
  if(V && typeof V.active === 'function' && V.active()){
    var seq = ++speakSeq;
    try{ if(synth) synth.cancel(); }catch(e){}
    ttsEmit('speaking');
    return V.speak(text, opts).then(function(){
      if(seq === speakSeq){ lastEngine = 'kokoro'; ttsEmit('idle'); }
    }, function(){
      if(seq !== speakSeq) return;      // w międzyczasie stop() albo nowy odsłuch
      return speakSystem(text, opts);
    });
  }
  return speakSystem(text, opts);
}
function speakSystem(text, opts){
  if(!synth || typeof SpeechSynthesisUtterance === 'undefined') return Promise.reject(new Error('tts-unavailable'));
  var seq = ++speakSeq;
  text = String(text || '').slice(0, 2000);
  return voicesReady().then(function(vs){
    if(seq !== speakSeq) return;
    var lang = (opts && opts.language) || 'en';
    var v = pickVoice(vs, opts && opts.voice);
    if(!v && /^en/i.test(lang)){ noVoiceNotice(); var e = new Error('tts-no-voice'); e.code = 'tts-no-voice'; throw e; }
    try{ synth.cancel(); if(synth.paused) synth.resume(); }catch(e2){}
    lastEngine = 'system';
    var list = ttsChunks(text);
    return new Promise(function(res, rej){
      ttsEmit('speaking');
      list.forEach(function(part, i){
        var u = new SpeechSynthesisUtterance(part);
        u.lang = v ? v.lang : 'en-GB'; if(v) u.voice = v;
        u.rate = opts && opts.rate ? +opts.rate : 0.95;
        if(i === list.length - 1){
          u.onend = function(){ if(seq === speakSeq) ttsEmit('idle'); res(); };
          u.onerror = function(ev){ if(seq === speakSeq) ttsEmit('idle');
            var er = ev && ev.error; if(er === 'interrupted' || er === 'canceled') res(); else rej(new Error('tts-error:' + (er || ''))); };
        }
        synth.speak(u);
      });
    });
  });
}
function stop(){ speakSeq++; try{ var V = window.EG && window.EG.voice; if(V) V.stop(); }catch(e){}
  try{ if(synth) synth.cancel(); }catch(e){} ttsEmit('idle'); return Promise.resolve(); }
function ttsState(cb){ if(typeof cb !== 'function') return function(){}; ttsCbs.push(cb);
  return function(){ var i = ttsCbs.indexOf(cb); if(i>=0) ttsCbs.splice(i,1); }; }
function ttsAvailable(){ return voicesReady().then(function(vs){ return !!pickVoice(vs); }); }
function ttsVoices(){ return voicesReady().then(function(vs){ return enVoices(vs).map(function(v){ return {id: v.voiceURI, name: v.name, lang: v.lang, local: !!v.localService}; }); }); }
function setTtsVoice(id){ if(id) lsSet(VOICE_KEY, String(id)); else lsDel(VOICE_KEY); }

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
  return { batches: bs, front: front, chB: chB, total: total,
           ready: nReady, pct: pct,
           processing: prep.length > 0, processing_n: prep.length ? +prep[0].n : 0, failed_n: failB ? +failB.n : 0,
           complete: nReady >= bs.length && front >= bs.length };
}
function batchOfSid(bi, sid){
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
function mergeChapter(n, parts, m, complete){
  var out = null, seen = Object.create(null), phIdx = Object.create(null);
  parts.forEach(function(J){
    var f = fragOf(J, n); if(!f) return;
    if(!out){
      out = {};
      Object.keys(f).forEach(function(k){ out[k] = f[k]; });
      out.sentences = []; out.phrases = []; out.lexicon = {}; out.games = {};
      out.chapter = {}; Object.keys(f.chapter || {}).forEach(function(k){ out.chapter[k] = f.chapter[k]; });
    }
    (f.sentences || []).forEach(function(s){ if(s && !seen[s.sentence_id]){ seen[s.sentence_id] = 1; out.sentences.push(s); } });
    (f.phrases || []).forEach(function(ph){
      if(!ph) return; var k = String(ph.key || '');
      var cur = phIdx[k];
      if(!cur){
        cur = {}; Object.keys(ph).forEach(function(x){ cur[x] = ph[x]; }); cur.occurrences = [];
        phIdx[k] = cur; out.phrases.push(cur);
      }
      (ph.occurrences || []).forEach(function(o){
        if(!cur.occurrences.some(function(q){ return q.sentence_id === o.sentence_id && q.a === o.a && q.b === o.b; })) cur.occurrences.push(o);
      });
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
    if(!bi) return getJSON('data/books/' + num + '/chapters/' + pad2(n) + '.json');
    var x = bi.chB[n];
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
    var x = bi.chB[+c.n];
    return { n: +c.n, title: c.title || '', sentence_count: c.sentence_count,
             ready: !!(x && x.a <= bi.front), complete: !!(x && x.z <= bi.front) };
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
  return api('/catalog').then(function(c){ return (c && Array.isArray(c.books)) ? c.books : []; });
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
function offStatus(num){
  num = parseInt(num, 10);
  return idbGetRec(num).then(function(rec){
    var parts = partsOf(rec), ready = readyOfRec(rec);
    var missing = ready.filter(function(n){ return parts.indexOf(n) < 0; });
    return { num: num, supported: !!window.indexedDB, stored: parts, parts: parts.length, ready: ready.length, total: rec ? totalOfRec(rec) : 0,
             missing: missing, complete: !!rec && ready.length > 0 && missing.length === 0, bytes: bytesOf(rec), pinned: !!(rec && rec.pinned),
             title: rec && rec.title || '' };
  });
}
var downloading = Object.create(null);
function downloadBook(num, onProgress){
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
function removeBook(num){
  num = parseInt(num, 10);
  return idbRemoveBook(num).then(function(){
    Object.keys(cache).forEach(function(k){ if(k.indexOf('B|' + num + '|') === 0) delete cache[k]; });
    Object.keys(merged).forEach(function(k){ if(k.indexOf(num + '|') === 0) delete merged[k]; });
    delete manCache[num];
    return {ok: true, num: num};
  }, function(e){ return {ok: false, num: num, message: String(e && e.message || e)}; });
}
function usage(){
  return idbAllRecs().then(function(recs){
    var list = recs.map(function(r){ return { num: +r.num, title: r.title || '', author: r.author || '', parts: partsOf(r).length,
      ready: readyOfRec(r).length, total: totalOfRec(r), bytes: bytesOf(r), pinned: !!r.pinned }; })
      .filter(function(b){ return b.parts > 0; }).sort(function(a, b){ return b.bytes - a.bytes; });
    var bytes = list.reduce(function(s, b){ return s + b.bytes; }, 0);
    var est = (navigator.storage && navigator.storage.estimate) ? navigator.storage.estimate().catch(function(){ return null; }) : Promise.resolve(null);
    return est.then(function(e){
      return { supported: !!window.indexedDB, bytes: bytes, quota: e && e.quota || null, used: e && e.usage || null, books: list };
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
var readyAll = ready.then(function(){ return withTimeout(migrateSaved().then(migrateIds), 2500, false); }).then(function(){});

var EG = {
  __core: true,
  version: '1.5-play',
  platform: 'play',
  ready: readyAll,
  storage: storage,
  onStorage: onStorage,
  speak: speak, stop: stop, ttsEngine: function(){ return lastEngine; }, ttsState: ttsState, ttsAvailable: ttsAvailable, ttsVoices: ttsVoices, setTtsVoice: setTtsVoice,
  books: books, mapSid: mapSid,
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
  syncStatus: function(){ return 'local'; },
  flush: function(){},
  __clearListeners: function(){ clearListeners(); clearWatchers(); ttsCbs.length = 0; },
  __navImpl: null
};
window.EG = EG;
window.__appSpeak = speak;
window.__appStop = stop;
window.__appTtsState = function(cb){ ttsState(cb); };
})();
