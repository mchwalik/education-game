/* Uwagi głosowe do aplikacji (jak w makiecie „makiety z uwagami”): pływający przycisk 🎤 w ramce aplikacji.
   Uwaga = tekst (dyktowanie Claude albo mikrofon klawiatury) + kontekst ekranu (ekran, zakładka, nagłówki, widoczny tekst,
   przewinięcie) + zrzut widoku (html2canvas, upload do assets). Zapis w bazie artefaktu, kolekcja „uwagi”
   (status: nowa → zrobione / odrzucone / pytanie + answer). Moduł nie dotyka ekranów aplikacji. */
(function(){
'use strict';
var NAMES = {biblioteka:'Biblioteka', czytanie:'Czytanie', utrwalanie:'Utrwalanie', kolekcja:'Kolekcja'};
var CODES = {biblioteka:'BIB', czytanie:'CZY', utrwalanie:'UTR', kolekcja:'KOL'};
var frame = document.getElementById('frame');
var db = null, dict = null, assets = null, userId = null, items = [], pending = null, micOn = false;

var css = document.createElement('style');
css.textContent = [
'#fbFab{position:fixed;right:10px;bottom:calc(10px + env(safe-area-inset-bottom));z-index:40;width:44px;height:44px;border-radius:50%;border:0;padding:0;',
' background:#2f5d50;color:#fff;font-size:19px;box-shadow:0 3px 10px rgba(0,0,0,.25);cursor:pointer;opacity:.92;transition:top .15s ease,left .15s ease}',
'#fbFab:focus-visible{outline:3px solid #f0a64a;outline-offset:2px}',
'#fbFab .n{position:absolute;top:-4px;right:-4px;min-width:20px;height:20px;border-radius:10px;background:#f0a64a;color:#1b1610;font:700 11px/20px -apple-system,sans-serif;padding:0 5px}',
'#fbScrim{position:fixed;inset:0;background:rgba(0,0,0,.3);z-index:41;display:none}#fbScrim.on{display:block}',
/* arkusz przy GÓRNEJ krawędzi i wysokość z visualViewport: dół widoku bywa schowany pod paskiem aplikacji Claude / klawiaturą */
'.fbSheet{position:fixed;left:8px;right:8px;top:calc(8px + env(safe-area-inset-top));max-height:calc(var(--fbvh,100vh) - 16px);overflow:auto;z-index:42;background:#fdfcf8;color:#24211b;',
' border:1px solid #ddd6c8;border-radius:16px;padding:12px 14px 14px;',
' transform:translateY(calc(-100% - 30px));transition:transform .2s ease;box-shadow:0 10px 30px rgba(0,0,0,.2);font:15px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}',
'.fbSheet.open{transform:none}.fbSheet h2{margin:0;font-size:17px;flex:1;min-width:0}',
'.fbHead{display:flex;gap:8px;align-items:center;margin-bottom:8px}',
'@media (min-width:700px){.fbSheet{left:auto;right:14px;width:440px}}',
'.fbCtx{display:flex;gap:10px;align-items:flex-start;background:#f3efe6;border:1px solid #e3dccd;border-radius:10px;padding:8px;margin-bottom:10px}',
'.fbCtx img{width:64px;max-height:120px;object-fit:cover;object-position:top;border-radius:6px;border:1px solid #ddd6c8;background:#fff}',
'.fbCtx .t{font-size:13px;color:#5d574a;min-width:0}.fbCtx .t b{color:#24211b;display:block;font-size:14px}',
'.fbSheet textarea{width:100%;min-height:90px;resize:vertical;background:#fff;color:#24211b;border:1px solid #cfc7b6;border-radius:10px;padding:10px;font:16px/1.4 inherit}',
'.fbHint{font-size:12px;color:#5d574a;margin:6px 0 10px}#fbPartial{color:#5d574a;font-style:italic;font-size:13px;min-height:1em;margin-top:4px}',
'.fbRow{display:flex;gap:8px;justify-content:flex-end;align-items:center;flex-wrap:wrap}',
'.fbBtn{border:1px solid #cfc7b6;background:#fff;color:#24211b;border-radius:999px;min-height:44px;padding:0 16px;font:600 14px/1 inherit;cursor:pointer}',
'.fbBtn.acc{background:#2f5d50;border-color:#2f5d50;color:#fff}.fbBtn:disabled{opacity:.5}',
'.fbBtn.live{background:#c0453b;border-color:#c0453b;color:#fff}.fbBtn.link{border:0;background:none;color:#2f5d50;padding:0 6px;margin-right:auto}',
'#fbWarn{font-size:12px;color:#c0453b;margin-top:6px}#fbWarn:empty{display:none}',
'.fbItem{border:1px solid #e3dccd;border-radius:10px;padding:10px;margin-bottom:8px;background:#fff}',
'.fbItem .h{display:flex;justify-content:space-between;gap:8px;font-size:12px;color:#5d574a;margin-bottom:4px}.fbItem .h b{color:#2f5d50}',
'.fbItem .txt{white-space:pre-wrap}.fbItem .ans{margin-top:6px;padding:6px 8px;border-left:3px solid #2f5d50;font-size:13px;color:#5d574a;white-space:pre-wrap}',
'.fbSt{font-size:11px;padding:1px 6px;border-radius:8px;border:1px solid #cfc7b6}.fbSt.nowa{color:#a86a12;border-color:#a86a12}',
'.fbSt.zrobione{color:#2f7d4f;border-color:#2f7d4f}.fbSt.odrzucone,.fbSt.pytanie{color:#c0453b;border-color:#c0453b}',
'#fbToast{position:fixed;left:50%;bottom:calc(80px + env(safe-area-inset-bottom));transform:translateX(-50%);background:#2f5d50;color:#fff;padding:8px 14px;border-radius:20px;font:600 14px/1.2 -apple-system,sans-serif;z-index:45;display:none}'
].join('\n');
document.head.appendChild(css);

var wrap = document.createElement('div');
wrap.innerHTML =
 '<button id="fbFab" aria-label="Zgłoś uwagę do tego ekranu">🎤<span class="n" id="fbCnt" hidden>0</span></button>' +
 '<div id="fbScrim"></div>' +
 '<section class="fbSheet" id="fbNote" role="dialog" aria-label="Uwaga do ekranu">' +
 ' <div class="fbHead"><h2>Uwaga</h2><button class="fbBtn" id="fbCancel">Anuluj</button><button class="fbBtn acc" id="fbSend">Wyślij</button></div>' +
 ' <div class="fbCtx"><img id="fbShot" alt="" hidden><div class="t"><b id="fbCtxName">—</b><span id="fbCtxDetail"></span></div></div>' +
 ' <textarea id="fbTxt" placeholder="Powiedz albo wpisz, co chcesz zmienić na tym ekranie…"></textarea>' +
 ' <div id="fbPartial"></div>' +
 ' <div class="fbHint" id="fbHint">Na telefonie: stuknij w pole i użyj mikrofonu na klawiaturze.</div>' +
 ' <div class="fbRow"><button class="fbBtn link" id="fbListBtn">Moje uwagi</button>' +
 '  <button class="fbBtn" id="fbMic" hidden>🎤 Dyktuj</button></div>' +
 ' <div id="fbWarn"></div>' +
 '</section>' +
 '<section class="fbSheet" id="fbList" role="dialog" aria-label="Moje uwagi">' +
 ' <div class="fbHead"><h2>Wysłane uwagi</h2><button class="fbBtn" id="fbClose">Zamknij</button></div><div id="fbItems"></div>' +
 '</section><div id="fbToast" role="status"></div>';
while(wrap.firstChild) document.body.appendChild(wrap.firstChild);
function $(s){ return document.querySelector(s); }
/* ---------- miejsce przycisku: nie zasłaniać elementów sterujących ekranu ----------
   Ekrany są w iframe #frame (cały widok), FAB w dokumencie nadrzędnym. Po każdej zmianie (przewinięcie, rozmiar,
   zmiana DOM, nowy ekran) szukamy pozycji bez kolizji z widocznymi kontrolkami: od prawego dolnego rogu w górę
   prawą krawędzią, potem lewą. Gdy wolnego miejsca brak — pozycja o najmniejszym nachodzeniu. */
var CTRL = 'button,a[href],input,select,textarea,summary,label,[role="button"],[role="tab"],[role="link"],[role="checkbox"],[role="switch"],[tabindex]:not([tabindex="-1"])';
var FAB = 44, EDGE = 10, GAP = 6, STEP = 8;
function ctrlRects(){
  var out = [];
  try{
    var win = frame.contentWindow, doc = frame.contentDocument; if(!doc || !doc.body) return out;
    var fr = frame.getBoundingClientRect(), H = win.innerHeight, W = win.innerWidth;
    doc.querySelectorAll(CTRL).forEach(function(el){
      var r = el.getBoundingClientRect(); if(r.width < 1 || r.height < 1) return;
      if(r.bottom <= 0 || r.top >= H || r.right <= 0 || r.left >= W) return;
      var cs = win.getComputedStyle(el); if(cs.visibility === 'hidden' || cs.pointerEvents === 'none' || +cs.opacity === 0) return;
      out.push({l: r.left + fr.left, t: r.top + fr.top, r: r.right + fr.left, b: r.bottom + fr.top});
    });
  }catch(e){}
  return out;
}
function overlap(x, y, rs){
  var a = 0, x2 = x + FAB, y2 = y + FAB;
  rs.forEach(function(r){
    var w = Math.min(x2 + GAP, r.r) - Math.max(x - GAP, r.l), h = Math.min(y2 + GAP, r.b) - Math.max(y - GAP, r.t);
    if(w > 0 && h > 0) a += w * h;
  });
  return a;
}
function placeFab(){
  var fab = $('#fbFab'); if(!fab) return;
  var W = document.documentElement.clientWidth, H = window.visualViewport ? window.visualViewport.height : window.innerHeight;
  var rs = ctrlRects(), xs = [W - FAB - EDGE, EDGE], best = null, top = 60;
  for(var y = H - FAB - EDGE; y >= top && !(best && best.a === 0); y -= STEP){
    for(var i = 0; i < xs.length; i++){
      var a = overlap(xs[i], y, rs);
      if(!best || a < best.a) best = {x: xs[i], y: y, a: a};
      if(a === 0) break;
    }
  }
  if(!best) best = {x: xs[0], y: H - FAB - EDGE, a: 0};
  fab.style.right = 'auto'; fab.style.bottom = 'auto';
  fab.style.left = best.x + 'px'; fab.style.top = best.y + 'px';
  fab.dataset.overlap = Math.round(best.a);
}
var placeQ = false;
function schedulePlace(){ if(placeQ) return; placeQ = true; requestAnimationFrame(function(){ placeQ = false; placeFab(); }); }
var mo = null;
function hookFrame(){
  try{
    var win = frame.contentWindow, doc = frame.contentDocument; if(!doc) return;
    doc.addEventListener('scroll', schedulePlace, true); win.addEventListener('resize', schedulePlace);
    doc.addEventListener('transitionend', schedulePlace, true);
    if(mo) mo.disconnect();
    mo = new MutationObserver(schedulePlace);
    mo.observe(doc.documentElement, {subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'disabled', 'open']});
  }catch(e){}
  schedulePlace();
}
frame.addEventListener('load', hookFrame); hookFrame();
window.addEventListener('resize', schedulePlace); if(window.visualViewport) window.visualViewport.addEventListener('resize', schedulePlace);
setInterval(schedulePlace, 1000); /* zabezpieczenie: zmiany układu bez zdarzeń (np. fonty, animacje) */
/* widoczna wysokość (bez klawiatury i pasków) -> --fbvh */
function fitVV(){ var h = window.visualViewport ? window.visualViewport.height : window.innerHeight; document.documentElement.style.setProperty('--fbvh', Math.round(h) + 'px'); }
fitVV(); if(window.visualViewport) window.visualViewport.addEventListener('resize', fitVV); window.addEventListener('resize', fitVV);

/* ---------- kontekst ekranu ---------- */
function curScreen(){
  try{ var f = frame.contentWindow.location.pathname.split('/').pop().replace(/\.html$/, ''); if(NAMES[f]) return f; }catch(e){}
  return '';
}
function txt(el){ return (el && (el.innerText || el.textContent) || '').replace(/\s+/g, ' ').trim(); }
function visible(win, el){
  var r = el.getBoundingClientRect(); if(!r.width && !r.height) return false;
  var cs = win.getComputedStyle(el); if(cs.display === 'none' || cs.visibility === 'hidden') return false;
  return r.bottom > 0 && r.top < win.innerHeight;
}
function describe(){
  var f = curScreen(), out = {screen: CODES[f] || '???', file: f ? f + '.html' : '?', screenName: NAMES[f] || 'nieznany ekran', parts: []};
  try{
    var win = frame.contentWindow, doc = frame.contentDocument;
    doc.querySelectorAll('[role="tab"][aria-selected="true"], [aria-pressed="true"].tab, .tabs .on, .gtab.on, [data-g].on').forEach(function(el){
      if(el.closest('nav')) return; var t = txt(el); if(t && out.parts.indexOf(t) < 0) out.parts.push(t);
    });
    doc.querySelectorAll('dialog[open], [role="dialog"], [aria-modal="true"]').forEach(function(el){
      if(visible(win, el)){ var h = el.querySelector('h1,h2,h3,h4'); out.parts.push('okno: ' + (txt(h) || txt(el).slice(0, 60))); }
    });
    var heads = [];
    doc.querySelectorAll('h1,h2,h3').forEach(function(h){ if(visible(win, h)){ var t = txt(h); if(t && heads.indexOf(t) < 0) heads.push(t); } });
    out.headings = heads.slice(0, 6);
    out.scrollY = Math.round(win.scrollY || doc.documentElement.scrollTop || 0);
    out.viewport = win.innerWidth + '×' + win.innerHeight;
    var walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT, null), n, buf = [], len = 0, range = doc.createRange();
    while((n = walker.nextNode()) && len < 1200){
      var s = n.nodeValue.replace(/\s+/g, ' ').trim(); if(!s) continue;
      var pe = n.parentElement; if(!pe || /^(SCRIPT|STYLE|NOSCRIPT)$/.test(pe.tagName)) continue;
      range.selectNodeContents(n); var r = range.getBoundingClientRect();
      if(!r.height || r.bottom < 0 || r.top > win.innerHeight) continue;
      var cs = win.getComputedStyle(pe); if(cs.visibility === 'hidden' || cs.opacity === '0') continue;
      buf.push(s); len += s.length + 1;
    }
    out.visibleText = buf.join(' | ').slice(0, 1200);
    try{ out.book = window.EG && EG.currentBook ? String(EG.currentBook()) : ''; }catch(e){}
  }catch(e){ out.error = String(e); }
  return out;
}
function label(d){ return d.screenName + (d.parts && d.parts.length ? ' · ' + d.parts.join(' · ') : ''); }

