/* Education game (Play) — voice.js: opcjonalny „głos wysokiej jakości” offline (Kokoro-82M, @eg/tts).
 * Ładowany przez index.html PO eg-core.js (okno główne; ekrany w ramce widzą go jako EG.voice).
 *
 *  - Pakiet głosu NIE jest w precache service workera: pobiera go dopiero przycisk na ekranie Kolekcja
 *    (EG.voice.download) do Cache Storage `eg-tts-assets` — z paskiem postępu, anulowaniem i usuwaniem.
 *  - Lista plików (MANIFEST) jest wpisywana przez build (scripts/voice-build.mjs): model ONNX q8, tokenizer i głos
 *    af_heart z Hugging Face (przypięta rewizja), worker, ONNX Runtime (wasm) i słowniki misaki z tej samej domeny.
 *  - Synteza w Web Workerze (dist/voice/kokoro-worker.js uruchamiany z adresu blob: z cache — działa offline bez SW),
 *    WASM q8, 1 wątek (jedyna zmierzona konfiguracja — docs/pomiary/tts-lab); odtwarzanie przez Web Audio.
 *  - Zapas: eg-core.js woła EG.voice.speak tylko, gdy głos jest pobrany i włączony; każdy błąd, brak workera/WASM,
 *    przekroczenie czasu (DEADLINE_MS) lub zbyt wolne generowanie → odsłuch głosem systemowym (speechSynthesis). */
