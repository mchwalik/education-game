/* Education game — eg-offline-ui.js: przycisk „Pobierz całą książkę do trybu offline” na kartach Biblioteki artefaktu.
 * Ładowany przez index.html (ramka aplikacji); wywoływany po załadowaniu ekranu Biblioteka: EGOfflineUI.mount(doc, win).
 * Nie zmienia pliku screens/biblioteka.html — dokłada blok do każdej karty `article.card[data-card=<num>]` w #lib i
 * odświeża go po każdym renderze listy (MutationObserver). Logika pobierania: EG.audio.downloadBook / bookStatus / removeBook
 * (eg-core.js): pobieranie batch po batchu z paskiem postępu, wznawianie po przerwaniu, książki zostają na stałe (znacznik
 * keep), limit pamięci offline 300 MB. Uwaga: artefakt działa wewnątrz claude.ai, więc offline jest tu tylko nagranie
 * (tekst i konektor wymagają sieci claude.ai); pełny tryb samolotowy daje aplikacja instalowana (APK). */
(function(){
'use strict';
var DL = {};          // book -> {done,total,pct,batchesDone,batchesTotal} w trakcie pobierania
var ST = {};          // book -> bookStatus
var MSGS = {};        // book -> ostatni komunikat (błąd / wstrzymanie)
function fmtMB(b){ b = +b || 0; return (b / 1048576).toFixed(b < 10485760 ? 1 : 0).replace('.', ','); }
function czesci(n){ var m10 = n % 10, m100 = n % 100; if(n === 1) return 'część'; if(m10 >= 2 && m10 <= 4 && !(m100 >= 12 && m100 <= 14)) return 'części'; return 'części'; }
function esc(s){ return String(s == null ? '' : s).replace(/[&<>"]/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]; }); }

function mount(doc, win){
  var EG = (win && win.EG) || window.EG; if(!EG || !EG.audio || !EG.audio.downloadBook) return;
  var A = EG.audio;
  if(!doc.getElementById('egOffCss')){
    var st = doc.createElement('style'); st.id = 'egOffCss';
    st.textContent =
      '.eg-offbox{margin-top:10px;padding-top:10px;border-top:1px dashed var(--line,#e2ddd1);font-size:13.5px;color:var(--ink2,#5d574a);display:flex;flex-wrap:wrap;gap:8px;align-items:center}'
    + '.eg-offbox .eg-t{flex:1 1 200px}.eg-offbox .eg-ok{color:#2f7a4f;font-weight:600}.eg-offbox .eg-err{color:#8a3b1a;flex-basis:100%}'
    + '.eg-offbox progress{flex:1 1 100%;width:100%;height:10px;accent-color:var(--accent,#2f5d50)}'
    + '.eg-btn{min-height:40px;padding:0 14px;border-radius:12px;border:1px solid var(--line,#e2ddd1);background:var(--card,#fffdf8);color:var(--ink,#1d1b16);font:600 14px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;cursor:pointer}'
    + '.eg-btn.primary{background:var(--accent,#2f5d50);border-color:var(--accent,#2f5d50);color:#fff}';
    doc.head.appendChild(st);
  }
  function html(num){
    var d = DL[num], s = ST[num], m = MSGS[num];
    if(d){
      return '<span class="eg-t" role="status">Pobieram nagrania do trybu offline… ' + d.pct + '% (' + fmtMB(d.done) + ' z ' + fmtMB(d.total) + ' MB, część ' + Math.min(d.batchesDone + 1, d.batchesTotal) + ' z ' + d.batchesTotal + ')</span>'
        + '<button class="eg-btn" data-egcancel="' + num + '">Wstrzymaj</button><progress max="100" value="' + d.pct + '"></progress>';
    }
    if(!s || !s.known) return m ? '<span class="eg-t eg-err">' + esc(m) + '</span>' : '';
    if(!s.total) return '';                                    // brak gotowych nagrań — nic do pobrania
    var out = '';
    if(s.complete) out += '<span class="eg-t"><span class="eg-ok">Offline: cała książka</span> (' + s.have + ' ' + czesci(s.have) + ', ' + fmtMB(s.bytes) + ' MB) — nagrania zostają w pamięci na stałe. Pamięć offline: ' + fmtMB(s.usedKeep) + ' z ' + fmtMB(s.max) + ' MB.</span>'
      + '<button class="eg-btn" data-egrm="' + num + '">Usuń z pamięci offline</button>';
    else {
      out += '<span class="eg-t">' + (s.have ? 'Pobrano ' + s.have + ' z ' + s.total + ' ' + czesci(s.total) + ' (' + fmtMB(s.bytes) + ' MB). ' : '') + 'Pamięć offline: ' + fmtMB(s.usedKeep) + ' z ' + fmtMB(s.max) + ' MB.</span>'
        + '<button class="eg-btn primary" data-egdl="' + num + '">' + (s.have ? 'Wznów pobieranie książki' : 'Pobierz całą książkę do trybu offline') + '</button>';
      if(s.have) out += '<button class="eg-btn" data-egrm="' + num + '">Usuń</button>';
    }
    if(m) out += '<span class="eg-err" role="alert">' + esc(m) + '</span>';
    return out;
  }
  function paint(num){
    var card = doc.querySelector('article.card[data-card="' + num + '"]'); if(!card) return;
    var box = card.querySelector('.eg-offbox'), h = html(num);
    if(!h){ if(box) box.remove(); return; }
    if(!box){ box = doc.createElement('div'); box.className = 'eg-offbox'; box.setAttribute('data-egoff', num); card.appendChild(box); }
    if(box.__h !== h){ box.innerHTML = h; box.__h = h; }
  }
  function refresh(num){ return A.bookStatus(num).then(function(s){ ST[num] = s; paint(num); }, function(){}); }
  function scan(){
    var cards = doc.querySelectorAll('article.card[data-card]');
    Array.prototype.forEach.call(cards, function(c){
      var num = parseInt(c.getAttribute('data-card'), 10); if(!(num > 0)) return;
      paint(num);
      if(!DL[num]) refresh(num);
    });
  }
  var lib = doc.getElementById('lib'), pend = false;
  if(lib && win.MutationObserver) new win.MutationObserver(function(){
    if(pend) return; pend = true; win.requestAnimationFrame(function(){ pend = false; scan(); });
  }).observe(lib, {childList: true});
  doc.addEventListener('click', function(ev){
    var t = ev.target.closest && ev.target.closest('[data-egdl],[data-egrm],[data-egcancel]'); if(!t) return;
    ev.preventDefault();
    if(t.dataset.egcancel){ A.cancelDownload(+t.dataset.egcancel); return; }
    if(t.dataset.egdl){
      var num = +t.dataset.egdl; delete MSGS[num];
      DL[num] = {done: 0, total: 0, pct: 0, batchesDone: 0, batchesTotal: 1}; paint(num);
      A.downloadBook(num, function(p){ DL[num] = p; paint(num); }).then(function(r){
        delete DL[num];
        if(!r.ok) MSGS[num] = r.message; else delete MSGS[num];
        return refresh(num);
      });
    } else if(t.dataset.egrm){
      var n2 = +t.dataset.egrm;
      if(!win.confirm('Usunąć pobrane nagrania tej książki z pamięci offline? Tekst, postępy i słowa zostają.')) return;
      A.removeBook(n2).then(function(){ delete MSGS[n2]; return refresh(n2); });
    }
  }, true);
  scan();
}
window.EGOfflineUI = {mount: mount};
})();