/* ---------- zrzut widoku ---------- */
function loadH2C(win){
  return new Promise(function(res, rej){
    if(win.html2canvas) return res();
    var s = win.document.createElement('script'); s.src = '../h2c.js';
    s.onload = function(){ res(); }; s.onerror = function(){ rej(new Error('h2c')); };
    win.document.head.appendChild(s);
  });
}
function screenshot(){
  var win = frame.contentWindow, doc = frame.contentDocument;
  return loadH2C(win).then(function(){
    return win.html2canvas(doc.documentElement, {x: win.scrollX, y: win.scrollY, width: win.innerWidth, height: win.innerHeight,
      windowWidth: win.innerWidth, windowHeight: win.innerHeight, scale: Math.min(2, win.devicePixelRatio || 1), logging: false, useCORS: false});
  }).then(function(c){
    return new Promise(function(res){ c.toBlob(function(b){ res({blob: b, url: c.toDataURL('image/jpeg', .5)}); }, 'image/jpeg', .7); });
  });
}

/* ---------- arkusze ---------- */
function openSheet(id){ document.querySelectorAll('.fbSheet').forEach(function(s){ s.classList.remove('open'); }); $(id).classList.add('open'); $('#fbScrim').classList.add('on'); }
function closeSheets(){ document.querySelectorAll('.fbSheet').forEach(function(s){ s.classList.remove('open'); }); $('#fbScrim').classList.remove('on'); stopMic(); }
$('#fbScrim').onclick = closeSheets; $('#fbClose').onclick = closeSheets;
$('#fbCancel').onclick = function(){ pending = null; closeSheets(); };