(function(){
'use strict';
var EG = window.EG;
if (!EG || EG.voice) return;

/* testy (Playwright) mogą podstawić własną listę plików przez window.__EG_VOICE_MANIFEST__ */
var MANIFEST = window.__EG_VOICE_MANIFEST__ || /*VOICE_MANIFEST*/null/*END_VOICE_MANIFEST*/;
var CACHE = 'eg-tts-assets';
var FLAG = 'eg__voice_hq';            // wersja pobranego pakietu (= MANIFEST.version), gdy kompletny
var USE = 'eg__voice_hq_use';         // '0' = użytkownik wyłączył głos wysokiej jakości (domyślnie włączony)
var DEADLINE_MS = 8000;               // ile czekamy na początek nagrania, zanim zagra głos systemowy
var SLOW_STRIKES = 3;                 // tyle spóźnień z rzędu (przy gotowym silniku) = „za wolno” do końca sesji
var MEM_ITEMS = 40;
var UPDATE_AUTO_BYTES = 8 * 1048576;  // po aktualizacji aplikacji: brakujące pliki do tej wielkości pobieramy automatycznie                   // ostatnie nagrania w pamięci (powtórny odsłuch bez generowania)

function lsGet(k){ try{ return localStorage.getItem(k); }catch(e){ return null; } }
function lsSet(k, v){ try{ localStorage.setItem(k, v); }catch(e){} }
function lsDel(k){ try{ localStorage.removeItem(k); }catch(e){} }
function absKey(k){ return /^https?:\/\//.test(k) ? k : location.origin + k; }
function err(code, msg){ var e = new Error(msg || code); e.code = code; return e; }

var state = {
  status: 'none',        // none | checking | downloading | installed | error | unsupported
  loaded: 0, total: MANIFEST ? MANIFEST.total : 0, missing: MANIFEST ? MANIFEST.total : 0,
  error: null,           // komunikat po polsku (pobieranie / silnik)
  engine: 'idle',        // idle | loading | ready | failed | too-slow
  backend: null, lastRtf: null, fallbackReason: null
};
var subs = [];
function emit(){ subs.slice().forEach(function(cb){ try{ cb(state); }catch(e){} }); }
function set(p){ Object.keys(p).forEach(function(k){ state[k] = p[k]; }); emit(); }
function subscribe(cb){ if(typeof cb !== 'function') return function(){}; subs.push(cb); try{ cb(state); }catch(e){}
  return function(){ var i = subs.indexOf(cb); if(i >= 0) subs.splice(i, 1); }; }

function supported(){
  try{
    return !!(MANIFEST && window.isSecureContext !== false && window.caches && window.Worker && window.WebAssembly &&
      window.ReadableStream && window.TransformStream && (window.AudioContext || window.webkitAudioContext));
  }catch(e){ return false; }
}

/* ---------- stan pakietu w Cache Storage ---------- */
function openCache(){ return caches.open(CACHE); }
function check(){
  if(!supported()){ set({status: 'unsupported'}); return Promise.resolve(false); }
  if(state.status === 'downloading') return Promise.resolve(false);
  set({status: 'checking'});
  return openCache().then(function(c){
    return Promise.all(MANIFEST.files.map(function(f){ return c.match(absKey(f.key)).then(function(r){ return !!r; }); }));
  }).then(function(have){
    var ok = have.every(Boolean) && lsGet(FLAG) === MANIFEST.version;
    var present = MANIFEST.files.reduce(function(a, f, i){ return a + (have[i] ? f.size : 0); }, 0);
    set({status: ok ? 'installed' : 'none', loaded: ok ? MANIFEST.total : 0, missing: MANIFEST.total - present});
    /* aktualizacja aplikacji zmieniła kilka małych plików (np. worker) — dociągamy je sami, bez pytania */
    if(!ok && present > 0 && lsGet(FLAG) && MANIFEST.total - present <= UPDATE_AUTO_BYTES && navigator.onLine !== false)
      download().catch(function(){});
    return ok;
  }).catch(function(){ set({status: 'none'}); return false; });
}
/* usuwa z cache pliki spoza bieżącej listy (stare wersje po aktualizacji) */
function prune(c){
  var want = {}; MANIFEST.files.forEach(function(f){ want[absKey(f.key)] = 1; });
  return c.keys().then(function(ks){ return Promise.all(ks.filter(function(r){ return !want[r.url]; }).map(function(r){ return c.delete(r); })); });
}

/* ---------- pobieranie (na żądanie) ---------- */
var dl = null;   // {abort, promise}
function counter(onBytes){
  return new TransformStream({ transform: function(chunk, ctl){ onBytes(chunk.byteLength); ctl.enqueue(chunk); } });
}
/* strumień pliku: jeden adres albo kolejne części (pliki > 25 MiB z tej samej domeny, zob. voice-build.mjs) */
function fileStream(f, signal){
  var urls = f.parts || [f.url];
  var i = 0, reader = null;
  return new ReadableStream({
    pull: function(ctl){
      function next(){
        if(!reader){
          if(i >= urls.length){ ctl.close(); return; }
          return fetch(urls[i++], {signal: signal, credentials: 'omit'}).then(function(r){
            if(!r.ok || !r.body) throw err('http', 'HTTP ' + r.status);
            reader = r.body.getReader(); return next();
          });
        }
        return reader.read().then(function(x){
          if(x.done){ reader = null; return next(); }
          ctl.enqueue(x.value);
        });
      }
      return next();
    },
    cancel: function(){ try{ if(reader) reader.cancel(); }catch(e){} }
  });
}
function freeSpaceOk(need){
  try{
    if(!navigator.storage || !navigator.storage.estimate) return Promise.resolve(true);
    return navigator.storage.estimate().then(function(e){
      return !(e && e.quota && (e.quota - (e.usage || 0)) < need * 1.1);
    }, function(){ return true; });
  }catch(e){ return Promise.resolve(true); }
}
function download(){
  if(!supported()) return Promise.reject(err('unsupported', 'Ta przeglądarka nie obsługuje głosu wysokiej jakości.'));
  if(dl) return dl.promise;
  var ac = new AbortController();
  var loaded = 0;
  set({status: 'downloading', loaded: 0, error: null});
  try{ if(navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function(){}); }catch(e){}
  var p = freeSpaceOk(MANIFEST.total).then(function(ok){
    if(!ok) throw err('quota', 'Za mało miejsca w telefonie (potrzeba ok. ' + Math.round(MANIFEST.total / 1048576) + ' MB).');
    return openCache();
  }).then(function(c){
    var seq = Promise.resolve();
    MANIFEST.files.forEach(function(f){
      seq = seq.then(function(){
        if(ac.signal.aborted) throw err('aborted');
        var key = absKey(f.key);
        return c.match(key).then(function(hit){
          if(hit){ loaded += f.size; set({loaded: loaded}); return; }      // wznowienie: plik już jest
          var got = 0;
          var body = fileStream(f, ac.signal).pipeThrough(counter(function(n){ got += n; set({loaded: loaded + got}); }));
          var res = new Response(body, {headers: {'content-type': f.type || 'application/octet-stream', 'content-length': String(f.size)}});
          return c.put(key, res).then(function(){
            if(got !== f.size){ return c.delete(key).then(function(){ throw err('size', 'Niepełny plik ' + f.name + ' (' + got + ' z ' + f.size + ' B).'); }); }
            loaded += f.size; set({loaded: loaded});
          });
        });
      });
    });
    return seq.then(function(){ return prune(c).catch(function(){}); });
  }).then(function(){
    lsSet(FLAG, MANIFEST.version);
    dl = null;
    set({status: 'installed', loaded: MANIFEST.total, missing: 0, engine: state.engine === 'failed' ? 'idle' : state.engine});
    return true;
  }, function(e){
    dl = null;
    var aborted = ac.signal.aborted || (e && (e.code === 'aborted' || e.name === 'AbortError'));
    var msg = aborted ? null : (e && e.code === 'quota' ? e.message : 'Nie udało się pobrać głosu' + (navigator.onLine === false ? ' — brak internetu.' : ' (' + ((e && e.message) || 'błąd') + '). Spróbuj ponownie.'));
    set({status: aborted ? 'none' : 'error', error: msg});
    if(aborted) return false;
    throw e;
  });
  dl = {abort: function(){ ac.abort(); }, promise: p};
  return p;
}
function cancel(){ if(dl) dl.abort(); }
function remove(){
  cancel(); dispose(); mem.clear(); lsDel(FLAG);
  return (window.caches ? caches.delete(CACHE) : Promise.resolve(true)).catch(function(){}).then(function(){
    set({status: supported() ? 'none' : 'unsupported', loaded: 0, missing: MANIFEST ? MANIFEST.total : 0, error: null, engine: 'idle', fallbackReason: null, lastRtf: null});
  });
}
function enabled(){ return lsGet(USE) !== '0'; }
function setEnabled(on){ if(on) lsDel(USE); else lsSet(USE, '0'); emit(); }

/* ---------- silnik w Web Workerze ---------- */
var worker = null, workerUrl = null, rpcSeq = 0, pending = {}, initP = null;
function engineCfg(){
  return {
    modelId: MANIFEST.modelId, modelHost: MANIFEST.modelHost, voice: MANIFEST.voice, speed: 1,
    backend: 'wasm', dtype: MANIFEST.dtype, numThreads: 1, confidenceThreshold: 0.7,
    misakiDataUrl: location.origin + MANIFEST.misakiPath, pronunciations: {}, cacheMaxBytes: 0, lexiconVersion: '0',
    ortMjs: location.origin + MANIFEST.ortMjs, ortWasm: location.origin + MANIFEST.ortWasm,
    keyMap: keyMap()
  };
}
/* adres bez wersji (tak pyta silnik, np. …/voice/misaki/tagger.json) → klucz w cache (…?v=<skrót treści>) */
function keyMap(){
  var m = {};
  MANIFEST.files.forEach(function(f){ if(f.key.charAt(0) === '/') m[location.origin + f.key.split('?')[0]] = location.origin + f.key; });
  return m;
}
function rpc(msg){
  return new Promise(function(res, rej){
    var id = ++rpcSeq; pending[id] = {res: res, rej: rej}; msg.id = id;
    worker.postMessage(msg);
  });
}
function failAll(e){ Object.keys(pending).forEach(function(id){ pending[id].rej(e); }); pending = {}; }
function dispose(){
  initP = null; queue = null; busy = false;
  if(worker){ try{ worker.terminate(); }catch(e){} worker = null; }
  if(workerUrl){ try{ URL.revokeObjectURL(workerUrl); }catch(e){} workerUrl = null; }
  failAll(err('disposed'));
}
function ensureEngine(){
  if(initP) return initP;
  set({engine: 'loading', error: null});
  initP = openCache().then(function(c){ return c.match(absKey(MANIFEST.worker)); }).then(function(r){
    if(!r) throw err('missing', 'Brak pliku silnika głosu — pobierz głos ponownie.');
    return r.blob();
  }).then(function(b){
    workerUrl = URL.createObjectURL(new Blob([b], {type: 'text/javascript'}));
    worker = new Worker(workerUrl, {type: 'module', name: 'eg-voice'});
    worker.onmessage = function(ev){
      var m = ev.data || {}; if(m.type === 'progress') return;
      var p = pending[m.id]; if(!p) return; delete pending[m.id];
      if(m.type === 'error') p.rej(err('engine', m.message)); else p.res(m);
    };
    worker.onerror = function(ev){ failAll(err('engine', (ev && ev.message) || 'błąd workera')); };
    return rpc({type: 'init', cfg: engineCfg()});
  }).then(function(m){
    set({engine: 'ready', backend: m.info ? m.info.backend + '/' + m.info.dtype : null});
    return true;
  }, function(e){
    dispose();
    set({engine: 'failed', fallbackReason: 'engine-failed', error: 'Głos wysokiej jakości nie uruchomił się na tym telefonie (' + ((e && e.message) || 'błąd').slice(0, 140) + '). Odsłuch używa głosu systemowego.'});
    throw e;
  });
  return initP;
}

/* kolejka syntez: jedna naraz; czekające zastępuje najnowsze żądanie (stare tapnięcia nie blokują) */
var mem = new Map(), busy = false, queue = null;
function remember(text, r){ mem.delete(text); mem.set(text, r); while(mem.size > MEM_ITEMS) mem.delete(mem.keys().next().value); }
function synth(text){
  var hit = mem.get(text);
  if(hit){ remember(text, hit); return Promise.resolve(hit); }
  return new Promise(function(res, rej){
    if(queue) queue.rej(err('superseded'));
    queue = {text: text, res: res, rej: rej};
    pump();
  });
}
function pump(){
  if(busy || !queue) return;
  var job = queue; queue = null; busy = true;
  ensureEngine().then(function(){
    var again = mem.get(job.text); if(again) return again;
    return rpc({type: 'synth', req: {input: {text: job.text}, voice: MANIFEST.voice, speed: 1}}).then(function(m){
      var r = m.result; remember(job.text, r);
      if(r.stats && r.stats.rtf) set({lastRtf: Math.round(r.stats.rtf * 100) / 100});
      return r;
    });
  }).then(function(r){ busy = false; job.res(r); pump(); }, function(e){ busy = false; job.rej(e); pump(); });
}

/* ---------- odtwarzanie (Web Audio w oknie głównym) ---------- */
var actx = null, playing = null, speakSeq = 0, strikes = 0;
function audioCtx(){
  if(!actx){ var A = window.AudioContext || window.webkitAudioContext; actx = new A(); }
  if(actx.state === 'suspended'){ try{ actx.resume(); }catch(e){} }
  return actx;
}
function play(r, seq){
  return new Promise(function(res){
    if(seq !== speakSeq) return res();
    var ctx = audioCtx();
    var pcm = r.pcm, n = pcm.length;
    var buf = ctx.createBuffer(1, Math.max(1, n), r.sampleRate || 24000), ch = buf.getChannelData(0);
    for(var i = 0; i < n; i++) ch[i] = pcm[i] / 32768;
    var src = ctx.createBufferSource(); src.buffer = buf; src.connect(ctx.destination);
    playing = {src: src, done: res};
    src.onended = function(){ if(playing && playing.src === src) playing = null; res(); };
    src.start();
  });
}
function stopPlay(){
  if(playing){ var p = playing; playing = null; try{ p.src.onended = null; p.src.stop(); }catch(e){} p.done(); }
}
/* aktywny = pobrany, włączony, silnik nie zawiódł w tej sesji */
function active(){
  return supported() && state.status === 'installed' && enabled() && state.engine !== 'failed' && state.engine !== 'too-slow';
}
/* odsłuch: resolve po zakończeniu (albo po stop()); reject → eg-core gra głosem systemowym */
function speak(text, opts){
  text = String(text || '').trim().slice(0, 2000);
  if(!text) return Promise.resolve();
  if(!active()) return Promise.reject(err('inactive'));
  stopPlay();
  var seq = ++speakSeq;
  try{ audioCtx(); }catch(e){ return Promise.reject(err('audio', 'Web Audio niedostępne')); }
  var deadline = (opts && opts.deadlineMs) || DEADLINE_MS;
  var wasReady = state.engine === 'ready';
  return new Promise(function(res, rej){
    var done = false;
    var t = setTimeout(function(){
      if(done) return; done = true;
      if(wasReady && ++strikes >= SLOW_STRIKES) set({engine: 'too-slow', fallbackReason: 'too-slow'});
      rej(err('deadline', 'Głos wysokiej jakości nie zdążył (' + deadline + ' ms)'));   // synteza kończy się w tle → cache
    }, deadline);
    synth(text).then(function(r){
      if(done) return; done = true; clearTimeout(t); strikes = 0;
      if(seq !== speakSeq) return res();
      play(r, seq).then(res);
    }, function(e){
      if(done) return; done = true; clearTimeout(t);
      if(e && e.code === 'superseded') return res();
      rej(e);
    });
  });
}
function stop(){ speakSeq++; stopPlay(); }

EG.voice = {
  manifest: MANIFEST,
  totalBytes: MANIFEST ? MANIFEST.total : 0,
  get state(){ return state; },
  supported: supported, subscribe: subscribe, check: check,
  download: download, cancel: cancel, remove: remove,
  enabled: enabled, setEnabled: setEnabled, active: active,
  warmup: function(){ return active() ? ensureEngine().catch(function(){}) : Promise.resolve(); },
  speak: speak, stop: stop,
  __reset: function(){ dispose(); mem.clear(); strikes = 0; set({engine: 'idle', fallbackReason: null, error: null}); }
};
check();
})();
