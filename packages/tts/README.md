# @eg/tts — synteza mowy Kokoro-82M w przeglądarce

Czyta zdania na głos **bez serwera**: model Kokoro-82M (Apache-2.0) działa w Web Workerze (WebGPU, a gdy go brak — WASM),
zwraca audio **i znaczniki czasu słów**. Odsłuch pojedynczego wyrazu to wycinek audio zdania.

## Interfejs

```ts
const tts = createBrowserTts({ voice: 'af_heart' }); // domyślny głos af_heart
await tts.speakSentence('g45:c04:s0072', text, { tokens }); // generuje (jeśli trzeba) i odtwarza; undefined = anulowano
await tts.speakWord('g45:c04:s0072', 5); // false, gdy pewność znaczników poniżej progu
await tts.wordAvailability(id, 5); // { available, reason?, confidence? } – czy pokazać przycisk
tts.prefetch(sentences, { priority: 'chapter' | 'next' | 'vocab' });
tts.stop(); // stop odtwarzania + anulowanie oczekujących „now”
tts.state;
tts.subscribe(fn); // phase, backend, dtype, progress, queued, loadMs, error
```

Zdanie: `{ id, text, tokens?: string[] (tokens[].t z paczki), phonemes?, overrides?: {indeks tokenu: fonemy} }`.
Kolejność kolejki (jedna synteza naraz): `now` > `chapter` (bieżący rozdział) > `vocab` (zdania słówek) > `next` (następny rozdział).

## Jak działa

- `src/worker/` — RPC okno↔worker (`serveEngine`/`WorkerEngine`); `src/engine/kokoro-engine.ts` — silnik.
- Silnik używa tych samych klas Transformers.js co `kokoro-js` (`StyleTextToSpeech2Model` + tokenizer), bo `kokoro-js` nie udostępnia wyjścia `durations`
  modelu `onnx-community/Kokoro-82M-v1.0-ONNX-timestamped` (ma wyjścia `waveform` i `durations`). `kokoro-js` jest tylko w devDependencies (test zgodności `scripts/parity.ts`).
- Fonemy: **misaki-js** (port misaki, Apache-2.0, bez eSpeak; tokenizer, tagger POS, leksykon, homografy wg części mowy). Tokeny G2P są dopasowywane do tokenów książki
  (`src/align.ts`), więc każde słowo ma dokładny zakres tokenów modelu. Plan awaryjny: eSpeak (`phonemizer`) słowo po słowie (pewność niższa).
- Czas słowa = suma ramek (1 ramka = 600 próbek = 25 ms) tokenów słowa; długości zaokrąglane jak w modelu (suma × 600 = liczba próbek — zgodne z pomiarem).
- Długie zdania (limit modelu 512 tokenów) są dzielone na klauzule (`src/segment.ts`), audio i znaczniki sklejane.
- Pewność słowa (`src/timings.ts`): iloczyn czynników: dopasowanie (exact 1 / ręczne 0,85 / izolowane 0,8), czas na fonem w [25, 300] ms, czas słowa ≥ 150 ms (inaczej ×0,5). Próg odsłuchu domyślnie 0,7.
- Wybór: WebGPU → fp32 (zalecenie README kokoro-js), inaczej WASM → q8; wątki WASM >1 tylko przy `crossOriginIsolated`.
- Cache: IndexedDB (PCM Int16 + znaczniki), LRU po bajtach (domyślnie 200 MB); klucz = silnik|dtype|głos|prędkość|wersja słownika + id + hash tekstu.
- Słownik wymowy: `pronunciations: { słowo: fonemy }` w konfiguracji (zmień `lexiconVersion`, by unieważnić cache) i `overrides` per zdanie.

## Uruchomienie i testy