$('#fbFab').onclick = function(){
  var d = describe();
  pending = {ctx: d, shot: null, shotP: null};
  $('#fbCtxName').textContent = d.screen + ' · ' + label(d);
  $('#fbCtxDetail').textContent = (d.headings && d.headings.length ? 'Widać: ' + d.headings.join(' / ') : '') + ' · przewinięcie ' + d.scrollY + ' px';
  $('#fbShot').hidden = true; $('#fbWarn').textContent = ''; $('#fbTxt').value = ''; $('#fbPartial').textContent = '';
  var p = pending;
  p.shotP = screenshot().then(function(s){ p.shot = s; $('#fbShot').src = s.url; $('#fbShot').hidden = false; return s; })
    .catch(function(e){ p.shotErr = 'h2c: ' + String(e && e.message || e).slice(0, 200); return null; });
  openSheet('#fbNote');
  setTimeout(function(){ if(dict && !micOn){ $('#fbMic').click(); } else if(!dict) $('#fbTxt').focus(); }, 250);
};

function stopMic(){ if(dict && micOn){ Promise.resolve(dict.stop()).catch(function(){}); } }
$('#fbMic').onclick = function(){
  if(!dict) return;
  if(micOn){ stopMic(); return; }
  Promise.resolve(dict.start()).catch(function(e){
    var r = String(e && (e.code || e.message) || e);
    if(r.indexOf('not_granted') >= 0){ $('#fbMic').hidden = true; $('#fbHint').textContent = 'Brak zgody na mikrofon — wpisz albo użyj mikrofonu klawiatury.'; }
  });
};

