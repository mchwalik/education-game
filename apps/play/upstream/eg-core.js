/* Education game — eg-core.js: implementacja window.EG (kontrakt CONTRACT.md).
 * Stan użytkownika: RAM (synchronicznie) + localStorage (kopia) + baza artefaktu (capability db, per użytkownik).
 * Bez window.claude (test lokalny, plik otwarty poza claude.ai) działa na samym localStorage. */
(function(){
'use strict';
if (window.EG && window.EG.__core) return;

var SCREENS = ['biblioteka','czytanie','utrwalanie','kolekcja'];
var META_KEY = 'eg__sync_meta_v1';     // lokalne znaczniki czasu kluczy {key: ms} (nie synchronizowany)
var DEV_KEY  = 'eg__device_v1';        // identyfikator tego urządzenia/przeglądarki
var DEBOUNCE_MS = 500;
var CHUNK = 200000;                    // znaków na dokument (limit dokumentu bazy: 256 KiB)
var READY_TIMEOUT_MS = 9000;
var REFRESH_MS = 60000;

/* ---------- localStorage w try/catch ---------- */
var LS = (function(){
  try{ var t='eg__probe'; window.localStorage.setItem(t,'1'); window.localStorage.removeItem(t); return window.localStorage; }
  catch(e){ return null; }
})();
function lsGet(k){ try{ return LS ? LS.getItem(k) : null; }catch(e){ return null; } }
function lsSet(k,v){ try{ if(LS) LS.setItem(k,v); }catch(e){} }
function lsDel(k){ try{ if(LS) LS.removeItem(k); }catch(e){} }

/* ---------- pamięć RAM ---------- */
var mem = Object.create(null);         // key -> string
var meta = {};                         // key -> ms ostatniej zmiany (lokalnej lub przyjętej z bazy)
try{ meta = JSON.parse(lsGet(META_KEY) || '{}') || {}; }catch(e){ meta = {}; }
function saveMeta(){ lsSet(META_KEY, JSON.stringify(meta)); }
function isAppKey(k){ return typeof k === 'string' && k.indexOf('eg_') === 0 && k.indexOf('eg__') !== 0; }

(function hydrateFromLocal(){
  if(!LS) return;
  try{
    for(var i=0;i<LS.length;i++){ var k = LS.key(i); if(isAppKey(k)){ var v = LS.getItem(k); if(v !== null) mem[k] = v; } }
  }catch(e){}
})();

var deviceId = lsGet(DEV_KEY);
if(!deviceId){ deviceId = 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2,8); lsSet(DEV_KEY, deviceId); }

/* ---------- słuchacze zmian z innego urządzenia ---------- */
var listeners = [];
function onStorage(cb){
  if(typeof cb !== 'function') return function(){};
  listeners.push(cb);
  return function(){ var i = listeners.indexOf(cb); if(i >= 0) listeners.splice(i,1); };
}
var coreHooks = [];                    // słuchacze rdzenia (nie są czyszczeni przy zmianie ekranu)
function emit(key){
  coreHooks.forEach(function(cb){ try{ cb(key); }catch(e){} });
  listeners.slice().forEach(function(cb){
    try{ cb(key); }catch(e){ var i = listeners.indexOf(cb); if(i >= 0) listeners.splice(i,1); }
  });
}
function clearListeners(){ listeners.length = 0; }

/* ---------- baza artefaktu ---------- */
var db = null, uid = null, col = null;   // col = kolekcja data/users/<uid>
var dirty = Object.create(null);          // klucze czekające na zapis
var flushTimer = null, writing = false;
var unsub = null;
var lastRemoteT = Object.create(null);    // key -> t ostatnio widziany w bazie

/* id dokumentu z klucza: dozwolone litery, cyfry, _ - ; reszta jako ~HH */
function docId(key){
  return 'k_' + String(key).replace(/[^A-Za-z0-9_-]/g, function(c){
    var h = c.charCodeAt(0).toString(16); return '~' + (h.length < 2 ? '0'+h : h);
  });
}
function splitChunks(s){ var out = []; for(var i=0;i<s.length;i+=CHUNK) out.push(s.slice(i,i+CHUNK)); return out.length ? out : ['']; }

function writeKey(key){
  var t = meta[key] || Date.now();
  var id = docId(key);
  var has = Object.prototype.hasOwnProperty.call(mem, key);
  var body, parts = null;
  if(!has){ body = {k:key, del:true, t:t, dev:deviceId}; }
  else{
    parts = splitChunks(mem[key]);
    body = {k:key, v:parts[0], n:parts.length, t:t, dev:deviceId};
  }
  var p = Promise.resolve();
  if(parts && parts.length > 1){
    // najpierw części 2..n (dokumenty <id>+cN), potem dokument główny — odczyt nie widzi niepełnej wartości
    parts.slice(1).forEach(function(part, i){
      p = p.then(function(){ return col.doc(id + '+c' + (i+1)).set({k:key, part:part, i:i+1, t:t}); });
    });
  }
  return p.then(function(){ return col.doc(id).set(body); }).then(function(){ lastRemoteT[key] = t; });
}

function scheduleFlush(){
  if(!col) return;
  if(flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(flush, DEBOUNCE_MS);
}
function flush(){
  flushTimer = null;
  if(!col || writing) { if(col && writing) scheduleFlush(); return; }
  var keys = Object.keys(dirty);
  if(!keys.length) return;
  dirty = Object.create(null);
  writing = true;
  var p = Promise.resolve();
  keys.forEach(function(k){
    p = p.then(function(){ return writeKey(k); }).catch(function(e){
      var code = e && e.code;
      if(code === 'unavailable' || code === 'resource_exhausted'){ dirty[k] = 1; }   // ponowimy
      else if(code === 'invalid_argument' || code === 'revoked' || code === 'not_granted'){ /* brak prawa zapisu: zostaje lokalnie */ }
      else { dirty[k] = 1; }
      try{ console.warn('[EG] zapis do bazy nieudany:', k, code || e); }catch(_){}
    });
  });
  p.then(function(){
    writing = false;
    if(Object.keys(dirty).length) setTimeout(scheduleFlush, 1500 + Math.random()*1500);
  });
}
function markDirty(key){ dirty[key] = 1; scheduleFlush(); }
function flushNow(){ if(flushTimer){ clearTimeout(flushTimer); flush(); } }

/* złożenie wartości z dokumentów kolekcji (główne + części) */
function assemble(docs){
  var mains = {}, chunks = {};
  docs.forEach(function(d){
    var v = d.data ? d.data() : null; if(!v || typeof v.k !== 'string') return;
    if(/\+c\d+$/.test(d.id)){ (chunks[v.k] = chunks[v.k] || {})[v.i] = v; }
    else mains[v.k] = v;
  });
  var out = {};
  Object.keys(mains).forEach(function(k){
    var m = mains[k];
    if(m.del){ out[k] = {del:true, t:+m.t||0}; return; }
    var s = typeof m.v === 'string' ? m.v : '';
    var n = +m.n || 1, ok = true;
    for(var i=1;i<n;i++){
      var c = chunks[k] && chunks[k][i];
      if(!c || c.t !== m.t || typeof c.part !== 'string'){ ok = false; break; }
      s += c.part;
    }
    if(ok) out[k] = {v:s, t:+m.t||0};
  });
  return out;
}

/* scalenie stanu z bazy: nowszy znacznik wygrywa; zwraca listę zmienionych kluczy */
function mergeRemote(remote, initial){
  var changed = [];
  Object.keys(remote).forEach(function(k){
    if(!isAppKey(k)) return;
    var r = remote[k]; lastRemoteT[k] = r.t;
    if(dirty[k]) return;                                   // lokalna zmiana w drodze do bazy
    var lt = meta[k] || 0;
    if(r.t > lt){
      if(r.del){
        if(Object.prototype.hasOwnProperty.call(mem,k)){ delete mem[k]; lsDel(k); changed.push(k); }
      }else if(mem[k] !== r.v){ mem[k] = r.v; lsSet(k, r.v); changed.push(k); }
      meta[k] = r.t;
    }else if(r.t < lt){ markDirty(k); }                    // lokalnie nowsze (np. zmiana offline)
  });
  if(initial){
    // klucze tylko lokalne (np. sprzed pierwszego połączenia) — wyślij do bazy
    Object.keys(mem).forEach(function(k){ if(!remote[k]){ if(!meta[k]) meta[k] = 1; markDirty(k); } });
  }
  saveMeta();
  return changed;
}

function refresh(){
  if(!col) return Promise.resolve();
  return col.get().then(function(snap){
    var ch = mergeRemote(assemble(snap.docs || []), false);
    ch.forEach(emit);
  }).catch(function(){});
}

function withTimeout(p, ms, fallback){
  return new Promise(function(res){
    var done = false;
    var t = setTimeout(function(){ if(!done){ done = true; res(fallback); } }, ms);
    Promise.resolve(p).then(function(v){ if(!done){ done = true; clearTimeout(t); res(v); } },
                            function(){ if(!done){ done = true; clearTimeout(t); res(fallback); } });
  });
}

var hasClaude = !!(window.claude && typeof window.claude.use === 'function');
function use(name){ return hasClaude ? Promise.resolve().then(function(){ return window.claude.use(name); }).catch(function(){ return null; }) : Promise.resolve(null); }

var syncState = 'local';   // local | connecting | online | offline
var ready = (function(){
  if(!hasClaude) return Promise.resolve();
  syncState = 'connecting';
  var boot = Promise.all([use('db'), use('user')]).then(function(r){
    db = r[0]; var user = r[1];
    if(!db || !user || typeof user.id !== 'function') return null;
    return Promise.resolve(user.id()).then(function(id){
      if(!id) return null;
      uid = String(id);
      col = db.collection('data/users/' + uid);
      return col.get();
    });
  }).then(function(snap){
    if(!snap){ col = null; syncState = 'local'; return; }
    mergeRemote(assemble(snap.docs || []), true);
    syncState = 'online';
    // nasłuch zmian z innych urządzeń (realtime albo okresowe odświeżanie po stronie platformy)
    try{
      unsub = col.onSnapshot(function(s){
        if(s.metadata && s.metadata.hasPendingWrites) return;
        var ch = mergeRemote(assemble(s.docs || []), false);
        ch.forEach(emit);
      }, function(){ unsub = null; });
    }catch(e){ unsub = null; }
  }).catch(function(e){
    syncState = 'offline';
    try{ console.warn('[EG] baza niedostępna — tryb lokalny', e && (e.code || e.message) || e); }catch(_){}
  });
  // gdy baza nie odpowiada: start na danych lokalnych; połączenie dokończy się w tle
  return withTimeout(boot, READY_TIMEOUT_MS, undefined).then(function(){
    if(syncState === 'connecting'){
      boot.then(function(){ Object.keys(mem).forEach(emit); });
    }
  });
})();

/* powrót do karty / okresowo: odśwież z bazy; przy ukryciu karty: zapisz od razu */
document.addEventListener('visibilitychange', function(){
  if(document.visibilityState === 'visible') refresh(); else flushNow();
});
window.addEventListener('pagehide', flushNow);
window.addEventListener('focus', function(){ refresh(); });
setInterval(function(){ if(document.visibilityState === 'visible' && !unsub) refresh(); }, REFRESH_MS);

/* ---------- EG.storage: synchroniczny zamiennik localStorage ---------- */
var storage = {
  getItem: function(key){ key = String(key); return Object.prototype.hasOwnProperty.call(mem,key) ? mem[key] : null; },
  setItem: function(key, value){
    key = String(key); value = String(value);
    if(mem[key] === value && Object.prototype.hasOwnProperty.call(mem,key)) return;
    mem[key] = value; lsSet(key, value);
    meta[key] = Math.max(Date.now(), (lastRemoteT[key]||0) + 1); saveMeta();
    markDirty(key);
    var mm = MAX_RE.exec(key); if(mm) setTimeout(function(){ markSeen(+mm[1], value); }, 0);
  },
  removeItem: function(key){
    key = String(key);
    if(!Object.prototype.hasOwnProperty.call(mem,key)) return;
    delete mem[key]; lsDel(key);
    meta[key] = Math.max(Date.now(), (lastRemoteT[key]||0) + 1); saveMeta();
    markDirty(key);
  },
  keys: function(){ return Object.keys(mem); }
};

/* ---------- głos ----------
 * 04.12.2026: głos claude.ai (capability tts) i synteza przeglądarki usunięte — jedynym źródłem dźwięku są nagrania
 * Kokoro (EG.audio, niżej). EG.stop() zatrzymuje odtwarzanie nagrania. */
function stop(){ try{ audio.stop(); }catch(e){} return Promise.resolve(); }

/* ---------- lektury ----------
 * Dwa tryby danych lektury:
 *  - rozdziały (dotychczas): manifest bez pola `batches` -> data/books/<num>/chapters/NN.json;
 *  - batche (kontrakt KONTRAKT-BATCHE 03.12.2026): manifest z `batches` -> batches/NNN.json; fragmenty tego samego
 *    rozdziału z kolejnych batchy są sklejane, rozdział zostaje jednostką czytania. Czytelne są tylko batche gotowe
 *    i ciągłe od pierwszego („front”: 1…f wszystkie ready).
 * Źródło: Worker eg-batches przez konektor claude.ai (capability `mcp`; strona artefaktu ma CSP blokującą fetch do obcych
 * hostów): narzędzia book_manifest {book}, book_batch {book, n, offset} (kawałki po 256 Ki znaków, sklejane tutaj),
 * book_progress {book, sentence_id}. claude.use("mcp") === null (brak konektora / poza claude.ai) albo odmowa zgody
 * -> tryb lokalny: pliki artefaktu data/books/<num>/… . Okres odświeżania w teście: localStorage „eg__poll_ms”. */
var MCP_SERVER = 'Education game batches';   // nazwa wyświetlana konektora (do potwierdzenia przy wdrożeniu)
var MCP_TOOLS = ['book_manifest', 'book_batch', 'book_progress', 'book_add', 'book_search', 'book_status', 'book_audio_meta', 'book_audio'];
/* reguła Marcina (03.12.2026): po skończeniu batcha k rusza k+2 = jeden batch zapasu: czytając batch k, potrzebne 1…k+1
   (start nowej książki: batche 1–3 zleca Worker). Musi być równe LOOKAHEAD w services/batches/wrangler.toml. */
var LOOKAHEAD = 3;                     // decyzja Marcina 03.12.2026 13:25 („dodawać agresywniej”): okno 1…k+3, start = batche 1–3
var START_BATCHES = 3;                 // start nowej książki (bootstrap Workera)
var HEARTBEAT_MS = 120000;             // przy czytaniu: book_progress także co ~2 min (Worker nic nie dubluje; nie zleca ponad okno)
var MCP_USE_MS = 10000;                // czekanie na claude.use("mcp") przy pojedynczym wywołaniu
var POLL_MS = 18000;                   // odświeżanie manifestu (U012: 15–20 s), gdy coś się przygotowuje albo czekamy na batch
var MAN_TTL_MS = 15000;                // ważność manifestu w pamięci
var PROGRESS_MIN_MS = 30000;           // ponowienie progress dla tego samego batcha najwcześniej po 30 s
/* ---- transport MCP ---- */
var mcpUse = null;                     // obietnica klienta (raz na sesję)
var mcpLastErr = null;                 // ostatni błąd transportu (brak połączenia z Workerem)
var mcpState = 'unknown';              // unknown | on (konektor odpowiada) | off (brak konektora / odmowa zgody)
function mcpClient(){
  if(mcpState === 'off') return Promise.resolve(null);
  if(!mcpUse) mcpUse = use('mcp').then(function(c){
    if(!c || typeof c.callTool !== 'function'){ mcpState = 'off'; return null; }
    return c;
  });
  return withTimeout(mcpUse, MCP_USE_MS, null);
}
function errCode(e){ return String(e && (e.code || e.name || e.message) || e || ''); }
function mcpErr(code, msg, details){ var e = new Error(msg || code); e.code = code; if(details !== undefined) e.details = details; return e; }
/* odmowa zgody / brak dostępu do konektora -> do końca sesji tryb lokalny (bez ponawiania okienek zgody) */
var DENY_RE = /denied|not_granted|permission|consent|forbidden|unauthori|not_connected|no_connector|unknown_server|not_declared/i;
function payloadOf(r){
  var p = r && typeof r === 'object' && 'payload' in r ? r.payload : r;
  if(typeof p === 'string'){ try{ p = JSON.parse(p); }catch(e){} }
  return p;
}
function mcpCall(tool, input){
  return mcpClient().then(function(c){
    if(!c) throw mcpErr('no_mcp', 'Brak konektora MCP');
    return Promise.resolve().then(function(){ return c.callTool(MCP_SERVER, tool, input); });
  }).then(function(r){
    var p = payloadOf(r);
    if(!p || typeof p !== 'object') throw mcpErr('bad_payload', tool + ': pusta odpowiedź');
    if(p.isError === true || (typeof p.error === 'string' && p.message != null)) throw mcpErr('tool_error', tool + ': ' + (p.error || 'błąd'), p);
    mcpState = 'on'; mcpLastErr = null;
    return p;
  }, function(e){
    var c = errCode(e);
    if(c === 'no_mcp') throw e;
    var det = e && e.result && (e.result.structuredContent || e.result);
    var code = c === 'tool_error' && det && det.error ? 'tool_error:' + det.error : c;
    if(c !== 'tool_error' && DENY_RE.test(c)) mcpState = 'off';
    if(c !== 'tool_error') mcpLastErr = {code: c, at: Date.now()};
    throw mcpErr(code, tool + ': ' + code, det);
  });
}
/* batch: kolejne kawałki (offset -> next_offset) sklejone w jeden tekst JSON; etag stały między kawałkami */
var MCP_MAX_CHUNKS = 400;
function mcpBatch(num, n, partial){
  var parts = [], etag = null, total = null;
  function step(off){
    var inp = {book: String(num), n: n, offset: off}; if(partial) inp.partial = true;
    return mcpCall('book_batch', inp).then(function(p){
      if(typeof p.chunk !== 'string') throw mcpErr('bad_chunk', 'book_batch: brak chunk');
      if(p.offset != null && +p.offset !== off) throw mcpErr('bad_chunk', 'book_batch: offset ' + p.offset + ' != ' + off);
      if(etag === null) etag = p.etag || ''; else if((p.etag || '') !== etag) throw mcpErr('batch_changed', 'book_batch: plik zmienił się w trakcie');
      if(p.total_chars != null) total = +p.total_chars;
      parts.push(p.chunk);
      if(p.next_offset == null){
        var txt = parts.join('');
        if(total != null && txt.length !== total) throw mcpErr('bad_chunk', 'book_batch: ' + txt.length + ' z ' + total + ' znaków');
        return JSON.parse(txt);
      }
      var nx = +p.next_offset;
      if(!(nx > off) || parts.length >= MCP_MAX_CHUNKS) throw mcpErr('bad_chunk', 'book_batch: next_offset ' + p.next_offset);
      return step(nx);
    });
  }
  return step(0);
}
/* zgodność z ekranami: niepusty = dalsze części przygotowuje Worker na żądanie (konektor odpowiada) */
function workerUrl(){ return mcpState === 'on' ? 'mcp:' + MCP_SERVER : ''; }
function pollMs(){ var v = parseInt(lsGet('eg__poll_ms'), 10); return isFinite(v) && v >= 500 ? v : POLL_MS; }

var cache = Object.create(null);
function fetchJSON(path){
  return fetch(path, {cache:'no-cache'}).then(function(r){
    if(!r.ok) throw new Error('HTTP ' + r.status + ' ' + path);
    return r.json();
  });
}
function getJSON(path){
  if(!cache[path]){
    cache[path] = fetchJSON(path);
    cache[path].catch(function(){ delete cache[path]; });   // błąd nie zostaje w pamięci podręcznej
  }
  return cache[path];
}
function pad2(n){ n = String(parseInt(n,10)); return n.length < 2 ? '0'+n : n; }
function pad3(n){ n = String(parseInt(n,10)); while(n.length < 3) n = '0' + n; return n; }
function sidOrd(id){ var m = /:c(\d+):s(\d+)$/.exec(String(id || '')); return m ? (+m[1]) * 100000 + (+m[2]) : -1; }

/* manifest: krótka pamięć (MAN_TTL_MS); fresh = zawsze z sieci. Z Workera, a gdy ten nie odpowiada — plik artefaktu. */
var manCache = Object.create(null);    // num -> {p, t}
function manifest(num, fresh){
  num = parseInt(num, 10);
  var c = manCache[num];
  if(c && !fresh && Date.now() - c.t < MAN_TTL_MS) return c.p;
  var local = 'data/books/' + num + '/manifest.json';
  var p = mcpCall('book_manifest', {book: String(num)}).then(function(r){
      var m = r.manifest;
      if(!m || typeof m !== 'object' || !Array.isArray(m.batches)) throw mcpErr('bad_manifest', 'book_manifest: brak batches');
      var wf = r.worker && Array.isArray(r.worker.failed) ? r.worker.failed.map(Number) : [];
      /* U012: stan z serwera niezależnie od tego, kto zlecił batch — status „processing” pojawia się w manifeście dopiero na
         starcie joba (kolejka GitHub + cache 15 s), więc dla batchy „pending” pytamy book_status (darmowe, nic nie zleca) */
      var pend = m.batches.some(function(b){ return b && b.status !== 'ready' && b.status !== 'processing'; });
      return (pend ? inflightOf(num) : Promise.resolve(null)).then(function(inf){
        var fl = {}; if(inf) Object.keys(inf).forEach(function(n){ fl[n] = 1; });
        var H = health[num];   // zlecenie z tej sesji (book_progress.requested) — zanim book_status je pokaże
        if(H && H.at && Date.now() - H.at < LOCAL_INFLIGHT_MS) (H.requested || []).forEach(function(n){ fl[+n] = 1; });
        try{ Object.defineProperty(m, '__inflight', {value: fl, enumerable: false}); Object.defineProperty(m, '__wfailed', {value: wf, enumerable: false}); }catch(e){}
        return probePartials(num, tag(m, 'worker'));
      });
    }).catch(function(e){
      /* książka bez manifestu na serwerze (nowa, przed startem pipeline'u): plik artefaktu tylko dla lektur z index.json */
      var nf = /manifest_not_found/.test(errCode(e)) || /manifest_not_found/.test(String(toolErrData(e).error || ''));
      return (nf ? localNums().then(function(h){ if(!h[num]) throw mcpErr('manifest_not_found', 'Brak manifestu'); }) : Promise.resolve())
        .then(function(){ return fetchJSON(local).then(function(m){ return tag(m, 'local'); }); });
    });
  var prev = c;
  manCache[num] = {p: p, t: Date.now()};
  p.then(function(m){ onManifest(num, m); }, function(){
    if(manCache[num] && manCache[num].p === p){ if(prev) manCache[num] = prev; else delete manCache[num]; }
  });
  return p;
}
/* ---- przeskok czytelnika (audio-from-en, 04.12.2026): plik częściowy batcha bez gotowego tekstu ----
   book_batch {partial:true} -> NNN.partial.json: okno zdań od miejsca czytelnika — najpierw SAM angielski
   (partial.en_only, pl = ""), po chwili z tłumaczeniem; znika, gdy pełny batch jest gotowy. Sprawdzane tylko dla batchy
   „processing” za frontem gotowych (najwyżej PARTIAL_MAX naraz, co PARTIAL_TTL_MS); brak pliku = nic nie zmienia. */
var PARTIAL_TTL_MS = 10000, PARTIAL_MISS_MS = 5000, PARTIAL_MAX = 2;   // brak pliku sprawdzany częściej (czekamy na niego)
var partials = Object.create(null);     // 'num|n' -> {t, p, doc}
function partialDoc(num, n){
  var k = num + '|' + n, c = partials[k];
  if(c && Date.now() - c.t < (c.doc ? PARTIAL_TTL_MS : PARTIAL_MISS_MS)) return c.p;
  var p = mcpBatch(num, n, true).then(function(d){
    if(!d || !Array.isArray(d.chapters) || !d.partial) return null;
    return d;
  }, function(e){
    var code = errCode(e) + ' ' + String(toolErrData(e).error || '');
    if(/batch_partial_not_found|unknown|invalid|bad_partial/.test(code)) return null;
    return c && c.doc !== undefined ? c.doc : null;        // sieć: zostaje poprzednia wersja
  }).then(function(d){ partials[k] = {t: Date.now(), p: Promise.resolve(d), doc: d}; return d; });
  partials[k] = {t: Date.now(), p: p, doc: c ? c.doc : undefined};
  return p;
}
function probePartials(num, m){
  var bi = batchInfo(m); if(!bi || m.__src !== 'worker') return Promise.resolve(m);
  var ns = bi.batches.filter(function(b){ return b.n > bi.front && b.status === 'processing'; })
                     .slice(0, PARTIAL_MAX).map(function(b){ return +b.n; });
  Object.keys(partials).forEach(function(k){      // pełny batch gotowy -> plik częściowy już niepotrzebny
    var x = k.split('|'); if(+x[0] === num && ns.indexOf(+x[1]) < 0) delete partials[k];
  });
  if(!ns.length) return Promise.resolve(m);
  return Promise.all(ns.map(function(n){ return partialDoc(num, n).then(function(d){ return [n, d]; }); })).then(function(r){
    var out = {};
    r.forEach(function(x){ if(x[1]) out[x[0]] = x[1]; });
    try{ Object.defineProperty(m, '__partials', {value: out, enumerable: false, configurable: true}); }catch(e){}
    return m;
  });
}
function partialSig(d){ return d ? (d.partial.en_only ? 'e' : 'p') + (d.partial.from_sid || '') + ':' + (+d.partial.sentences || 0) : ''; }

/* batche zlecone na serwerze, a jeszcze nie „processing” w manifeście: book_status.requests (dispatching|dispatched|retry,
   świeże). Wywołanie diagnostyczne, bezpłatne; jego błąd nie wyłącza konektora ani nie zmienia stanu połączenia. */
var STATUS_TTL_MS = 15000, INFLIGHT_MAX_MS = 30 * 60 * 1000, LOCAL_INFLIGHT_MS = 10 * 60 * 1000;
var stCache = Object.create(null), statusOff = false;
function inflightOf(num){
  if(statusOff) return Promise.resolve(null);
  var c = stCache[num]; if(c && Date.now() - c.t < STATUS_TTL_MS) return c.p;
  var st0 = mcpState, le0 = mcpLastErr;
  var p = mcpCall('book_status', {book: String(num)}).then(function(r){
    var now = Date.now(), out = {};
    (Array.isArray(r.requests) ? r.requests : []).forEach(function(q){
      var at = Date.parse(q && q.at);
      if(q && /^(dispatching|dispatched|retry)$/.test(String(q.status)) && isFinite(at) && now - at < INFLIGHT_MAX_MS && +q.n > 0) out[+q.n] = 1;
    });
    return out;
  }, function(e){
    var c0 = errCode(e);
    if(c0 !== 'no_mcp'){ mcpState = st0; mcpLastErr = le0; }
    if(/unknown_tool|tool_not_found|not_declared|denied|not_granted|permission|consent/i.test(c0)) statusOff = true;
    return null;
  });
  stCache[num] = {t: Date.now(), p: p};
  return p;
}
function localNums(){
  return getJSON('data/books/index.json').then(function(j){
    var h = {}; ((j && j.books) || (Array.isArray(j) ? j : [])).forEach(function(b){ if(b && +b.num > 0) h[+b.num] = 1; }); return h;
  }, function(){ return {}; });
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
  var all = 0, rd = 0; bs.forEach(function(b){ var s = +b.sentences || 0; all += s; if(b.status === 'ready') rd += s; });
  var total = +m.batches_total || bs.length;
  /* decyzja Marcina 03.12.2026: % = gotowe batche / wszystkie batche (skokowo, bez wag zdaniowych i postępu wewnątrz batcha) */
  var pct = total ? Math.round(nReady / total * 100) : 0;
  /* w przygotowaniu = „processing” w manifeście albo zlecony na serwerze (book_status / ta sesja), chyba że Worker uznał go za nieudany */
  var inf = m.__inflight || {}, wf = m.__wfailed || [];
  var prep = bs.filter(function(b){ return b.status === 'processing' || (b.status !== 'ready' && inf[b.n] && wf.indexOf(+b.n) < 0); });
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
/* numer batcha z danym zdaniem (0 = przed startem) */
function batchOfSid(bi, sid){
  var o = sidOrd(sid); if(o < 0) return 0;
  var k = 0;
  bi.batches.forEach(function(b){ if(sidOrd(b.first_sid) >= 0 && sidOrd(b.first_sid) <= o) k = b.n; });
  return k;
}
/* zwięzły stan lektury dla ekranów */
function summary(num, m){
  var bi = batchInfo(m);
  if(!bi) return {num: +num, batched: false};
  return { num: +num, batched: true, progress_pct: bi.pct, batches_ready: bi.ready, batches_total: bi.total,
           ready_through: bi.front, processing: bi.processing, processing_n: bi.processing_n, failed_n: bi.failed_n, complete: bi.complete,
           waiting: bi.batches.some(function(b){ return b.n <= Math.max(bi.front + LOOKAHEAD, START_BATCHES) && b.status !== 'ready'; }) };
}

/* batch: gotowe batche są niezmienne (dla danego text_hash) — pamięć na stałe */
function batchFile(num, n, m){
  var h = (m && (m.text_hash || (m.book && m.book.text_hash))) || '';
  var local = 'data/books/' + num + '/batches/' + pad3(n) + '.json';
  if(m && m.__src === 'worker'){
    var key = 'W|' + num + '|' + n + '|' + h;
    if(!cache[key]){
      cache[key] = mcpBatch(num, n);
      cache[key].catch(function(){ delete cache[key]; });
    }
    return cache[key];
  }
  return getJSON(local);
}

/* sklejenie fragmentów rozdziału n z kolejnych batchy (format pliku rozdziału) */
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
  out.complete = !!complete;            // false = dalsza część rozdziału w przygotowaniu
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
    var h = m.text_hash || (m.book && m.book.text_hash) || '';
    var key = num + '|' + n + '|' + last + '|' + h + '|' + (m.__src || '');
    if(!merged[key]){
      var ps = []; for(var b = x.a; b <= last; b++) ps.push(batchFile(num, b, m));
      merged[key] = Promise.all(ps).then(function(parts){ return mergeChapter(n, parts, m, x.z <= bi.front); });
      merged[key].catch(function(){ delete merged[key]; });
    }
    return merged[key];
  });
}

