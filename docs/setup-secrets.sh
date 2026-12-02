#!/usr/bin/env bash
# Education game - ustawienie sekretow w GitHub Actions i w Cloudflare Workerze (macOS, bash 3.2+).
#
# Uruchamia Marcin w Terminalu, z katalogu glownego repozytorium:   bash docs/setup-secrets.sh
# Skrypt pyta o wartosci (ukryte wpisywanie, read -s) i ustawia je przez standardowe wejscie:
#   gh secret set <NAZWA> --repo <wlasciciel/repo>        (GitHub Actions)
#   npx wrangler secret put <NAZWA>                       (Worker eg-api, katalog services/api)
# Wartosci NIE trafiaja do plikow, do historii polecenia, do argumentow procesow ani na ekran.
#
# Idempotentny: sekret, ktory juz istnieje, jest pomijany (chyba ze --rotate NAZWA albo --rotate-all).
# Wyjatki, ktore wymuszaja zgodnosc obu stron:
#   - PIPELINE_TOKEN: ustawiany ZAWSZE w obu miejscach naraz (najpierw Worker, potem GitHub). Gdy poprzedni przebieg
#     zatrzymal sie po Workerze (znacznik w ~/.local/state), kolejny przebieg sam generuje nowy token dla obu stron.
#   - CF_ACCESS_CLIENT_ID i CF_ACCESS_CLIENT_SECRET: para (service token pipeline'u), ustawiana razem.
# Opcje:   --rotate NAZWA   (mozna powtarzac)   wymusza ponowne ustawienie wskazanego sekretu
#          --rotate-all                          wymusza ponowne ustawienie wszystkich
#          --repo wlasciciel/repo                gdy nie da sie wykryc repozytorium z git remote
#          --dry-run                             tylko sprawdza stan, niczego nie ustawia
#
# Wartosci NIEtajne (API_BASE_URL, ACCESS_AUD, ACCESS_TEAM_DOMAIN, ALLOWED_EMAILS, AUDIO_SERVICE_CLIENT_ID) moga byc podane zmiennymi srodowiskowymi
# o tych samych nazwach (np. przez Claude'a); jesli ich brak, skrypt zapyta (widoczne wpisywanie).
# AUDIO_SERVICE_CLIENT_ID (Client ID OSOBNEGO service tokenu do PUT /v1/audio/*) jest opcjonalny: ustawiany tylko, gdy podany.
#
# Nazwy zgodne z: services/api/wrangler.toml (sekrety Workera), .github/workflows/book.yml (secrets.*).
set -euo pipefail
umask 077

ROTATE_ALL=0
DRY_RUN=0
REPO=""
ROTATE_LIST=" "

while [ $# -gt 0 ]; do
  case "$1" in
    --rotate-all) ROTATE_ALL=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --rotate)
      shift
      [ $# -gt 0 ] || { echo "Brak nazwy po --rotate" >&2; exit 2; }
      ROTATE_LIST="$ROTATE_LIST$1 "
      ;;
    --repo)
      shift
      [ $# -gt 0 ] || { echo "Brak wartosci po --repo" >&2; exit 2; }
      REPO="$1"
      ;;
    -h | --help)
      sed -n '2,28p' "$0"
      exit 0
      ;;
    *)
      echo "Nieznana opcja: $1" >&2
      exit 2
      ;;
  esac
  shift
done

say() { printf '%s\n' "$*"; }
die() { printf 'BLAD: %s\n' "$*" >&2; exit 1; }

# --- 1. Wymagane narzedzia i logowanie ------------------------------------------------------
command -v gh >/dev/null 2>&1 || die "Brak 'gh' (GitHub CLI). Zainstaluj: brew install gh, potem: gh auth login"
command -v node >/dev/null 2>&1 || die "Brak 'node' (Node 22, plik .nvmrc)."
command -v npx >/dev/null 2>&1 || die "Brak 'npx' (instalowany razem z Node)."
command -v openssl >/dev/null 2>&1 || die "Brak 'openssl'."

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
API_DIR="$ROOT/services/api"
[ -f "$API_DIR/wrangler.toml" ] || die "Nie znaleziono $API_DIR/wrangler.toml (uruchom z repozytorium Education game)."
[ -d "$ROOT/node_modules/wrangler" ] || [ -d "$API_DIR/node_modules/wrangler" ] \
  || die "Brak zainstalowanego wranglera. Najpierw: npm install (w katalogu glownym repozytorium)."

