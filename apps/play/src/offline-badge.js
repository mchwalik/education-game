/* Education game — wskaźnik „Offline”, rejestracja service workera i komunikat „Dostępna nowa wersja”.
   Właściciel: agent OFFLINE. Wpięcie (jedna linia na ekran):
     1) w nagłówku/nawigacji ekranu wstaw:  <span id="egOfflineBadge"></span>
     2) przed </body> dodaj:               <script src="/offline-badge.js" defer></script>
   Moduł sam: rejestruje /sw.js, pokazuje „Offline” gdy brak sieci (zdarzenia online/offline), pokazuje pasek „Dostępna
   nowa wersja — odśwież”. Bez elementu #egOfflineBadge wskaźnik nie jest rysowany (SW i pasek działają dalej).
   API: window.EGOfflineBadge = { isOffline(), mount(el) }. Zdarzenie: document 'eg:connectivity' {detail:{online}}. */
(function () {
  'use strict';
  var CSS = '.eg-off{display:inline-flex;align-items:center;gap:6px;font:600 12.5px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,system-ui,sans-serif;'
    + 'background:#f6efdc;color:#8a6a1f;border-radius:999px;padding:5px 10px;white-space:nowrap}'
    + '.eg-off i{width:7px;height:7px;border-radius:50%;background:currentColor;display:inline-block}'
    + '.eg-off[hidden]{display:none!important}'
    + '.eg-upd{position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:60;max-width:92vw;display:flex;gap:10px;align-items:center;'
    + 'background:#2f5d50;color:#fff;font:14px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,system-ui,sans-serif;padding:8px 8px 8px 16px;border-radius:999px;box-shadow:0 4px 16px rgba(29,27,22,.18)}'
    + '.eg-upd button{min-height:36px;padding:0 14px;border-radius:999px;border:0;background:#fff;color:#2f5d50;font:600 14px/1 inherit;cursor:pointer}';
  var st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);

  var badges = [];
  function isOffline() { return navigator.onLine === false; }
  function paint() { badges.forEach(function (b) { b.hidden = !isOffline(); }); }
  function mount(el) {
    if (!el || el.__egBadge) return;
    el.__egBadge = true;
    var b = document.createElement('span');
    b.className = 'eg-off'; b.setAttribute('role', 'status'); b.setAttribute('aria-live', 'polite');
    b.title = 'Brak połączenia z internetem — działa to, co jest pobrane w telefonie';
    b.innerHTML = '<i aria-hidden="true"></i>Offline';
    el.appendChild(b); badges.push(b); paint();
  }
  function onChange() {
    paint();
    try { document.dispatchEvent(new CustomEvent('eg:connectivity', { detail: { online: !isOffline() } })); } catch (e) {}
  }
  window.addEventListener('online', onChange);
  window.addEventListener('offline', onChange);
  window.EGOfflineBadge = { isOffline: isOffline, mount: mount };

  function showUpdate(worker) {
    if (document.querySelector('.eg-upd')) return;
    var bar = document.createElement('div'); bar.className = 'eg-upd'; bar.setAttribute('role', 'status');
    bar.innerHTML = '<span>Dostępna nowa wersja — odśwież</span>';
    var btn = document.createElement('button'); btn.type = 'button'; btn.textContent = 'Odśwież';
    btn.addEventListener('click', function () { worker.postMessage({ type: 'SKIP_WAITING' }); });
    bar.appendChild(btn); document.body.appendChild(bar);
  }

  function init() {
    mount(document.getElementById('egOfflineBadge'));
    if (!('serviceWorker' in navigator)) return;
    var reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', function () {
      if (reloading || !hadController) return; reloading = true; location.reload();
    });
    var hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).then(function (reg) {
      if (reg.waiting && navigator.serviceWorker.controller) showUpdate(reg.waiting);
      reg.addEventListener('updatefound', function () {
        var nw = reg.installing; if (!nw) return;
        nw.addEventListener('statechange', function () {
          if (nw.state === 'installed' && navigator.serviceWorker.controller) showUpdate(nw);
        });
      });
      // sprawdź aktualizację przy starcie i po powrocie do aplikacji
      document.addEventListener('visibilitychange', function () { if (!document.hidden && !isOffline()) reg.update().catch(function () {}); });
    }).catch(function () { /* brak SW (np. http poza localhost) — aplikacja działa online */ });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
