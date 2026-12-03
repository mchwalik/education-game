# assetlinks.json (Digital Asset Links dla TWA)

Plik `src/.well-known/assetlinks.json` musi być serwowany pod `https://<host>/.well-known/assetlinks.json`
(Content-Type `application/json`, bez przekierowań). Dzięki niemu Android uruchamia aplikację pełnoekranowo, bez paska adresu.

## Skąd wziąć odcisk SHA-256

1. Play Console -> aplikacja -> **Test and release -> App integrity** (dawniej Setup -> App signing) -> **App signing**.
2. W sekcji „App signing key certificate" skopiuj **SHA-256 certificate fingerprint** (format `AA:BB:...:FF`, 32 pary).
3. Wpisz go w `sha256_cert_fingerprints`, zastępując placeholder. Przy pierwszym uploadzie pod sideload/testy lokalne można dodać
   drugi odcisk (klucz uploadu), ale **produkcja używa klucza z App signing** (Google podpisuje nim wydania).
4. `package_name` = `applicationId` aplikacji (tymczasowo `pl.educationgame.app`; po publikacji nie do zmiany).
5. Zdeployuj; sprawdź: `https://digitalassetlinks.googleapis.com/v1/statements:list?source.web.site=https://<host>&relation=delegate_permission/common.handle_all_urls`.

Build (`scripts/build.mjs`) musi kopiować katalog `.well-known` (kropka na początku — niektóre kopiarki ją pomijają).
`sw-manifest.mjs` celowo pomija `.well-known` w precache.