```
npm install            # w korzeniu repo (.npmrc pomija binaria CUDA onnxruntime-node)
npm test -w @eg/tts    # Vitest: 80 testów (adapter/RPC, cache IndexedDB, kolejka, wybór backendu, znaczniki, segmentacja, zapas Web Speech, koder WAV) na atrapach
npm run typecheck -w @eg/tts
npx tsx scripts/node-eval.ts q8 /tmp/eval   # prawdziwy model w Node (CPU) – WAV + JSON
npx tsx scripts/g2p-homographs.ts           # tabela homografów
npx tsx scripts/asr-eval.ts /tmp/eval q8    # ocena wycinków słów przez Whisper (proxy)
npx tsx scripts/parity.ts                   # zgodność z kokoro-js (nie uruchomiono – zob. niżej)
```

Sekrety: żadne. Model i głosy z Hugging Face (`modelHost` można zmienić), dane misaki-js i wasm — z własnej domeny (lab) lub jsDelivr.

## Pomiary (sandbox: 2 rdzenie, bez GPU, Chrome 158 headless — NIE są to wyniki telefonu)

Metoda: `apps/tts-lab/scripts/measure.mjs` (Playwright + /usr/bin/google-chrome), czysty profil = zimne pobranie; to samo zdania z mockupu (c1s01–c1s10).
Środowisko było współdzielone z innymi procesami (load average 4–5 na 2 rdzeniach), więc **czasy są zawyżone i zaszumione**; po jednym przebiegu na konfigurację.
WebGPU: `No available adapters` → wszystko na WASM, 1 wątek. Rozmiary = suma bajtów z postępu pobierania (MiB; model + tokenizer).

| kwantyzacja | pobranie  | ładowanie (zimne, pobranie+sesja+misaki) | RTF (1 zdanie c1s06, 2,8 s audio) |
| ----------- | --------- | ---------------------------------------- | --------------------------------- |
| q8          | 88,1 MiB  | 20,4 s (ponownie z cache: 4,9 s)         | 10 zdań: **4,02**                 |
| fp32        | 310,5 MiB | 11,8 s                                   | 3,07                              |
| q4          | 291,1 MiB | 11,2 s                                   | 3,39                              |
| fp16        | 155,7 MiB | 10,3 s                                   | 3,75                              |
| q4f16       | 147,4 MiB | 9,7 s                                    | 3,53                              |

q8, 10 zdań: audio 161,2 s, generowanie 648,5 s (RTF 4,02; RTF 3,2–5,0 na zdanie; c1s01: 148 tokenów, 4 segmenty). RTF > 1 = wolniej niż czas rzeczywisty;
ten sandbox dla każdej kwantyzacji był wolniejszy niż czas rzeczywisty, ale przy zaszumionym CPU nie wolno wyciągać wniosków o różnicach między kwantyzacjami (jedna próbka, 2,8 s audio).
Wniosek: **na telefonie trzeba zmierzyć** (tts-lab); jeśli RTF > ~1 przy ciągłym czytaniu, włączamy plan awaryjny.
Dla porównania: Node/onnxruntime-node q8 CPU: RTF 1,5–2,5 (też zaszumione).

Znaczniki słów (q8, 10 zdań): 486 słów z czasem na 487 tokenów (nie dopasowano 1: „St.” w c1s05); powyżej progu 0,7: 309 (63%) — reszta to głównie krótkie wyrazy funkcyjne
(czasy 25–100 ms, kwantyzacja 25 ms). Ocena niezależna (Whisper tiny.en, 4 zdania, 101 słów, wycinki ±30 ms z 0,3 s ciszy po bokach): całe zdania rozpoznane poprawnie
(2/4 identycznie, reszta różni się interpunkcją/podziałem), a wycinki słów: 0/30 rozpoznanych poniżej 150 ms, 54% powyżej 150 ms, 62% dla słów ≥4 fonemów.
To słaby proxy (ASR na pojedynczych słowach jest omylny), dlatego próg 150 ms jest ustawiony na podstawie tej próbki — **do potwierdzenia uchem** w tts-lab.
Nie sprawdzono: WebGPU, wątki WASM >1 (sandbox ma 2 rdzenie), parity.ts, fp16/q4f16 na pełnym zestawie.