/* wpis lektury z listy uzupełniony o stan batchy: rozdział ready = da się czytać (choćby część), complete = cały */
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
  return out;
}
function decorate(bk){
  if(!bk || !(+bk.num > 0)) return Promise.resolve(bk);
  return manifest(bk.num).then(function(m){ var bi = batchInfo(m); return bi ? applyBatches(bk, m, bi) : bk; },
                               function(){ return bk; });
}
/* lektury znane tylko z Workera (prośba użytkownika, bez wpisu w index.json) */
var WBOOKS_KEY = 'eg_worker_books_v1';
function workerOnlyBooks(have){
  return mcpClient().then(function(c){ return c ? workerOnlyBooks2(have) : []; }, function(){ return []; });
}
function workerOnlyBooks2(have){
  var nums = [];
  try{ (JSON.parse(storage.getItem('eg_book_requests_v1') || '[]') || []).forEach(function(r){ if(r && +r.num > 0) nums.push(+r.num); }); }catch(e){}
  try{ (JSON.parse(storage.getItem(WBOOKS_KEY) || '[]') || []).forEach(function(n){ if(+n > 0) nums.push(+n); }); }catch(e){}
  nums = nums.filter(function(n, i){ return nums.indexOf(n) === i && !have[n]; });
  return Promise.all(nums.map(function(n){
    return manifest(n).then(function(m){
      var bi = batchInfo(m); if(!bi || m.__src !== 'worker') return null;
      var b = m.book || {};
      var known = []; try{ known = JSON.parse(storage.getItem(WBOOKS_KEY) || '[]') || []; }catch(e){}
      if(known.indexOf(n) < 0){ known.push(n); storage.setItem(WBOOKS_KEY, JSON.stringify(known)); }
      return applyBatches({ id: b.book_id || ('gutenberg:' + n), num: n, title: b.title || '', author: b.author || '', workerOnly: true }, m, bi);
    }, function(){ return null; });
  })).then(function(a){ return a.filter(Boolean); });
}

