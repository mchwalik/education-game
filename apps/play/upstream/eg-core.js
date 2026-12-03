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

/* ---------- TTS (głos Claude) ---------- */
var ttsP = use('tts');
var ttsCbs = [], ttsHooked = false;
function hookTts(t){
  if(ttsHooked || !t || typeof t.onState !== 'function') return;
  ttsHooked = true;
  t.onState(function(e){ ttsCbs.slice().forEach(function(cb){ try{ cb(e); }catch(err){ var i = ttsCbs.indexOf(cb); if(i>=0) ttsCbs.splice(i,1); } }); });
}
ttsP.then(hookTts);
function speak(text, opts){
  return ttsP.then(function(t){
    if(!t) throw new Error('tts-unavailable');
    var o = {language: (opts && opts.language) || 'en'};
    if(opts && opts.rate) o.rate = opts.rate;
    if(opts && opts.voice) o.voice = opts.voice;
    return t.speak(String(text).slice(0,2000), o);
  });
}
function stop(){ return ttsP.then(function(t){ if(t) t.stop(); }); }
function ttsState(cb){ if(typeof cb !== 'function') return function(){}; ttsCbs.push(cb); ttsP.then(hookTts);
  return function(){ var i = ttsCbs.indexOf(cb); if(i>=0) ttsCbs.splice(i,1); }; }
function ttsAvailable(){ return ttsP.then(function(t){ return !!t; }); }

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
var MCP_TOOLS = ['book_manifest', 'book_batch', 'book_progress', 'book_add', 'book_search', 'book_status'];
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
function mcpBatch(num, n){
  var parts = [], etag = null, total = null;
  function step(off){
    return mcpCall('book_batch', {book: String(num), n: n, offset: off}).then(function(p){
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
        return tag(m, 'worker');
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
  return { batches: bs, front: front, chB: chB, total: total,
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
  out.complete = !!complete;            // false = dalsza część rozdziału w przygotowaniu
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
    var x = bi.chB[+c.n];
    return { n: +c.n, title: c.title || '', sentence_count: c.sentence_count,
             ready: !!(x && x.a <= bi.front), complete: !!(x && x.z <= bi.front) };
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
    if(k > bi.front){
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
  return (m.batches || []).map(function(b){ return b.n + (b.status || '').charAt(0); }).join(',') + '|' + (bi ? bi.processing_n + '/' + bi.failed_n : '') + '|' + m.progress_pct + '|' + (m.text_hash || (m.book && m.book.text_hash) || '');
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
  version: '1.5',
  ready: readyAll,
  storage: storage,
  onStorage: onStorage,
  speak: speak, stop: stop, ttsState: ttsState, ttsAvailable: ttsAvailable,
  books: books, mapSid: mapSid,
  nav: nav,
  screens: SCREENS.slice(),
  currentBook: currentBook, setCurrentBook: setCurrentBook,
  bookNum: bookNum, meaning: meaning, setUserGloss: setUserGloss, migrateSaved: migrateSaved,
  syncStatus: function(){ return syncState; },
  flush: flushNow,
  __clearListeners: function(){ clearListeners(); clearWatchers(); ttsCbs.length = 0; },
  __navImpl: null
};
window.EG = EG;
/* aliasy zgodności z makietą */
window.__appSpeak = speak;
window.__appStop = stop;
window.__appTtsState = function(cb){ ttsState(cb); };
})();
