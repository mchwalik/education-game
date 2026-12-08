/* Education game — play-adapter.js: dodatki wersji Google Play do ekranów z artefaktu.
 * Właściciel: agent WEB. Ładowany przez build (scripts/build.mjs) na końcu <body> każdego ekranu, PO skrypcie ekranu,
 * więc widzi jego globalne funkcje i zmienne (S, renderLib, requestOnServer, toast, …). Ekrany w src/screens/ są
 * niezmienionymi kopiami plików artefaktu — kolejne poprawki z artefaktu nanosi się prostym skopiowaniem pliku.
 *
 * Co robi:
 *  - wszystkie ekrany: wiersz ze wskaźnikiem „Offline” (#egOfflineBadge, obsługuje /offline-badge.js agenta OFFLINE);
 *  - Biblioteka: komunikaty limitów nowych lektur po polsku (podmiana requestOnServer, prepare), stan bez sieci
 *    (tylko pobrane książki + komunikat), na kartach: „Pobierz całą książkę do trybu offline” (tekst + nagrania audio,
 *    pasek postępu, wznawianie po przerwaniu, limit pamięci offline 300 MB) / „Usuń z telefonu”;
 *  - Czytanie: czytelny komunikat, gdy bez sieci otwarto lekturę niepobraną do telefonu;
 *  - Kolekcja: kopia zapasowa (eksport/import pliku JSON), książki w telefonie (zajętość tekstu i nagrań, limit 300 MB, usuwanie),
 *    linki „Offline i internet” i „Polityka prywatności”. (Brak wyboru głosu: odsłuch to nagrania Phonon/Easton, nie systemowy TTS.)
 * Podmieniane funkcje ekranów mają odcisk w scripts/build.mjs (OVERRIDES) — build ostrzega, gdy artefakt je zmieni. */