gh auth status >/dev/null 2>&1 || die "GitHub CLI niezalogowany. Uruchom: gh auth login"

wr() { (cd "$API_DIR" && npx --no-install wrangler "$@"); }

wr whoami >/dev/null 2>&1 || die "Wrangler niezalogowany. Uruchom: cd services/api && npx wrangler login (kliknij Allow w przegladarce)"

if [ -z "$REPO" ]; then
  REPO="$(cd "$ROOT" && gh repo view --json nameWithOwner --jq .nameWithOwner 2>/dev/null || true)"
fi
[ -n "$REPO" ] || die "Nie wykryto repozytorium GitHub. Podaj: --repo wlasciciel/repo"
case "$REPO" in
  */*) ;;
  *) die "Niepoprawna nazwa repozytorium: '$REPO' (oczekiwano wlasciciel/repo)" ;;
esac

say "Repozytorium GitHub: $REPO"
say "Worker (wrangler.toml): $(sed -n 's/^name *= *"\(.*\)"/\1/p' "$API_DIR/wrangler.toml" | head -n1)"
[ "$DRY_RUN" -eq 1 ] && say "(tryb --dry-run: nic nie zostanie ustawione)"

# --- 2. Stan istniejacych sekretow ----------------------------------------------------------
GH_NAMES="$(gh secret list --repo "$REPO" --json name --jq '.[].name' 2>/dev/null || true)"
WR_LIST="$(wr secret list 2>/dev/null || true)"
if [ -z "$WR_LIST" ]; then
  say "UWAGA: nie udalo sie odczytac listy sekretow Workera (Worker jeszcze nie wdrozony?)."
  say "       'wrangler secret put' moze zapytac o utworzenie Workera - odpowiedz twierdzaco, albo najpierw wykonaj: npx wrangler deploy"
fi

has_gh() { printf '%s\n' "$GH_NAMES" | grep -qx -- "$1"; }
has_wr() { printf '%s\n' "$WR_LIST" | grep -qw -- "$1"; }
wants_rotate() { [ "$ROTATE_ALL" -eq 1 ] || case "$ROTATE_LIST" in *" $1 "*) return 0 ;; *) return 1 ;; esac; }

# set_gh NAZWA  (wartosc z zmiennej SECRET_VALUE, przez stdin)
set_gh() {
  [ "$DRY_RUN" -eq 1 ] && { say "  [dry-run] gh secret set $1"; return 0; }
  printf '%s' "$SECRET_VALUE" | gh secret set "$1" --repo "$REPO" >/dev/null || die "gh secret set $1 nie powiodlo sie"
  say "  GitHub: ustawiono $1"
}
set_wr() {
  [ "$DRY_RUN" -eq 1 ] && { say "  [dry-run] wrangler secret put $1"; return 0; }
  printf '%s' "$SECRET_VALUE" | wr secret put "$1" >/dev/null 2>&1 || die "wrangler secret put $1 nie powiodlo sie"
  say "  Cloudflare: ustawiono $1"
}

# prompt_hidden ZMIENNA "opis"  -> wczytuje bez echa; pusta wartosc = blad
prompt_hidden() {
  local __v=""
  printf '%s: ' "$2" >&2
  IFS= read -r -s __v || true
  printf '\n' >&2
  [ -n "$__v" ] || die "Pusta wartosc dla: $2"
  # shellcheck disable=SC2229
  printf -v "$1" '%s' "$__v"
}
# prompt_visible ZMIENNA "opis" -> dla wartosci nietajnych; uzywa zmiennej srodowiskowej, jesli jest ustawiona
prompt_visible() {
  local __cur="${!1:-}" __v=""
  if [ -n "$__cur" ]; then return 0; fi
  printf '%s: ' "$2" >&2
  IFS= read -r __v || true
  [ -n "$__v" ] || die "Pusta wartosc dla: $2"
  printf -v "$1" '%s' "$__v"
}

PENDING_FILE="${XDG_STATE_HOME:-$HOME/.local/state}/eg-setup-secrets.pipeline-token.pending"
SECRET_VALUE=""
cleanup() { SECRET_VALUE=""; ANTHROPIC_API_KEY_IN=""; DISPATCH_TOKEN_IN=""; CF_ID_IN=""; CF_SECRET_IN=""; }
trap cleanup EXIT

# --- 2b. Wartosci znane z wdrozenia (plik .secrets/cloudflare.env, ignorowany przez git) -----
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ -f "$REPO_ROOT/.secrets/cloudflare.env" ]; then
  say "Wczytuje tokeny uslugowe z .secrets/cloudflare.env"
  # shellcheck disable=SC1091
  set -a; . "$REPO_ROOT/.secrets/cloudflare.env"; set +a
  AUDIO_SERVICE_CLIENT_ID="${AUDIO_SERVICE_CLIENT_ID:-${AUDIO_CF_ACCESS_CLIENT_ID:-}}"
fi
ACCESS_AUD="${ACCESS_AUD:-66a6ee8ca9c25d972ae79a6eab366abc14c1544a8da12bdfa3f3bfebf72f3f58}"
ACCESS_TEAM_DOMAIN="${ACCESS_TEAM_DOMAIN:-billowing-bird-a616.cloudflareaccess.com}"
API_BASE_URL="${API_BASE_URL:-https://eg-api.eg-marcin.workers.dev}"
ALLOWED_EMAILS="${ALLOWED_EMAILS:-marcin.chwalik@gmail.com}"

# --- 3. Sekrety wspolne: PIPELINE_TOKEN (generowany, ustawiany w obu miejscach naraz) --------
say ""
say "[1/9] PIPELINE_TOKEN (generowany automatycznie; GitHub + Worker)"
PENDING=0
[ -f "$PENDING_FILE" ] && PENDING=1
if has_gh PIPELINE_TOKEN && has_wr PIPELINE_TOKEN && ! wants_rotate PIPELINE_TOKEN && [ "$PENDING" -eq 0 ]; then
  say "  juz ustawiony w obu miejscach - pomijam (aby wygenerowac nowy: --rotate PIPELINE_TOKEN)"
else
  [ "$PENDING" -eq 1 ] && say "  poprzedni przebieg zatrzymal sie w polowie - generuje nowy token dla obu stron"
  if [ "$DRY_RUN" -eq 1 ]; then
    SECRET_VALUE="dry-run"
  else
    SECRET_VALUE="$(openssl rand -hex 32)"
    # znacznik PRZED pierwszym zapisem: jesli cos padnie miedzy Workerem a GitHubem, nastepny przebieg naprawi rozjazd
    mkdir -p "$(dirname "$PENDING_FILE")"
    : >"$PENDING_FILE"
    trap 'say "PIPELINE_TOKEN: Worker i GitHub moga miec ROZNE wartosci. Uruchom ponownie skrypt (albo: --rotate PIPELINE_TOKEN)." >&2; cleanup' EXIT
  fi
  set_wr PIPELINE_TOKEN
  set_gh PIPELINE_TOKEN
  SECRET_VALUE=""
  if [ "$DRY_RUN" -eq 0 ]; then
    rm -f "$PENDING_FILE"
    trap cleanup EXIT
  fi
fi

# --- 4. Klucz Anthropic (tylko GitHub) -----------------------------------------------------
say ""
say "[2/9] ANTHROPIC_API_KEY (tylko GitHub Actions)"
if has_gh ANTHROPIC_API_KEY && ! wants_rotate ANTHROPIC_API_KEY; then
  say "  juz ustawiony - pomijam (nowy klucz: --rotate ANTHROPIC_API_KEY)"
else
  if [ "$DRY_RUN" -eq 1 ]; then
    SECRET_VALUE="dry-run"
  else
    prompt_hidden ANTHROPIC_API_KEY_IN "Wklej klucz API Anthropic (wpisywanie ukryte)"
    SECRET_VALUE="$ANTHROPIC_API_KEY_IN"
  fi
  set_gh ANTHROPIC_API_KEY
  SECRET_VALUE=""
  ANTHROPIC_API_KEY_IN=""
fi

# --- 5. Token GitHub do repository_dispatch (tylko Worker) ---------------------------------
say ""
say "[3/9] GITHUB_DISPATCH_TOKEN (tylko Worker)"
if has_wr GITHUB_DISPATCH_TOKEN && ! wants_rotate GITHUB_DISPATCH_TOKEN; then
  say "  juz ustawiony - pomijam (nowy token: --rotate GITHUB_DISPATCH_TOKEN)"
else
  if [ "$DRY_RUN" -eq 1 ]; then
    SECRET_VALUE="dry-run"
  else
    prompt_hidden DISPATCH_TOKEN_IN "Wklej token GitHub do repository_dispatch (wpisywanie ukryte)"
    SECRET_VALUE="$DISPATCH_TOKEN_IN"
  fi
  set_wr GITHUB_DISPATCH_TOKEN
  SECRET_VALUE=""
  DISPATCH_TOKEN_IN=""
fi

# --- 6. Wartosci nietajne: GITHUB_REPO, ACCESS_AUD, ACCESS_TEAM_DOMAIN (Worker), API_BASE_URL (GitHub)
say ""
say "[4/9] GITHUB_REPO (Worker) = $REPO"
if has_wr GITHUB_REPO && ! wants_rotate GITHUB_REPO; then
  say "  juz ustawiony - pomijam"
else
  SECRET_VALUE="$REPO"
  set_wr GITHUB_REPO
  SECRET_VALUE=""
fi

say ""
say "[5/9] ACCESS_AUD (Worker) - znacznik AUD aplikacji Cloudflare Access (nietajny; zmienna ACCESS_AUD lub wpisz)"
if has_wr ACCESS_AUD && ! wants_rotate ACCESS_AUD; then
  say "  juz ustawiony - pomijam"
else
  [ "$DRY_RUN" -eq 1 ] && ACCESS_AUD="${ACCESS_AUD:-dry-run}"
  prompt_visible ACCESS_AUD "ACCESS_AUD"
  SECRET_VALUE="$ACCESS_AUD"
  set_wr ACCESS_AUD
  SECRET_VALUE=""
fi

say ""
say "[6/9] ACCESS_TEAM_DOMAIN (Worker) - np. nazwa.cloudflareaccess.com (bez https://)"
if has_wr ACCESS_TEAM_DOMAIN && ! wants_rotate ACCESS_TEAM_DOMAIN; then
  say "  juz ustawiony - pomijam"
else
  [ "$DRY_RUN" -eq 1 ] && ACCESS_TEAM_DOMAIN="${ACCESS_TEAM_DOMAIN:-dry-run}"
  prompt_visible ACCESS_TEAM_DOMAIN "ACCESS_TEAM_DOMAIN"
  ACCESS_TEAM_DOMAIN="${ACCESS_TEAM_DOMAIN#https://}"
  ACCESS_TEAM_DOMAIN="${ACCESS_TEAM_DOMAIN%/}"
  SECRET_VALUE="$ACCESS_TEAM_DOMAIN"
  set_wr ACCESS_TEAM_DOMAIN
  SECRET_VALUE=""
fi

say ""
say "[7/9] API_BASE_URL (GitHub) - adres Workera, np. https://eg.twojadomena.pl (bez koncowego /)"
if has_gh API_BASE_URL && ! wants_rotate API_BASE_URL; then
  say "  juz ustawiony - pomijam"
else
  [ "$DRY_RUN" -eq 1 ] && API_BASE_URL="${API_BASE_URL:-dry-run}"
  prompt_visible API_BASE_URL "API_BASE_URL"
  API_BASE_URL="${API_BASE_URL%/}"
  case "$API_BASE_URL" in
    https://* | dry-run) ;;
    *) die "API_BASE_URL musi zaczynac sie od https://" ;;
  esac
  SECRET_VALUE="$API_BASE_URL"
  set_gh API_BASE_URL
  SECRET_VALUE=""
fi

say ""
say "[8/9] CF_ACCESS_CLIENT_ID + CF_ACCESS_CLIENT_SECRET (GitHub) - service token Access dla pipeline'u (para, ustawiana razem)"
if has_gh CF_ACCESS_CLIENT_ID && has_gh CF_ACCESS_CLIENT_SECRET && ! wants_rotate CF_ACCESS_CLIENT_ID && ! wants_rotate CF_ACCESS_CLIENT_SECRET; then
  say "  juz ustawione - pomijam (nowa para: --rotate CF_ACCESS_CLIENT_ID)"
else
  if [ "$DRY_RUN" -eq 1 ]; then
    CF_ID_IN="dry-run"
    CF_SECRET_IN="dry-run"
  else
    if [ -n "${CF_ACCESS_CLIENT_ID:-}" ] && [ -n "${CF_ACCESS_CLIENT_SECRET:-}" ]; then
      CF_ID_IN="$CF_ACCESS_CLIENT_ID"; CF_SECRET_IN="$CF_ACCESS_CLIENT_SECRET"
      say "  wartosci z .secrets/cloudflare.env"
    else
      prompt_hidden CF_ID_IN "Wklej Client ID service tokenu Access (pipeline; wpisywanie ukryte)"
      prompt_hidden CF_SECRET_IN "Wklej Client Secret service tokenu Access (pipeline; wpisywanie ukryte)"
    fi
  fi
  SECRET_VALUE="$CF_ID_IN"
  set_gh CF_ACCESS_CLIENT_ID
  SECRET_VALUE="$CF_SECRET_IN"
  set_gh CF_ACCESS_CLIENT_SECRET
  SECRET_VALUE=""
  CF_ID_IN=""
  CF_SECRET_IN=""
fi

say ""
say "[9/9] ALLOWED_EMAILS (Worker) - dozwolone e-maile po przecinku (bez niej API odmawia, 503); AUDIO_SERVICE_CLIENT_ID (opcjonalnie)"
if has_wr ALLOWED_EMAILS && ! wants_rotate ALLOWED_EMAILS; then
  say "  ALLOWED_EMAILS juz ustawiony - pomijam (nowa lista: --rotate ALLOWED_EMAILS)"
else
  [ "$DRY_RUN" -eq 1 ] && ALLOWED_EMAILS="${ALLOWED_EMAILS:-dry-run}"
  prompt_visible ALLOWED_EMAILS "ALLOWED_EMAILS"
  SECRET_VALUE="$ALLOWED_EMAILS"
  set_wr ALLOWED_EMAILS
  SECRET_VALUE=""
fi
if [ -n "${AUDIO_SERVICE_CLIENT_ID:-}" ]; then
  if has_wr AUDIO_SERVICE_CLIENT_ID && ! wants_rotate AUDIO_SERVICE_CLIENT_ID; then
    say "  AUDIO_SERVICE_CLIENT_ID juz ustawiony - pomijam"
  else
    SECRET_VALUE="$AUDIO_SERVICE_CLIENT_ID"
    set_wr AUDIO_SERVICE_CLIENT_ID
    SECRET_VALUE=""
  fi
else
  say "  AUDIO_SERVICE_CLIENT_ID: pominiety (opcjonalny; podaj zmienna srodowiskowa, gdy utworzysz osobny service token do audio)"
fi

say ""
say "Gotowe. Sprawdzenie (tylko nazwy, bez wartosci):"
say "  gh secret list --repo $REPO"
say "  (cd services/api && npx wrangler secret list)"
say ""
say "Zmienne repozytorium (nietajne): model i limit tokenow na przebieg"
if [ "$DRY_RUN" -eq 1 ]; then
  say "  [dry-run] gh variable set EG_LLM_MODEL / EG_TOKEN_BUDGET"
else
  gh variable set EG_LLM_MODEL --repo "$REPO" --body "${EG_LLM_MODEL:-claude-sonnet-5-5}" >/dev/null || die "gh variable set EG_LLM_MODEL"
  gh variable set EG_TOKEN_BUDGET --repo "$REPO" --body "${EG_TOKEN_BUDGET:-20000000}" >/dev/null || die "gh variable set EG_TOKEN_BUDGET"
  say "  EG_LLM_MODEL=${EG_LLM_MODEL:-claude-sonnet-5-5}, EG_TOKEN_BUDGET=${EG_TOKEN_BUDGET:-20000000}"
fi