function nextNo(){ var m = 0; items.forEach(function(it){ if(it.no > m) m = it.no; }); return m + 1; }
$('#fbSend').onclick = function(){
  var text = $('#fbTxt').value.trim();
  if(!text){ $('#fbWarn').textContent = 'Uwaga jest pusta.'; return; }
  if(!pending) return;
  if(!db){ $('#fbWarn').textContent = 'Zapis niedostępny w tym widoku. Skopiuj tekst i wklej w czacie.'; return; }
  var p = pending, btn = $('#fbSend'); btn.disabled = true; $('#fbWarn').textContent = 'Zapisuję…'; stopMic();
  Promise.resolve(p.shotP).then(function(){
    if(!p.shot || !p.shot.blob){ if(!p.shotErr) p.shotErr = 'brak zrzutu'; return null; }
    if(!assets){ p.shotErr = 'assets niedostępne'; return null; }
    return assets.upload(p.shot.blob).catch(function(e){ p.shotErr = 'upload: ' + String(e && (e.code || e.message) || e).slice(0, 200); return null; });
  }).then(function(up){
    var no = nextNo(), id = 'U' + String(no).padStart(3, '0') + '-' + Date.now().toString(36);
    return db.collection('uwagi').doc(id).set({
      no: no, text: text, status: 'nowa', answer: '', app: 'aplikacja',
      screen: p.ctx.screen, file: p.ctx.file, screenName: p.ctx.screenName, state: (p.ctx.parts || []).join(' · '),
      headings: p.ctx.headings || [], scrollY: p.ctx.scrollY || 0, viewport: p.ctx.viewport || '', book: p.ctx.book || '',
      visibleText: p.ctx.visibleText || '', shotId: up ? up.id : '', shotErr: p.shotErr || '',
      createdAt: new Date().toISOString(), by: userId || ''
    });
  }).then(function(){
    pending = null; btn.disabled = false; $('#fbWarn').textContent = ''; closeSheets(); toast('Wysłano');
  }).catch(function(e){ btn.disabled = false; $('#fbWarn').textContent = 'Nie zapisano: ' + (e && e.message || e) + '. Tekst został w polu.'; });
};
function toast(m){ var t = $('#fbToast'); t.textContent = m; t.style.display = 'block'; setTimeout(function(){ t.style.display = 'none'; }, 1600); }

