# Wdrożenie Workera „eg-batches” — instrukcja krok po kroku

Dla: Marcin. Stan: 03.12.2026. Claude niczego nie wdrażał na Twoje konto Cloudflare (brak dostępu).

## Co to jest i po co

Aplikacja Education game (artefakt na claude.ai) ma sama zlecać przygotowanie kolejnych fragmentów książki („batchy”),
gdy czytasz. Do tego potrzebny jest klucz GitHub, a klucza nie wolno trzymać w aplikacji. Dlatego jest mały pośrednik:
**Worker** — krótki program działający na serwerach Cloudflare. Aplikacja mówi mu „doczytałem do zdania X”, a on:

1. sprawdza w manifeście książki, których batchy brakuje (zawsze dwa do przodu),
2. uruchamia w GitHub Actions przetwarzanie **tylko** tych brakujących,
3. pilnuje, żeby nic nie poszło dwa razy i żeby nie przekroczyć dziennego limitu kosztów.

**Ważne:** strona artefaktu nie może sama łączyć się z obcymi adresami (blokada bezpieczeństwa claude.ai). Może za to korzystać
z Twoich **konektorów** claude.ai. Dlatego Worker dodasz raz jako własny konektor — tak jak dodaje się np. Google Drive.

## Ile to kosztuje (miesięcznie)

| pozycja                              | koszt                                                                | skąd                             |
| ------------------------------------ | -------------------------------------------------------------------- | -------------------------------- |
| Cloudflare (Worker + Durable Object) | **0 USD** — plan darmowy wystarcza z dużym zapasem                   | limity planu Free, tabela niżej  |
| GitHub Actions (minuty serwerów)     | ok. **1 USD na książkę**, mieści się w darmowej puli                 | wyliczenie niżej                 |
| Claude API (właściwe przetwarzanie)  | ok. **0,41 USD za batch ≈ 10,9 USD za książkę** (tryb lite + Sonnet) | podsumowanie testów z 03.12.2026 |

Koszt samego Workera to zero. Prawie cały koszt to Claude API, tak samo jak przy ręcznym uruchamianiu.

Limity planu darmowego Cloudflare (dokumentacja pobrana 03.12.2026):

| co                                     | limit Free                            | nasze użycie                                            | źródło                                                              |
| -------------------------------------- | ------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------- |
| zapytania do Workera                   | 100 000 na dobę                       | kilkaset na dobę                                        | https://developers.cloudflare.com/workers/platform/limits/          |
| czas procesora                         | 10 ms na zapytanie                    | Worker nie analizuje dużych plików, tylko je przekazuje | jw.                                                                 |
| zapytania wychodzące                   | 50 na zapytanie                       | najwyżej ok. 7                                          | jw.                                                                 |
| Durable Objects (tylko magazyn SQLite) | 100 000 zapytań i 13 000 GB-s na dobę | kilka zapytań na jedno zgłoszenie postępu               | https://developers.cloudflare.com/durable-objects/platform/pricing/ |
| zapisy wierszy / dane                  | 100 000 na dobę / 5 GB                | kilkanaście wierszy na zgłoszenie / kilka KB            | jw.                                                                 |

Po przekroczeniu limitu Free Cloudflare **nie pobiera opłaty**, tylko odrzuca kolejne zapytania do północy UTC.
Plan płatny Workers kosztuje 5 USD/mies. i nie jest potrzebny.