(function(){
'use strict';
var E = null;
try{ E = (window.parent && window.parent !== window && window.parent.EG) || window.EG || null; }catch(e){ E = window.EG || null; }
var screen = (location.pathname.split('/').pop() || '').replace(/\.html$/, '');
var offline = function(){ return navigator.onLine === false; };
var esc = function(s){ return String(s == null ? '' : s).replace(/[&<>"]/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]; }); };
function fmtBytes(b){ b = +b || 0; if(b < 1024) return b + ' B'; if(b < 1048576) return (b/1024).toFixed(0) + ' KB';
  if(b < 1073741824) return (b/1048576).toFixed(1).replace('.', ',') + ' MB';
  return (b/1073741824).toFixed(1).replace('.', ',') + ' GB'; }
function czesci(n){ var m10 = n % 10, m100 = n % 100; if(n === 1) return 'część'; if(m10 >= 2 && m10 <= 4 && !(m100 >= 12 && m100 <= 14)) return 'części'; return 'części'; }

/* ---------- wspólne: styl + wskaźnik „Offline” ---------- */
var css = document.createElement('style');
css.textContent =
  '.eg-offrow{max-width:720px;margin:0 auto;padding:0 14px;display:flex;justify-content:center}'
+ '.eg-offrow .eg-off{margin:6px 0 0}'
+ '.eg-note{background:#f6efdc;color:#6b5418;border-radius:12px;padding:10px 12px;margin:0 0 12px;font-size:14px;line-height:1.45}'
+ '.eg-offbtns{margin-top:6px;display:flex;flex-wrap:wrap;gap:8px;align-items:center;font-size:13.5px;color:var(--ink2,#5d574a)}'
+ '.eg-offbtns .eg-t{flex:1 1 180px}'
+ '.eg-btn{min-height:40px;padding:0 14px;border-radius:12px;border:1px solid var(--line,#e2ddd1);background:var(--card,#fffdf8);color:var(--ink,#1d1b16);font:600 14px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;cursor:pointer}'
+ '.eg-btn.primary{background:var(--accent,#2f5d50);border-color:var(--accent,#2f5d50);color:#fff}.eg-btn[disabled]{opacity:.55;cursor:default}'
+ '.eg-sec{max-width:720px;margin:8px auto 40px;padding:0 14px}'
+ '.eg-card{background:var(--card,#fffdf8);border:1px solid var(--line,#e2ddd1);border-radius:14px;padding:16px;margin:0 0 12px}'
+ '.eg-card h2{font:600 17px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;margin:0 0 6px}'
+ '.eg-card p{margin:0 0 10px;font-size:14.5px;color:var(--ink2,#5d574a)}.eg-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}'
+ '.eg-list{list-style:none;margin:0 0 8px;padding:0}.eg-list li{display:flex;gap:8px;align-items:center;padding:8px 0;border-bottom:1px solid var(--line,#e2ddd1);font-size:14.5px}'
+ '.eg-list li .eg-t{flex:1 1 auto;min-width:0}.eg-list li small{display:block;color:var(--ink3,#8a8275)}'
+ '.eg-links{display:flex;flex-wrap:wrap;gap:14px;font-size:14.5px}.eg-links a{color:var(--accent,#2f5d50)}'
+ '.eg-card select{min-height:40px;border-radius:10px;border:1px solid var(--line,#e2ddd1);background:#fff;padding:0 8px;font-size:14.5px;max-width:100%}';
document.head.appendChild(css);
(function mountBadge(){
  if(document.getElementById('egOfflineBadge')) return;
  var nav = document.querySelector('.appnav');
  var row = document.createElement('div'); row.className = 'eg-offrow';
  row.innerHTML = '<span id="egOfflineBadge"></span>';
  if(nav && nav.parentNode) nav.parentNode.insertBefore(row, nav.nextSibling); else document.body.insertBefore(row, document.body.firstChild);
})();

if(!E) return;   // ekran otwarty poza aplikacją (bez rdzenia) — tylko wskaźnik

/* ====================================================================== */
/* BIBLIOTEKA                                                             */
/* ====================================================================== */
if(screen === 'biblioteka' && typeof window.renderLib === 'function'){
  var OFF = {};          // num -> status z EG.offline.status
  var DL = {};           // num -> {done,total} w trakcie pobierania

  /* zlecenie nowej lektury (POST /p/v1/books/{num}/progress) — kopia requestOnServer z ekranu + limity i brak sieci */
  window.requestOnServer = function(num, title){
    if(!(E.books && typeof E.books.add === 'function')) return Promise.resolve();
    if(offline()){
      toast('Brak internetu — prośba o „' + title + '” jest zapisana, wyślę ją, gdy połączysz się z siecią.');
      renderLib(); return Promise.resolve();
    }
    { var reqs0 = readRequests(), q0 = reqs0.find(function(x){ return +x.num === num; });
      if(q0){ if(q0.tryDay !== today()){ q0.tryDay = today(); q0.tries = 0; } q0.tries = (+q0.tries||0) + 1; writeRequests(reqs0); } }
    return E.books.add(num).then(function(r){
      var reqs = readRequests(), q = reqs.find(function(x){ return +x.num === num; });
      if(r.ok){
        var lim = r.res && r.res.limited;
        var started = r.res && ((r.res.requested || []).length || (r.res.in_progress || []).length);
        if(q){
          if(lim && /^daily/.test(lim) && !started){ q.limitDay = utcDay(); limMark(num); }
          else { q.dispatchedAt = Date.now(); delete q.limitDay; delete q.limitCode; delete q.limitMsg; }
          var inf = r.res && r.res.info; if(inf && inf.title && /^Książka nr /.test(q.title)){ q.title = inf.title; q.author = inf.author || q.author; }
          writeRequests(reqs);
        }
        toast(lim && /^daily/.test(lim) && !started ? E.errorMessage(lim) : 'Przygotowuję „' + title + '”. Początek będzie gotowy za kilka minut.');
        loadLib();
      } else if(r.limit){
        /* limit nowych lektur (urządzenie / sieć / wszyscy) albo dzienny limit serwera: prośba czeka do jutra i ponowi się sama */
        if(q){ q.limitDay = utcDay(); q.limitCode = r.code; q.limitMsg = r.message; writeRequests(reqs); }
        (S.lib || []).forEach(function(b){ if(b.num === num && b.status === 'requested') b.limitDay = utcDay(); });
        toast(r.message);
        renderLib();
      } else if(r.offline || r.code === 'no_mcp'){
        toast('Brak połączenia z serwerem — prośba zapisana, wyślę ją później.');
        renderLib();
      } else if(/^book_(not_|too_|no_)|^bad_book$/.test(r.code)){
        if(q){ q.error = r.message || 'książka odrzucona'; q.errorCode = r.code; writeRequests(reqs); }
        toast('Nie da się dodać „' + title + '”: ' + (r.message || 'książka odrzucona'));
        renderLib();
      } else {
        toast((r.message || 'Chwilowy problem z serwerem') + ' Prośba zapisana — ponowię ją później.');
        renderLib();
      }
    });
  };

  /* „Przygotuj” na prośbie, która dziś trafiła na limit nowych lektur — komunikat zamiast zlecenia */
  var origPrepare = window.prepare;
  if(typeof origPrepare === 'function') window.prepare = function(num){
    try{ if(E.books && E.books.own) E.books.own(num); }catch(e){}   // jawna akcja użytkownika = jego lektura
    var q = readRequests().find(function(x){ return +x.num === num; });
    if(q && q.limitCode && q.limitDay === utcDay()){ toast(q.limitMsg || E.errorMessage(q.limitCode)); return; }
    if(offline()){ toast('Brak internetu — przygotowanie lektury wymaga połączenia z siecią.'); return; }
    return origPrepare(num);
  };

  function offNote(){
    var box = document.getElementById('lib'); if(!box) return;
    var n = document.getElementById('egOffNote');
    var isOff = offline() || (E.books.lastListOffline && E.books.lastListOffline());
    if(!isOff){ if(n) n.remove(); return; }
    if(!n){ n = document.createElement('div'); n.id = 'egOffNote'; n.className = 'eg-note'; n.setAttribute('role', 'status'); box.parentNode.insertBefore(n, box); }
    n.textContent = 'Brak internetu — pokazuję tylko książki pobrane do telefonu. Dodawanie i przygotowanie nowych lektur wróci, gdy połączysz się z siecią.';
  }
  var DLMSG = {};        // num -> komunikat po nieudanym / wstrzymanym pobieraniu
  /* przyciski pobierania na karcie: wkładane do bloku pasków („tekst” / „audio”, .offs w biblioteka.html), bez osobnego bloku tekstowego */
  function offBtnsHtml(num){
    var st = OFF[num], d = DL[num], m = DLMSG[num], au = st && st.audio, out = '';
    if(d){
      var ph = d.phase === 'audio' ? 'nagrania ' + (d.total ? Math.min(d.done + 1, d.total) + ' z ' + d.total : '') : 'tekst ' + d.done + ' z ' + d.total;
      out += '<span class="eg-t" role="status">Pobieram książkę do trybu offline… ' + (d.pct || 0) + '% (' + ph.trim() + ')</span>'
        + '<button class="eg-btn" data-egcancel="' + num + '">Wstrzymaj</button><progress max="100" value="' + (d.pct || 0) + '" style="flex:1 1 100%;width:100%"></progress>';
    } else if(st && st.supported){
      var stored = !!(st.parts || (au && au.have));
      if(au && au.max) out += '<span class="eg-t">Pamięć offline: ' + fmtBytes(au.usedKeep) + ' z ' + fmtBytes(au.max) + '.</span>';
      var gotReady = !!(st.complete && !st.allDone);      // pobrane wszystko, co gotowe — reszta książki czeka na serwer
      if(gotReady) out += '<span class="eg-t">W telefonie: tekst ' + st.parts + ' z ' + st.ready + ' gotowych (reszta w przygotowaniu)</span>';
      if(!st.allDone && !offline()) out += '<button class="eg-btn primary" data-egdl="' + num + '">' + (gotReady ? 'Pobierz nowe części' : (stored ? 'Wznów pobieranie książki' : 'Pobierz całą książkę do trybu offline')) + '</button>';
      if(stored) out += '<button class="eg-btn" data-egrm="' + num + '">Usuń z telefonu</button>';
    }
    if(m) out += '<span class="eg-t" role="alert" style="flex-basis:100%;color:#8a3b1a">' + esc(m) + '</span>';
    return out;
  }
  function paintOffBtns(num){
    var card = document.querySelector('article.card[data-card="' + num + '"]'); if(!card) return;
    var host = card.querySelector('.offs'); if(!host) return;
    var box = host.querySelector('.eg-offbtns');
    var html = offBtnsHtml(num);
    if(!html){ if(box) box.remove(); return; }
    if(!box){ box = document.createElement('div'); box.className = 'eg-offbtns'; box.setAttribute('data-egoff', num); host.appendChild(box); }
    box.innerHTML = html;
  }
  /* stan z EG.offline.status: wpis w pamięci OFF; brakujący dociągamy raz (po błędzie spróbujemy przy następnym odrysowaniu) */
  function ensureOff(num){
    if(OFF[num] !== undefined) return;
    OFF[num] = null;
    E.offline.status(num).then(function(st){ OFF[num] = st || null; paintOffBtns(num); }, function(){ delete OFF[num]; });
  }
  /* po zmianie w pamięci telefonu przerysowujemy paski w bibliotece (refreshOff z biblioteka.html) */
  function refreshBars(){ if(typeof window.refreshOff === 'function'){ try{ window.refreshOff(); }catch(e){} } }
  function decorateCards(){
    offNote();
    (S.lib || []).forEach(function(b){
      if(b.status === 'requested'){
        /* prośba czekająca na limit nowych lektur: konkretny komunikat zamiast ogólnego „dzienny limit przygotowania” */
        var q = readRequests().find(function(x){ return +x.num === b.num; });
        if(q && q.limitCode && q.limitDay === utcDay() && q.limitMsg){
          var w = document.querySelector('article.card[data-card="' + b.num + '"] .note.wait'); if(w) w.textContent = q.limitMsg;
        }
        return;
      }
      if(!b.batched || !(b.done > 0)) return;
      ensureOff(b.num);
      paintOffBtns(b.num);
    });
  }
  var origRender = window.renderLib;
  window.renderLib = function(){ var r = origRender.apply(this, arguments); try{ decorateCards(); }catch(e){} return r; };
  /* biblioteka mogła już wczytać listę, zanim ten skrypt założył nakładkę — jednorazowe odrysowanie, żeby przyciski się pojawiły */
  try{ if(S && S.loaded) window.renderLib(); }catch(e){}

  document.addEventListener('click', function(ev){
    var t = ev.target.closest && ev.target.closest('[data-egdl],[data-egrm],[data-egcancel]'); if(!t) return;
    ev.preventDefault();
    if(t.dataset.egcancel){ E.audio.cancelDownload(+t.dataset.egcancel); return; }
    if(t.dataset.egdl){
      var num = +t.dataset.egdl, b = S.lib.find(function(x){ return x.num === num; }) || {};
      delete DLMSG[num];
      var s0 = OFF[num];
      if(s0 && s0.complete && !s0.allDone && !(b.bReady > s0.ready)){ toast('Nic nowego do pobrania — reszta jest w przygotowaniu.'); return; }
      DL[num] = {phase: 'text', done: 0, total: (OFF[num] && OFF[num].ready) || 0, pct: 0}; paintOffBtns(num);
      E.offline.downloadBook(num, function(p){ DL[num] = p; paintOffBtns(num); }).then(function(r){
        delete DL[num];
        if(r && r.ok){
          delete DLMSG[num];
          toast('„' + (b.title || ('Książka nr ' + num)) + '” jest w telefonie' + (r.audioPending ? ' (bez nagrań — jeszcze nieprzygotowane).' : (r.allDone === false ? ' — gotowe części; reszta jest w przygotowaniu.' : ' — możesz czytać i słuchać bez internetu.')));
        } else { DLMSG[num] = (r && r.message) || 'Nie udało się pobrać książki.'; toast(DLMSG[num]); }
        return E.offline.status(num).then(function(st){ OFF[num] = st; paintOffBtns(num); refreshBars(); });
      });
    } else if(t.dataset.egrm){
      var n2 = +t.dataset.egrm, b2 = S.lib.find(function(x){ return x.num === n2; }) || {};
      if(!window.confirm('Usunąć „' + (b2.title || ('Książka nr ' + n2)) + '” z pamięci telefonu (tekst i nagrania)? Miejsce czytania i Twoje słowa zostają; książkę pobierzesz ponownie, gdy będzie internet.')) return;
      E.offline.removeBook(n2).then(function(){ toast('Usunięto z telefonu.'); delete OFF[n2]; if(offline()) loadLib(); else E.offline.status(n2).then(function(st){ OFF[n2] = st; paintOffBtns(n2); refreshBars(); }); });
    }
  }, true);
  window.addEventListener('online', function(){ loadLib(); });
  window.addEventListener('offline', function(){ loadLib(); });
}

/* ====================================================================== */
/* CZYTANIE                                                               */
/* ====================================================================== */
if(screen === 'czytanie' && typeof window.showMsg === 'function'){
  /* otwarcie lektury w Czytaniu = jest „moja” (Biblioteka nie wysyła postępu dla książek, których nie otwarto) */
  try{ var ob = parseInt(new URLSearchParams(location.search).get('book'), 10) || (E.currentBook && E.currentBook()); if(ob > 0 && E.books && E.books.own) E.books.own(ob); }catch(e){}
  var origShow = window.showMsg;
  window.showMsg = function(msg){
    if(offline() || (E.books.lastListOffline && E.books.lastListOffline())){
      if(msg === 'Brak danych tej lektury.') msg = 'Brak internetu, a ta lektura nie jest pobrana do telefonu. Połącz się z siecią albo otwórz w Bibliotece książkę pobraną do czytania offline.';
      else if(/^Nie udało się wczytać rozdziału/.test(msg)) msg = 'Brak internetu, a ten fragment lektury nie jest pobrany do telefonu. Połącz się z siecią, żeby czytać dalej.';
    }
    return origShow.call(this, msg);
  };
  /* po powrocie sieci: jeśli zamiast tekstu jest komunikat — spróbuj wczytać lekturę ponownie */
  window.addEventListener('online', function(){
    try{ if(document.querySelector('.pmsg') && typeof start === 'function') start(); }catch(e){}
  });
}

/* ====================================================================== */
/* KOLEKCJA                                                               */
/* ====================================================================== */
if(screen === 'kolekcja'){
  var main = document.querySelector('main.wrap') || document.body.lastElementChild;
  var sec = document.createElement('section'); sec.className = 'eg-sec'; sec.setAttribute('aria-label', 'Ustawienia i dane');
  sec.innerHTML =
    '<div class="eg-card" id="egBackup"><h2>Kopia zapasowa</h2>'
  + '<p>Twoje słowa, postępy i miejsca czytania są zapisane tylko w tym telefonie (aplikacja nie ma kont). Zapisz kopię do pliku, żeby przenieść je na inny telefon albo odtworzyć po reinstalacji.</p>'
  + '<div class="eg-row"><button class="eg-btn primary" id="egExport">Zapisz kopię do pliku</button>'
  + '<button class="eg-btn" id="egImportBtn">Wczytaj kopię z pliku…</button>'
  + '<input type="file" id="egImport" accept="application/json,.json" hidden></div>'
  + '<p id="egBackupMsg" role="status" style="margin:10px 0 0" hidden></p></div>'
  + '<div class="eg-card" id="egStore"><h2>Książki w telefonie</h2><p id="egStoreSum">Sprawdzam…</p><ul class="eg-list" id="egStoreList"></ul></div>'
  + '<div class="eg-card"><h2>Informacje</h2><div class="eg-links"><a href="/screens/info.html">Offline i internet</a><a href="/privacy.html">Polityka prywatności</a></div></div>';
  if(main && main.parentNode) main.parentNode.insertBefore(sec, main.nextSibling); else document.body.appendChild(sec);
  var $id = function(id){ return document.getElementById(id); };
  function bmsg(t){ var m = $id('egBackupMsg'); m.hidden = !t; m.textContent = t || ''; }

  $id('egExport').addEventListener('click', function(){
    var data = E.backup.export();
    var n = Object.keys(data.keys).length;
    var blob = new Blob([JSON.stringify(data, null, 1)], {type: 'application/json'});
    var url = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = url; a.download = 'education-game-kopia-' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function(){ URL.revokeObjectURL(url); }, 4000);
    bmsg('Zapisano kopię (' + n + ' ' + (n === 1 ? 'pozycja' : 'pozycji') + ' danych). Plik jest w folderze Pobrane.');
  });
  $id('egImportBtn').addEventListener('click', function(){ $id('egImport').click(); });
  $id('egImport').addEventListener('change', function(ev){
    var f = ev.target.files && ev.target.files[0]; ev.target.value = '';
    if(!f) return;
    if(f.size > 20 * 1048576){ bmsg('Ten plik jest za duży jak na kopię zapasową.'); return; }
    var rd = new FileReader();
    rd.onload = function(){
      var obj; try{ obj = JSON.parse(String(rd.result || '')); }catch(e){ bmsg('To nie jest plik kopii zapasowej (niepoprawny JSON).'); return; }
      if(!obj || obj.kind !== 'education-game-backup'){ bmsg('To nie jest plik kopii zapasowej Education game.'); return; }
      var when = obj.exported_at ? new Date(obj.exported_at).toLocaleString('pl-PL') : 'nieznana data';
      if(!window.confirm('Wczytać kopię z ' + when + '? Obecne słowa, postępy i miejsca czytania w tym telefonie zostaną zastąpione danymi z pliku.')) return;
      try{
        var r = E.backup.import(obj, 'replace');
        bmsg('Wczytano kopię (' + r.keys + ' pozycji danych). Odświeżam aplikację…');
        setTimeout(function(){ try{ window.parent.location.reload(); }catch(e){ location.reload(); } }, 900);
      }catch(e){ bmsg(e && e.message || 'Nie udało się wczytać kopii.'); }
    };
    rd.onerror = function(){ bmsg('Nie udało się odczytać pliku.'); };
    rd.readAsText(f);
  });

  function paintStore(){
    E.offline.usage().then(function(u){
      var sum = $id('egStoreSum'), ul = $id('egStoreList');
      if(!u.supported){ sum.textContent = 'Ta przeglądarka nie pozwala zapisywać książek do czytania offline.'; ul.innerHTML = ''; return; }
      if(!u.books.length){ sum.textContent = 'Nie ma jeszcze pobranych książek. Całą książkę (tekst i nagrania) pobierzesz przyciskiem „Pobierz całą książkę do trybu offline” na karcie w Bibliotece.'; ul.innerHTML = ''; return; }
      sum.textContent = 'Zajęte: ' + fmtBytes(u.bytes) + (u.audioLimit ? '; nagrania: ' + fmtBytes(u.audioBytes) + ' z limitu ' + fmtBytes(u.audioLimit) : '') + (u.quota ? ' (dostępne dla aplikacji: ok. ' + fmtBytes(u.quota) + ')' : '') + '. Książki z tej listy czytasz i słuchasz bez internetu — zostają w telefonie, dopóki ich nie usuniesz.';
      ul.innerHTML = u.books.map(function(b){
        return '<li><span class="eg-t"><span lang="en">' + esc(b.title || ('Książka nr ' + b.num)) + '</span><small>' + b.parts + ' z ' + (b.ready || b.parts) + ' gotowych ' + czesci(b.ready || 5) + ' · ' + fmtBytes(b.bytes) + (b.audioBytes ? ' (w tym nagrania ' + fmtBytes(b.audioBytes) + ')' : ' · bez nagrań') + '</small></span>'
          + '<button class="eg-btn" data-egrm="' + b.num + '" aria-label="Usuń z telefonu: ' + esc(b.title) + '">Usuń</button></li>';
      }).join('');
    }, function(){ $id('egStoreSum').textContent = 'Nie udało się odczytać pamięci telefonu.'; });
  }
  $id('egStoreList').addEventListener('click', function(ev){
    var t = ev.target.closest('[data-egrm]'); if(!t) return;
    if(!window.confirm('Usunąć tę książkę z pamięci telefonu (tekst i nagrania)? Twoje słowa i miejsce czytania zostają.')) return;
    E.offline.removeBook(+t.dataset.egrm).then(paintStore);
  });
  paintStore();

}
})();