$('#fbListBtn').onclick = function(){ stopMic(); renderList(); openSheet('#fbList'); };
function renderList(){
  var box = $('#fbItems'); box.textContent = '';
  if(!items.length){ var p = document.createElement('p'); p.className = 'fbHint'; p.textContent = db ? 'Brak uwag.' : 'Lista niedostępna w tym widoku.'; box.appendChild(p); return; }
  items.slice().sort(function(a, b){ return b.no - a.no; }).forEach(function(it){
    var d = document.createElement('div'); d.className = 'fbItem';
    var h = document.createElement('div'); h.className = 'h';
    var l = document.createElement('span'); var b = document.createElement('b'); b.textContent = '#' + it.no + ' ' + (it.screen || '');
    l.appendChild(b); l.appendChild(document.createTextNode(' ' + (it.state || it.screenName || '')));
    var st = document.createElement('span'); st.className = 'fbSt ' + (it.status || 'nowa'); st.textContent = it.status || 'nowa';
    h.appendChild(l); h.appendChild(st); d.appendChild(h);
    var t = document.createElement('div'); t.className = 'txt'; t.textContent = it.text || ''; d.appendChild(t);
    if(it.answer){ var a = document.createElement('div'); a.className = 'ans'; a.textContent = 'Claude: ' + it.answer; d.appendChild(a); }
    box.appendChild(d);
  });
}
function setCount(){
  var open = items.filter(function(it){ return (it.status || 'nowa') === 'nowa' || it.status === 'pytanie'; }).length;
  var n = $('#fbCnt'); n.textContent = open; n.hidden = !open;
}