### Homografy (misaki-js, który jest identyczny z Python misaki na tych zdaniach; eSpeak = domyślne G2P kokoro-js)

| zdanie                                        | oczekiwane     | misaki-js | eSpeak  |
| --------------------------------------------- | -------------- | --------- | ------- |
| She read the book yesterday.                  | red            | ɹˈɛd ✔    | ɹˈiːd ✘ |
| I read every day.                             | reed           | ɹˈɛd ✘    | ɹˈiːd ✔ |
| The lead pipe was heavy.                      | led            | lˈid ✘    | lˈiːd ✘ |
| He will lead us home.                         | leed           | lˈid ✔    | lˈiːd ✔ |
| They had a row last night.                    | rymuje z „cow” | ɹˈO ✘     | ɹˈoʊ ✘  |
| He took a bow. (ukłon)                        | rymuje z „cow” | bˈO ✘     | bˈoʊ ✘  |
| Wind the clock… / The wind blew…              | waind / wind   | ✔ / ✔     | ✘ / ✔   |
| tears (łzy / drze), live (mieszkać / na żywo) |                | ✔         | live: ✘ |

Wniosek: misaki-js rozwiązuje część homografów (read przeszłe, wind, live), ale nie wszystkie (read teraźniejsze, lead „ołów”, row „kłótnia”, bow „ukłon”). Ręczna wymowa działa: `overrides`
lub `pronunciations` podają fonemy (alfabet misaki: A=eɪ, I=aɪ, O=oʊ, W=aʊ). Technicznie sprawdzone, że fonemy trafiają do modelu; **czy brzmi poprawnie — oceń uchem w sekcji „Homografy” tts-lab**
(nie oceniałem słuchem).

## Plan awaryjny (gdy na telefonie za wolno)

Dwa stopnie, od najtańszego:

1. **Web Speech (`speechSynthesis`) — zapas w przeglądarce.** `AdaptiveTts` (`createAdaptiveBrowserTts`) czyta zdania przez Kokoro, a przechodzi na `WebSpeechTts` (głos systemowy `en`), gdy:
   Kokoro jest niedostępne (brak Workera), model się nie pobrał/nie uruchomił (`model-load-failed`) albo jest za wolne — średni RTF z ostatnich 3 syntez (min. 2) powyżej `KOKORO_MAX_RTF`
   (stała w `src/adaptive.ts`, **wartość startowa 1 do kalibracji pomiarem na telefonie w tts-lab**; sandbox dał 3–4, telefonu nie zmierzono). Wybór widać w `state.engine` (`kokoro` | `web-speech` | `none`)
   oraz `state.fallbackReason` (`kokoro-unavailable` | `model-load-failed` | `too-slow` | `manual`) i `state.primaryError`. Web Speech nie daje znaczników słów, więc odsłuch pojedynczego słowa jest wtedy
   niedostępny (`wordAvailability` → `no-timing`, `speakWord` → `false`), a `speakSentence` zwraca opis bez nagrania (`pcm.length === 0`, `words = []`). Powrót: `setEngine('kokoro')`.
   `TtsState` w `@eg/contracts` nie ma pola `engine` — dodaje je `AdaptiveState` (rozszerzenie zgodne wstecznie); jeśli aplikacja ma je czytać z kontraktu, trzeba je tam dopisać.
2. **Komputer generuje audio (Node) i wysyła do API.** `scripts/node-eval.ts` jako wzór (ten sam silnik, ta sama wymowa); `encodeWav` / `audioUploadParts` (`src/wav.ts`) dają WAV PCM16 mono + metadane `audio-meta`
   (`PUT /v1/audio/:sentence_id` i `…/meta`). Wysyłka wymaga osobnego service tokenu Access (`CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`; docs/WDROZENIE.md, P4c) — ciasteczka użytkownika skrypt Node nie ma.
   Aplikacja pobiera `GET /v1/audio/:sentence_id` do cache zamiast generować; klient porównuje `text_hash` i `engine_key` z metadanych.
