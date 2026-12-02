# tts-lab — narzędzie pomiaru TTS na telefonie

Mała strona (Vite) do uruchomienia na prawdziwym telefonie: „Pobierz model” z paskiem postępu i rozmiarem, generowanie 10 zdań z „Anne of Green Gables”,
tabela: backend, czas ładowania, czas generowania zdania, długość audio, RTF, znaczniki i pewność słów (dotknij słowa = wycinek), sekcja homografów (auto vs ręcznie),
eksport JSON do schowka. Sekrety: żadne.

## Uruchomienie

```
npm install                       # w korzeniu repo
npm run dev -w @eg/tts-lab        # kopiuje słowniki misaki i wasm do public/, serwer z nagłówkami COOP/COEP
npm run test:e2e -w @eg/tts-lab   # Playwright: ładowanie strony (LAB_E2E_MODEL=1 dodaje pełny przebieg z modelem, ~92 MB)
npm run measure -w @eg/tts-lab -- q8 '{"backend":"wasm","dtype":"q8","threads":1}'   # pomiar w Chrome (wyniki w measure-out/, ignorowane przez git; zachowane pomiary z 02.12.2026: docs/pomiary/tts-lab/)
```

## Na telefonie (po wdrożeniu — kroki Marcina)

Telefon musi mieć **https** (bez niego brak Cache Storage i crypto.subtle, a przez http://IP również WebGPU). Wdrożenie statyczne jako Worker ze statycznymi zasobami (Workers Static Assets, nie Pages — decyzja w docs/WDROZENIE.md, N8): `npm run build -w @eg/tts-lab`, potem `npx wrangler deploy` w tym katalogu (`wrangler.toml`: Worker `eg-tts-lab`, `assets.directory = ./dist`;
plik `public/_headers` ustawia COOP/COEP → wielowątkowy WASM; bez nich WASM jest jednowątkowy). Ma być za Cloudflare Access (aplikacja prywatna).

1. Otwórz adres w Chrome na Androidzie, na WiFi. 2. „Pobierz model” (domyślnie auto: q8 ≈ 92 MB). 3. „Generuj 10 zdań”. 4. Posłuchaj zdań i dotknij kilku słów.
2. W sekcji „Homografy” oceń uchem auto vs ręcznie. 6. „Kopiuj wyniki (JSON)” i wklej do rozmowy. Najlepiej powtórzyć z backendem WebGPU/WASM i q8/q4f16.