/* wyzwalanie kolejnych batchy: k = batch najdalej przeczytanego zdania; potrzebne 1…k+2.
   Wysyłka tylko, gdy któryś z nich jest „pending”, i najwyżej raz na zmianę k albo co PROGRESS_MIN_MS. */
var progSent = Object.create(null);    // num -> {k, t}
var progBusy = Object.create(null);
function progress(num, sid, force, reading){
  num = parseInt(num, 10);
  if(!(num > 0) || mcpState === 'off') return Promise.resolve({sent: false, reason: 'local'});
  if(progBusy[num]) return Promise.resolve({sent: false, reason: 'busy'});
  return manifest(num).then(function(m){
    var bi = batchInfo(m);
    if(!bi || m.__src !== 'worker') return {sent: false, reason: 'no-batches'};
    /* zgłaszane zdanie nie może leżeć dalej niż ostatni ciągły gotowy batch (front): stara pozycja z czasów pełnych
       rozdziałów (np. rozdz. 10) dawałaby duże k i serię płatnych batchy naraz */
    var k = batchOfSid(bi, sid);
    /* przeskok (audio-from-en): zdanie z gotowego batcha za frontem albo z okna pliku częściowego liczy się (Worker planuje
       wtedy k…k+3 bez dziur 1…k-1 — bezpiecznik kosztów po stronie Workera) */
    var jumpOk = k > bi.front && bi.batches.some(function(b){ return +b.n === k && (b.status === 'ready' || (m.__partials && m.__partials[k])); });
    if(k > bi.front && !jumpOk){
      /* zdanie spoza gotowego tekstu (stara pozycja, inne urządzenie) nie liczy się: zostaje ostatnie poprawne zgłoszenie */
      sid = validSid[num] || ''; k = batchOfSid(bi, sid);
      if(k > bi.front){ sid = ''; k = 0; }
    } else if(sid) validSid[num] = sid;
    var need = bi.batches.some(function(b){ return b.n <= Math.max(k + LOOKAHEAD, START_BATCHES) && b.status === 'pending'; });
    var last = progSent[num], now = Date.now();
    var H = health[num] || {};
    if(!force){
      if(!need){
        /* czytanie: zgłoszenie przy wejściu w nowy batch i co ~2 min (Worker zleca tylko brakujące z okna 1…k+3) */
        var beat = reading && k > 0 && (!last || last.k !== k || now - last.t >= HEARTBEAT_MS);
        if(!beat) return {sent: false, reason: 'not-needed', k: k};
      } else if(last && last.k === k && now - last.t < (H.limited ? LIMITED_BACKOFF_MS : PROGRESS_MIN_MS)) return {sent: false, reason: 'throttle', k: k};
    }
    progSent[num] = {k: k, t: now};
    progBusy[num] = true;
    return mcpCall('book_progress', {book: String(num), sentence_id: sid ? String(sid) : ''})
      .then(function(res){
              progBusy[num] = false;
              setHealth(num, {limited: res && res.limited || null, failed: res && res.failed && res.failed.length ? res.failed : null,
                              error: null, requested: (res && res.requested || []).concat(res && res.in_progress || []), usage: res && res.usage || null});
              manifest(num, true).catch(function(){}); return {sent: true, k: k, res: res}; },
            function(e){
              /* błąd narzędzia (np. limit) albo odmowa: czytanie działa dalej; ponowienie najwcześniej po PROGRESS_MIN_MS */
              progBusy[num] = false;
              var d = toolErrData(e);
              setHealth(num, {error: d.error || errCode(e), message: d.message || '', limited: d.limited || null});
              return {sent: false, reason: errCode(e), k: k};
            });
  }).catch(function(){ progBusy[num] = false; return {sent: false, reason: 'manifest'}; });
}
/* stan przygotowania lektury dla ekranów: {conn: on|off|unknown, limited, error, message, failed, at} */
var LIMITED_BACKOFF_MS = 10 * 60 * 1000;
var health = Object.create(null);
function setHealth(num, h){
  h.at = Date.now(); health[num] = h;
  watchers.slice().forEach(function(w){ if(w.num === num && w.health){ try{ w.health(getHealth(num)); }catch(e){} } });
}
function getHealth(num){
  num = parseInt(num, 10);
  var h = health[num] || {}, out = {conn: mcpState, connErr: mcpLastErr ? mcpLastErr.code : null};
  Object.keys(h).forEach(function(k){ out[k] = h[k]; });
  return out;
}
function readMax(num){ return storage.getItem('eg_read_max_' + num) || ''; }
/* Zdanie zgłaszane do Workera = najdalsze zdanie FAKTYCZNIE wyświetlone w tej sesji na tym urządzeniu (zapis eg_read_max_<num>
   przez ekran Czytania). Zapamiętana pozycja z bazy/innego urządzenia/starych pełnych rozdziałów nie liczy się — inaczej
   pozycja dalej niż gotowy tekst wywoływałaby kaskadę płatnych batchy (J8). Brak = przed startem (batche 1–3). */