GitHub Actions (wyliczenie): przebieg trybu lite dla rozdziału 2 (342 zdania) trwał ok. 4,5 min (przebieg 47066083510).
Batch ma ok. 250 zdań, więc licząc z zapasem ok. 5–6 min rozliczanych na batch × 0,006 USD/min ≈ 0,03–0,04 USD.
Książka „Ania z Zielonego Wzgórza” to ok. 28 batchy ≈ 1 USD. Plan GitHub Free ma 12 USD darmowej puli miesięcznie
na repozytoria prywatne (https://docs.github.com/billing/concepts/product-billing/github-actions). Jeśli masz inny plan GitHuba — pula jest większa.

Dzienne bezpieczniki w Workerze (możesz zmienić w `wrangler.toml`): najwyżej 12 batchy na dobę i najwyżej 5 USD szacowanego kosztu
na dobę (12 × 0,41 = 4,92 USD), najwyżej 3 batche naraz.

## Co zrobisz sam, a co Claude

| krok                                                           | kto                                                                                                  | ile czasu |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | --------- |
| 1. Konto Cloudflare                                            | **Ty** (e-mail, hasło, potwierdzenie)                                                                | 3 min     |
| 2. Token GitHub                                                | **Ty** (wymaga logowania do GitHuba)                                                                 | 3 min     |
| 3. Wdrożenie (komendy w Terminalu)                             | **Ty** wklejasz komendy albo Claude w Claude Code na Twoim Macu, po Twoim zalogowaniu w przeglądarce | 5 min     |
| 4. Konektor w claude.ai                                        | **Ty** (ustawienia konta)                                                                            | 2 min     |
| 5. Podpięcie aplikacji do konektora                            | **Claude** (aktualizacja artefaktu); Ty klikasz „Zezwól” przy pierwszym użyciu                       | —         |
| 6. Test bez kosztów, potem włączenie prawdziwego przetwarzania | Claude przygotowuje, **Ty** decydujesz o włączeniu płatnego trybu                                    | 5 min     |

Claude nie może za Ciebie: założyć konta, zalogować się do Cloudflare/GitHuba, utworzyć tokenu, dodać konektora w ustawieniach
claude.ai ani kliknąć zgody w aplikacji.

---

## Krok 1. Konto Cloudflare (darmowe)

1. Wejdź na https://dash.cloudflare.com/sign-up i załóż konto (e-mail + hasło), potwierdź e-mail.
2. Karta płatnicza **nie** jest potrzebna dla tego Workera (nie używamy R2 ani planu płatnego).
3. W panelu wejdź w **Workers & Pages**. Przy pierwszym wejściu Cloudflare może poprosić o wybór nazwy subdomeny
   `workers.dev` (np. `marcin-eg`). Worker będzie potem pod adresem `https://eg-batches.<twoja-subdomena>.workers.dev`.
   Subdomenę można zmienić później (Workers & Pages → Your subdomain → Change).

## Krok 2. Token GitHub (tylko do tego jednego repozytorium)

1. GitHub → zdjęcie profilu → **Settings** → **Developer settings** → **Personal access tokens** → **Fine-grained tokens**
   → **Generate new token**.
2. **Token name:** `eg-batches-worker`. **Expiration:** np. rok — wpisz sobie przypomnienie w kalendarzu (po wygaśnięciu aplikacja
   przestanie zlecać przetwarzanie, trzeba będzie wstawić nowy token poleceniem z kroku 3.5).
3. **Repository access:** _Only select repositories_ → `mchwalik/education-game`.
4. **Permissions → Repository permissions:**
   - **Actions:** _Read and write_ (uruchamianie workflow),
   - **Contents:** _Read-only_ (czytanie manifestu i batchy z gałęzi `books`),
   - **Metadata:** _Read-only_ — GitHub dodaje je sam.
     Nic więcej nie zaznaczaj.
5. **Generate token** i skopiuj go (zaczyna się od `github_pat_`). GitHub pokazuje go tylko raz. Nie wklejaj go do czatu —
   wkleisz go tylko w Terminalu w kroku 3.5.

## Krok 3 (wariant zalecany). Wdrożenie przez Cloudflare Workers Builds z repozytorium GitHub

Cloudflare sam buduje i wdraża Workera po każdym pushu do `main` — bez Terminala. Ustawienia (Workers & Pages → Create →
Import a repository → `mchwalik/education-game`):

| pole                                   | wartość                                                                                       |
| -------------------------------------- | --------------------------------------------------------------------------------------------- |
| Project / Worker name                  | `eg-batches` (musi być równe `name` w `wrangler.toml`)                                        |
| Production branch                      | `main`                                                                                        |
| Root directory (Advanced → Path)       | `services/batches`                                                                            |
| Build command                          | `npm ci -w @eg/batches && npm run build -w @eg/play`                                          |
| Deploy command                         | `npx wrangler deploy`                                                                         |
| Non-production branch deploy command   | puste / wyłączone (wdrażamy tylko z `main`)                                                   |
| Build watch paths (jeśli jest to pole) | `services/batches/*`, `apps/play/*` — inaczej zmiana PWA nie wdroży Workera, a pipeline'u tak |

Dlaczego tak: `services/batches` jest pakietem monorepo (npm workspaces). `npm ci -w @eg/batches` uruchomione w tym katalogu
instaluje dokładne wersje z `package-lock.json` w katalogu głównym repo (sprawdzone 03.12.2026 na czystym klonie: potem
`npx wrangler deploy --dry-run` buduje Worker 34,6 KiB z Durable Object `COORD`). Sam katalog skopiowany poza repo (bez
lockfile'a) nie instaluje się zwykłym `npm install` (konflikt peer dependencies vitest — tylko narzędzia testowe).

Ważne przy Workers Builds:

- Zmienne z `[vars]` w `wrangler.toml` nadpisują przy każdym wdrożeniu wartości wpisane w panelu. **Włączenie płatnego
  przetwarzania = zmiana `DISPATCH_MOCK = "false"` w `wrangler.toml` na `main`** (commit), nie w panelu.
- Sekrety (`GITHUB_TOKEN`, `MCP_PATH_SECRET`, `REST_TOKEN`) ustawia się raz w panelu Workera (Settings → Variables and
  Secrets → typ _Secret_) albo `npx wrangler secret put` — wdrożenia ich nie kasują.
- Migracja Durable Object (`[[migrations]] tag = "v1"`) wykona się przy pierwszym wdrożeniu.

## Krok 3 (wariant ręczny). Wdrożenie (Terminal na Macu)

Potrzebny jest Node.js 22 lub nowszy (`node -v`). W katalogu z repozytorium `education-game`:

```bash
# 3.1 pobranie gałęzi z Workerem (do czasu scalenia z main)
git checkout main && git pull

# 3.2 instalacja narzędzi (raz)
npm install

# 3.3 logowanie do Cloudflare — otworzy się przeglądarka, kliknij „Allow”
cd services/batches
npx wrangler login

# 3.4 pierwsze wdrożenie (tworzy Workera i jego Durable Object)
npx wrangler deploy
#    -> na końcu wypisze adres, np. https://eg-batches.marcin-eg.workers.dev  (zapisz go)

# 3.5 sekrety — każde polecenie poprosi o wartość (wklej i Enter); nic nie trafia do plików
npx wrangler secret put GITHUB_TOKEN        # token z kroku 2
openssl rand -hex 32                        # wygeneruje losowy ciąg - skopiuj go
npx wrangler secret put MCP_PATH_SECRET     # wklej ten losowy ciąg (to część tajnego adresu konektora)
openssl rand -hex 24                        # drugi losowy ciąg - do testów curl-em
npx wrangler secret put REST_TOKEN          # wklej drugi ciąg
```

Sekrety działają od razu, bez ponownego `deploy`. Zachowaj `MCP_PATH_SECRET` i `REST_TOKEN` w menedżerze haseł.

Gdyby Claude miał zrobić kroki 3.1–3.4 za Ciebie (Claude Code na Twoim Macu): Ty uruchamiasz tylko `npx wrangler login`
i klikasz „Allow” w przeglądarce, resztę Claude wykona sam. Kroku 3.5 z tokenem GitHub nie zlecaj — wklej go sam.

### Sprawdzenie (darmowe)

```bash
ADRES=https://eg-batches.<twoja-subdomena>.workers.dev
curl $ADRES/v1/health
#   {"ok":true,"service":"eg-batches",...}
curl -H "Authorization: Bearer <REST_TOKEN>" $ADRES/v1/books/45/manifest | head -c 300
#   początek manifestu książki 45; 404 "manifest_not_found" = na gałęzi books nie ma jeszcze manifestu z batchami
```

## Krok 4. Konektor w claude.ai

1. claude.ai → **Settings** → **Connectors** → **Add custom connector** (dostępne w planie Max).
2. **Name:** `Education game batches` (dokładnie ta nazwa — aplikacja szuka konektora po nazwie).
3. **URL:** `https://eg-batches.<twoja-subdomena>.workers.dev/mcp/<MCP_PATH_SECRET>`
4. Logowanie: **No sign-in** (bez logowania). Adres zawiera tajny ciąg, a Worker dodatkowo przyjmuje połączenia tylko
   z adresów serwerów Anthropic.
5. Zapisz. Konektor powinien pokazać 4 narzędzia: `book_progress`, `book_manifest`, `book_batch`, `book_status`.
6. Szybki test w zwykłym czacie: „Użyj konektora Education game batches i pokaż book_status dla książki 45”.

Gdyby konektor się nie łączył: w Terminalu `npx wrangler tail` pokaże na żywo, co dociera do Workera. Wpis `mcp forbidden_ip`
oznacza, że Anthropic łączy się z innego adresu niż w dokumentacji — wtedy w `wrangler.toml` ustaw
`MCP_ALLOWED_CIDRS = "*"` i `npx wrangler deploy` (ochronę nadal daje tajny adres).

## Krok 5. Podpięcie aplikacji (robi Claude)

Claude dopisuje do artefaktu „Education game” uprawnienie do konektora (`mcp`: serwer `Education game batches`,
narzędzia `book_progress`, `book_manifest`, `book_batch`) i kod, który:

- przy otwarciu książki i przy wejściu w nowy batch woła `book_progress` z numerem ostatnio przeczytanego zdania,
- co ok. 30 s odświeża `book_manifest`, żeby zobaczyć, które batche są gotowe,
- pobiera gotowe batche narzędziem `book_batch` (w kawałkach) i skleja je z poprzednimi.

Przy pierwszym użyciu claude.ai zapyta Cię, czy aplikacja może korzystać z konektora — kliknij **Zezwól**.

## Krok 6. Test bez kosztów, potem prawdziwe przetwarzanie

Po wdrożeniu Worker jest w **trybie bezpiecznym** (`DISPATCH_MOCK = "true"` w `wrangler.toml`): uruchamia workflow z atrapą
modelu — 0 USD, nic nie trafia na gałąź `books`. Test:

```bash
curl -X POST -H "Authorization: Bearer <REST_TOKEN>" -H "content-type: application/json" \
  -d '{"sentence_id":null}' $ADRES/v1/books/45/progress
#   202 {"requested":[...], ...}  -> w GitHub: zakładka Actions, nowy przebieg "book" z mock = true
curl -X POST ... (to samo drugi raz)
#   202 {"requested":[], "in_progress":[...]}  -> nic nie uruchomiono drugi raz
```

Prawdziwe przetwarzanie (**płatne**, ok. 0,41 USD za batch z kredytu Claude API): w `services/batches/wrangler.toml`
zmień `DISPATCH_MOCK = "false"` i uruchom `npx wrangler deploy`. **Pierwsze zgłoszenie postępu po tej zmianie = pierwszy koszt.**
Wcześniej workflow `book.yml` musi obsługiwać wejście `batches` (praca równoległa B1/B2) — inaczej GitHub odrzuci uruchomienie
(Worker zwróci wtedy błąd `dispatch_failed` i nic nie zapłacisz).

## Zmiana ustawień później

Wszystko w `services/batches/wrangler.toml`, sekcja `[vars]`, potem `npx wrangler deploy`:

- `ALLOWED_BOOKS` — numery książek po przecinku, np. `"45,1342"`; książka spoza listy jest odrzucana,
- `MAX_BATCHES_PER_DAY`, `MAX_USD_PER_DAY`, `MAX_BATCHES_PER_CALL` — bezpieczniki kosztów,
- `LOCK_TTL_SECONDS` — po ilu sekundach batch, który wciąż czeka (np. po nieudanym przebiegu), może być zlecony ponownie.

Nowy token GitHub: `npx wrangler secret put GITHUB_TOKEN`. Wyłączenie wszystkiego: w panelu Cloudflare
Workers & Pages → eg-batches → Settings → Delete, albo usunięcie konektora w claude.ai.

## Czego nie udało się ustalić (sprawdzimy po wdrożeniu)

- Jak duży wynik narzędzia przyjmuje konektor w artefakcie. Batch ma ok. 0,5–1 MB, dlatego `book_batch` oddaje go w kawałkach po
  ok. 256 tys. znaków (`MCP_CHUNK_CHARS`); jeśli konektor odrzuci kawałek, zmniejszymy tę liczbę.
- Ile czasu GitHub potrzebuje od zlecenia do startu przebiegu (dokumentacja nie podaje). Worker zleca w ułamku sekundy;
  start przebiegu i ok. 4–5 min przetwarzania batcha dochodzą do tego — dlatego Worker zleca zawsze 2 batche do przodu.
- Czy konektory claude.ai łączą się wyłącznie z adresów IPv4 podanych w dokumentacji Anthropic (patrz krok 4, `wrangler tail`).