/* ---------- możliwości platformy ---------- */
if(window.claude && window.claude.use){
  window.claude.use('db').then(function(x){
    db = x; if(!db) return;
    db.collection('uwagi').onSnapshot(function(snap){
      items = []; (snap.docs || snap).forEach(function(doc){ var v = doc.data ? doc.data() : doc; if(v) items.push(v); });
      setCount(); if($('#fbList').classList.contains('open')) renderList();
    }, function(){});
  }).catch(function(){});
  window.claude.use('user').then(function(u){ if(u && u.id) return u.id().then(function(i){ userId = i; }); }).catch(function(){});
  window.claude.use('assets').then(function(a){ assets = a; }).catch(function(){});
  window.claude.use('dictation').then(function(d){
    dict = d; if(!dict) return;
    $('#fbMic').hidden = false; $('#fbHint').textContent = 'Mów — dyktowanie włącza się samo. „■ Stop” kończy, potem „Wyślij”.';
    dict.onPartial(function(e){ $('#fbPartial').textContent = e.text || ''; });
    dict.onFinal(function(e){ var ta = $('#fbTxt'), t = (e.text || '').trim(); if(t) ta.value = (ta.value ? ta.value.replace(/\s*$/, ' ') : '') + t; $('#fbPartial').textContent = ''; });
    dict.onState(function(e){ micOn = e.state === 'listening'; $('#fbMic').classList.toggle('live', micOn); $('#fbMic').textContent = micOn ? '■ Stop' : '🎤 Dyktuj'; });
  }).catch(function(){});
}
})();