var seenSid = Object.create(null);
var validSid = Object.create(null);   // ostatnie zgłoszenie leżące w gotowym tekście
function reportSid(num){ return seenSid[parseInt(num, 10)] || ''; }
function markSeen(num, sid){
  num = parseInt(num, 10); sid = String(sid || '');
  if(!(num > 0) || sidOrd(sid) < 0 || sidOrd(sid) <= sidOrd(seenSid[num])) return;
  seenSid[num] = sid; progress(num, sid, false, true);
}

/* nowa książka (faza 2): book_add sprawdza ją na serwerze (GITenberg, angielski, rozmiar) i zleca batche 1–3.
   Wynik: {ok:true, res} albo {ok:false, code, message}. Numer trafia do listy lektur z Workera. */
/* Kody błędów Workera, przy których NIE próbujemy drogi zapasowej (decyzja serwera jest ostateczna). */
var WORKER_FINAL_RE = /^(book_|bad_book$|source_unavailable$|rate_limited$|dispatch_failed$|not_configured$)/;
function addBook(num){
  num = parseInt(num, 10);
  if(!(num > 0)) return Promise.resolve({ok: false, code: 'bad_book', message: 'Niepoprawny numer książki.'});
  var st0 = mcpState;
  function okRes(res, via){
    var known = []; try{ known = JSON.parse(storage.getItem(WBOOKS_KEY) || '[]') || []; }catch(e){}
    if(known.indexOf(num) < 0){ known.push(num); storage.setItem(WBOOKS_KEY, JSON.stringify(known)); }
    delete manCache[num];
    setHealth(num, {limited: res && res.limited || null, error: null, requested: res && res.requested || []});
    return {ok: true, res: res, via: via};
  }
  function fail(e, tool){
    if(mcpState === 'off' && st0 !== 'off' && errCode(e) !== 'no_mcp') mcpState = st0;   // brak samego narzędzia ≠ brak konektora
    var d = toolErrData(e);
    lsSet('eg__last_mcp_err', JSON.stringify({tool: tool, book: num, code: errCode(e), error: d.error || null, message: d.message || null, at: new Date().toISOString()}));
    try{ console.warn('[EG] ' + tool + ' nieudane:', errCode(e), d.error || '', d.message || ''); }catch(_){}
    return d;
  }
  /* 03.12.2026: konektor w claude.ai wystawia tylko 4 narzędzia z chwili podłączenia (bez book_add) — dodawanie idzie
     wprost przez book_progress(null) (ta sama ścieżka na Workerze: walidacja + batche 1–3). book_add tylko na żądanie
     (EG.__useBookAdd = true), np. po odświeżeniu konektora. */
  if(!EG.__useBookAdd){
    return mcpCall('book_progress', {book: String(num), sentence_id: null}).then(function(res){ return okRes(res, 'book_progress'); }, function(e2){
      var d2 = fail(e2, 'book_progress');
      if(errCode(e2) === 'no_mcp') return {ok: false, code: 'no_mcp', message: 'Brak konektora'};
      var code = d2.error || errCode(e2);
      setHealth(num, {error: code, message: d2.message || '', limited: null});
      return {ok: false, code: code, message: d2.message || String(e2 && e2.message || e2)};
    });
  }
  return mcpCall('book_add', {book: String(num)}).then(function(res){ return okRes(res, 'book_add'); }, function(e){
    var d = fail(e, 'book_add');
    if(errCode(e) === 'no_mcp') return {ok: false, code: 'no_mcp', message: 'Brak konektora'};
    if(d.error && WORKER_FINAL_RE.test(String(d.error))){
      setHealth(num, {error: d.error, message: d.message || '', limited: null});
      return {ok: false, code: d.error, message: d.message || String(d.error)};
    }
    /* Droga zapasowa: konektor w claude.ai zna listę narzędzi z chwili podłączenia — gdy book_add jeszcze w niej nie ma
       (albo wywołanie nie doszło do Workera), book_progress z pustym zdaniem robi na Workerze to samo: walidacja książki
       + zlecenie batchy 1–3 (bootstrap). Blokada Workera chroni przed podwójnym zleceniem. */
    return mcpCall('book_progress', {book: String(num), sentence_id: null}).then(function(res){ return okRes(res, 'book_progress'); }, function(e2){
      var d2 = fail(e2, 'book_progress');
      var code = d2.error || errCode(e2);
      setHealth(num, {error: code, message: d2.message || '', limited: null});
      return {ok: false, code: code, message: d2.message || String(e2 && e2.message || e2)};
    });
  });
}
/* dane błędu narzędzia ({error, message}) z różnych kształtów odpowiedzi MCP */
function toolErrData(e){
  var d = e && e.details;
  if(d && d.structuredContent) d = d.structuredContent;
  if(d && !d.error && Array.isArray(d.content) && d.content[0] && typeof d.content[0].text === 'string'){
    try{ d = JSON.parse(d.content[0].text); }catch(x){}
  }
  return d && typeof d === 'object' ? d : {};
}
function searchBooks(q){
  var st0 = mcpState;
  return mcpCall('book_search', {query: String(q || '').slice(0, 120)}).then(function(r){
    return {ok: true, source: r.source, hits: Array.isArray(r.hits) ? r.hits : []};
  }, function(e){ if(mcpState === 'off' && st0 !== 'off' && errCode(e) !== 'no_mcp') mcpState = st0; return {ok: false, code: errCode(e), hits: []}; });
}

/* obserwacja stanu lektury przez ekrany: cb(summary) po każdej zmianie stanu batchy */
var watchers = [];                     // {num, cb}
var polls = Object.create(null);       // num -> {sig, timer}
function sigOf(m){
  var bi = batchInfo(m);
  var pw = m.__partials || {};
  return (m.batches || []).map(function(b){ return b.n + (b.status || '').charAt(0); }).join(',') + '|' + (bi ? bi.processing_n + '/' + bi.failed_n : '') + '|' + m.progress_pct + '|' + (m.text_hash || (m.book && m.book.text_hash) || '') +
         '|' + Object.keys(pw).map(function(n){ return n + partialSig(pw[n]); }).join(',');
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
    if(document.visibilityState === 'hidden'){ schedulePoll(num, m); return; }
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
document.addEventListener('visibilitychange', function(){
  if(document.visibilityState !== 'visible') return;
  var nums = []; watchers.forEach(function(w){ if(nums.indexOf(w.num) < 0) nums.push(w.num); });
  nums.forEach(function(n){ manifest(n, true).catch(function(){}); });
});
/* przesunięcie najdalej przeczytanego zdania (zapis eg_read_max_<num>) -> progress do Workera */
var MAX_RE = /^eg_read_max_(\d+)$/;

var books = {
  list: function(){
    return getJSON('data/books/index.json').then(function(j){ return (j && j.books) ? j.books : (Array.isArray(j) ? j : []); })
      .then(function(arr){
        var have = {}; arr.forEach(function(b){ if(b && +b.num > 0) have[+b.num] = 1; });
        return Promise.all([Promise.all(arr.map(decorate)), workerOnlyBooks(have)]);
      }).then(function(r){ return r[0].concat(r[1]); });
  },
  manifest: function(num, fresh){ return manifest(num, fresh); },
  health: getHealth,                     // stan: połączenie, limit dzienny, błąd zlecenia
  chapter: chapter,
  status: function(num, fresh){ return manifest(num, fresh).then(function(m){ return summary(num, m); }); },
  progress: function(num){ return progress(num, reportSid(num), false); },
  start: function(num){ return progress(num, reportSid(num), false); },
  seen: markSeen,                        // Czytanie: zdanie faktycznie wyświetlone   // otwarcie lektury (puste = batche 1–3)
  add: addBook,                          // nowa książka: walidacja na serwerze + batche 1–3
  search: searchBooks,                   // wyszukiwanie po stronie serwera (Gutendex / GITenberg)
  watch: watch,
  workerUrl: workerUrl,                  // zgodność: niepusty, gdy konektor MCP odpowiada
  remote: function(){ return mcpState; },
  mcp: {server: MCP_SERVER, tools: MCP_TOOLS.slice()}
};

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
    failed:  'Nagranie tego fragmentu nie powiodło się — zlecono je ponownie, spróbuj za kilka minut.'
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
  var audioOff = false;                     // narzędzia audio niezadeklarowane / odmowa — do końca sesji
  var listeners = [];

  function bookOf(req){
    var b = req && req.book != null ? parseInt(req.book, 10) : NaN;
    if(b > 0) return b;
    var sid = req && (req.sid || (req.sids && req.sids[0]) || (req.word && req.word.sid));
    var m = /^g(\d+):/.exec(String(sid || ''));
    return m ? +m[1] : 0;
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

  /* ---- transport MCP (błąd narzędzia audio nie wyłącza konektora dla danych lektury) ---- */
  function audioCall(tool, input){
    if(audioOff) return Promise.reject(mcpErr('audio_off', 'audio off'));
    var st0 = mcpState, le0 = mcpLastErr;
    return mcpCall(tool, input).catch(function(e){
      var c = errCode(e);
      if(c !== 'no_mcp'){ mcpState = st0; mcpLastErr = le0; }
      if(/unknown_tool|tool_not_found|not_declared|not_granted|denied|permission|consent/i.test(c)) audioOff = true;
      throw e;
    });
  }
  function notReady(e){
    var d = toolErrData(e);
    return /audio_not_ready/.test(errCode(e)) || /audio_not_ready/.test(String(d && (d.error || d.code) || '')) ||
           /audio_not_ready/.test(String(e && e.message || ''));
  }
  function b64ToU8(s){
    var bin = atob(String(s || '')), n = bin.length, u = new Uint8Array(n);
    for(var i = 0; i < n; i++) u[i] = bin.charCodeAt(i);
    return u;
  }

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
  function getMeta(book, n, force){
    var mk = book + '|' + n, c = metas[mk];
    if(!force && c && c.m && Date.now() - c.t < (c.m.partial ? PARTIAL_TTL_MS : META_TTL_MS)) return Promise.resolve(c);
    if(c && c.p) return c.p;
    var p = audioCall('book_audio_meta', {book: String(book), n: n}).then(function(r){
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
      return audioCall('book_audio', {book: String(book), n: n, from: off, to: to}).then(function(r){
        if(r.from != null && +r.from !== off) throw mcpErr('bad_chunk', 'book_audio: from ' + r.from + ' != ' + off);
        if(r.total != null && +r.total !== total) throw mcpErr('audio_changed', 'book_audio: total ' + r.total + ' != ' + total);
        var et = r.etag == null ? '' : String(r.etag);
        if(etags[M.V] == null) etags[M.V] = et;
        else if(etags[M.V] !== et){ var cm = metas[book + '|' + n]; if(cm && cm.V === M.V) delete metas[book + '|' + n]; delete etags[M.V]; throw mcpErr('audio_changed', 'book_audio: plik zmienił się'); }
        var u = b64ToU8(r.data_b64);
        if(!u.length) throw mcpErr('bad_chunk', 'book_audio: pusty kawałek');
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
  function ensureChunk(book, n, k, M, prio, gen, keep){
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
      if(u && keep) return idbSaveChunk(key, u, true).then(function(ok){ if(!ok) throw mcpErr('idb_failed', 'IndexedDB: zapis nieudany'); return u; });
      return new Promise(function(res, rej){
        queue.push({key: key, prio: prio, gen: gen, run: function(){ return fetchChunk(book, n, k, M); }, res: res, rej: rej});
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
    return batchList(book).then(function(list){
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
    return batchList(book).then(function(list){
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
  function resumePositions(){
    var cur = currentBook(), out = [];
    (storage.keys ? storage.keys() : []).forEach(function(k){
      var m = /^eg_read_pos_(\d+)$/.exec(k); if(!m) return;
      var sid = storage.getItem(k) || '';
      if(sidOrd(sid) < 0 || bookOf({sid: sid}) !== +m[1]) return;
      out.push({book: +m[1], sid: sid, t: +meta[k] || 0});
    });
    out.sort(function(a, b){ return (b.book === cur) - (a.book === cur) || b.t - a.t; });
    return out;
  }
  /* zgłoszenie pozycji tylko dla audio (throttling per książka; nowa pozycja = od razu) */
  function requestResume(book, sid, list){
    book = parseInt(book, 10); sid = String(sid || '');
    if(!(book > 0) || audioOff || mcpState === 'off') return Promise.resolve(null);
    var last = resumeReq[book], now = Date.now();
    if(last && last.sid === sid && now - last.t < RESUME_REQ_MS) return Promise.resolve(null);
    resumeReq[book] = {sid: sid, t: now};
    return mcpCall('book_progress', {book: String(book), sentence_id: sid || null, audio_only: true}).then(function(r){
      manifest(book, true).catch(function(){});
      return r;
    }, function(e){
      var c = errCode(e);
      if(c === 'no_mcp' || /^tool_error:/.test(c)) return null;     // decyzja Workera (np. zdanie spoza manifestu) — bez drogi zapasowej
      /* konektor bez audio_only: zwykły progress tylko, gdy nie zleci tekstu (koszt modelu) */
      return (list ? Promise.resolve(list) : batchList(book)).then(function(L){
        var k = batchOf(L, sid);
        var paid = L.some(function(b){ return b.n <= Math.max(k + LOOKAHEAD, START_BATCHES) && b.text === 'pending'; });
        if(!k || paid) return null;
        return mcpCall('book_progress', {book: String(book), sentence_id: sid}).catch(function(){ return null; });
      }).catch(function(){ return null; });
    });
  }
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
  var warmRun = null;
  function warmResume(){
    if(warmRun) return warmRun;
    var ps = resumePositions(), out = [];
    var p = ps.reduce(function(acc, x){
      return acc.then(function(){ return warmBook(x.book, x.sid).then(function(r){ out.push(r); }); });
    }, Promise.resolve()).then(function(){ warmRun = null; return out; }, function(){ warmRun = null; return out; });
    warmRun = p;
    return p;
  }

  /* ---- pobieranie całej książki do trybu offline (06.12.2026) ----
     downloadBook(book, onProgress) pobiera nagrania WSZYSTKICH gotowych batchów książki, batch po batchu (rozdziałami), do IndexedDB
     ze znacznikiem keep (nie wypierane przez LRU). Wznawianie: stan w IndexedDB meta „K|<book>” (batche ukończone) + kawałki już
     zapisane są pomijane — ponowne wywołanie po przerwaniu (sieć, zamknięcie karty) kontynuuje od miejsca przerwania.
     Limit: kawałki keep razem nie mogą przekroczyć IDB_MAX (300 MB) — wtedy {ok:false, code:'limit'} (nic nie wypieramy).
     onProgress({done, total, pct, batch, batchesDone, batchesTotal}) w bajtach nagrań. */
  var dlRuns = Object.create(null);         // book -> {p, cancel}
  function fmtMB(b){ return (b / 1048576).toFixed(b < 10485760 ? 1 : 0).replace('.', ','); }
  function dlLoad(book){
    return idbGet('meta', 'K|' + book).then(function(r){ return r && r.batches ? r : {book: book, batches: {}, at: 0}; });
  }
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
      return Promise.all([batchList(book).catch(function(){ return null; }), dlLoad(book)]);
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
          return dlLoad(book).then(function(rec){
            var metaP = ready.reduce(function(acc, b){
              return acc.then(function(arr){ return getMeta(book, b.n, true).then(function(M){ arr.push({n: b.n, M: M}); return arr; }); });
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
      return idbDel('meta', 'K|' + book).then(function(){ return {ok: true, book: book, removed: n}; });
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
        else if(audioOff || (mcpState === 'off' && !(bl && bl.src === 'idb'))) st = st || 'off';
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
    a.src = curUrl;
    var p;
    try{ p = a.play(); }catch(e){ p = Promise.reject(e); }
    if(p && p.then) p.then(function(){ if(cur && cur.seq === s){ cur.started = true; unlocked = true; } }, function(err){
      if(!cur || cur.seq !== s) return;
      var c = cur; cur = null; clearTimeout(wd);
      emit({id: c.id, state: 'error', reason: String(err && err.name || 'play')});
    });
    else cur.started = true;
    wd = setTimeout(function(){ finish(s, 'watchdog'); }, (r.dur + 4) * 1000);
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

  return {
    unlock: unlock, play: play, toggle: toggle, stop: stop, current: current, onState: onState,
    status: status, prepare: prepare, prefetch: prefetch, warmResume: warmResume, message: function(st){ return MSG[st] || ''; },
    downloadBook: downloadBook, cancelDownload: cancelDownload, bookStatus: bookStatus, removeBook: removeBook, usage: usage, limitBytes: IDB_MAX,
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
function setCurrentBook(num){ var v = parseInt(num,10); if(isFinite(v) && v > 0) storage.setItem(CUR_KEY, String(v)); }

/* ---------- rekordy kolekcji (eg_saved_v1): numer lektury i znaczenie użytkownika ----------
 * Pola rekordu: bookNum (numer lektury, np. 45) obok book (tytuł); userGloss (znaczenie wpisane
 * przez użytkownika) obok gloss (znaczenie słownikowe). Znaczenie użytkownika wygrywa. */
var SAVED_KEY = 'eg_saved_v1';
var titleToNum = Object.create(null);    // tytuł (małe litery) -> numer lektury, z data/books/index.json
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
/* migracja idempotentna: rekordom z tytułem lektury, a bez numeru, dopisuje bookNum (nic nie usuwa) */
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
/* ustawia (albo usuwa pustym tekstem) znaczenie użytkownika dla rekordu o kluczu key */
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
/* Przesunięcia numerów zdań po zmianie segmentacji w pipeline (02.12.2026: „MRS.” nie jest już osobnym zdaniem, wiersze
   cytowane w środku zdania dołączone do akapitu). rules: [rozdział, [[od starego numeru, przesunięcie], ...]].
   Stosowane raz, gdy manifest lektury zmieni text_hash ze starego (from) na nowy; stan zapisany w eg_ids_hash_<num>. */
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
var readyAll = ready.then(function(){ return withTimeout(migrateSaved().then(migrateIds), 4000, false); }).then(function(){});

var EG = {
  __core: true,
  version: '1.6',
  ready: readyAll,
  storage: storage,
  onStorage: onStorage,
  stop: stop, audio: audio,
  books: books, mapSid: mapSid,
  phrases: phraseFilter,
  nav: nav,
  screens: SCREENS.slice(),
  currentBook: currentBook, setCurrentBook: setCurrentBook,
  bookNum: bookNum, meaning: meaning, setUserGloss: setUserGloss, migrateSaved: migrateSaved,
  syncStatus: function(){ return syncState; },
  flush: flushNow,
  __clearListeners: function(){ clearListeners(); clearWatchers(); audio.__clear(); },
  __navImpl: null
};
window.EG = EG;
/* alias zgodności z makietą (dawne __appSpeak / __appTtsState usunięte razem z głosem claude.ai) */
window.__appStop = stop;
})();
