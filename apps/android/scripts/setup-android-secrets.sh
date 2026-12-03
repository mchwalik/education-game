#!/usr/bin/env bash
# Education game (Android) - ustawienie 4 sekretow podpisu AAB w GitHub Actions (macOS, bash 3.2+).
#
# Uruchamia Marcin w Terminalu, z katalogu glownego repozytorium:
#   bash apps/android/scripts/setup-android-secrets.sh [--keystore SCIEZKA] [--alias NAZWA] [--repo wlasciciel/repo]
#                                                      [--separate-key-password] [--rotate] [--dry-run]
# Ustawia (WYLACZNIE przez standardowe wejscie `gh secret set`; nic nie trafia do plikow, argumentow procesow ani na ekran):
#   ANDROID_UPLOAD_KEYSTORE_BASE64     - plik keystore zakodowany base64 (jedna linia)
#   ANDROID_UPLOAD_KEYSTORE_PASSWORD   - haslo magazynu kluczy (wpisujesz ukryte, read -s)
#   ANDROID_UPLOAD_KEY_ALIAS           - alias klucza (domyslnie: upload)
#   ANDROID_UPLOAD_KEY_PASSWORD        - haslo klucza (domyslnie takie samo jak magazynu - dla PKCS12 tak ma byc;
#                                        --separate-key-password pyta o osobne)
# Idempotentny: istniejace sekrety sa pomijane, chyba ze --rotate.
# Gdy nie ma pliku keystore w domyslnym miejscu (~/.eg-android/upload.keystore), skrypt sam go generuje (keytool zapyta
# dwa razy o NOWE haslo; RSA 2048, 30 lat, alias upload). Kopie keystore i hasla trzymasz poza repozytorium.
# Instrukcja krok po kroku: docs/ANDROID-KLUCZ.md.
set -euo pipefail
umask 077

KEYSTORE="${HOME}/.eg-android/upload.keystore"
ALIAS="upload"
REPO=""
SEPARATE=0
ROTATE=0
DRY_RUN=0

while [ $# -gt 0 ]; do
  case "$1" in
    --keystore) shift; [ $# -gt 0 ] || { echo "Brak sciezki po --keystore" >&2; exit 2; }; KEYSTORE="$1" ;;
    --alias) shift; [ $# -gt 0 ] || { echo "Brak nazwy po --alias" >&2; exit 2; }; ALIAS="$1" ;;
    --repo) shift; [ $# -gt 0 ] || { echo "Brak wartosci po --repo" >&2; exit 2; }; REPO="$1" ;;
    --separate-key-password) SEPARATE=1 ;;
    --rotate) ROTATE=1 ;;
    --dry-run) DRY_RUN=1 ;;
    -h | --help) sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "Nieznana opcja: $1" >&2; exit 2 ;;
  esac
  shift
done

say() { printf '%s\n' "$*"; }
die() { printf 'BLAD: %s\n' "$*" >&2; exit 1; }

command -v gh >/dev/null 2>&1 || die "Brak 'gh' (GitHub CLI). Zainstaluj: brew install gh, potem: gh auth login"
# Na macOS /usr/bin/keytool istnieje zawsze, ale bez JDK to tylko atrapa ("Unable to locate a Java Runtime") - sprawdzamy, czy dziala.
keytool -help >/dev/null 2>&1 || die "Brak dzialajacego 'keytool' (JDK). Zainstaluj: brew install --cask temurin@17"
command -v base64 >/dev/null 2>&1 || die "Brak 'base64'."
gh auth status >/dev/null 2>&1 || die "GitHub CLI niezalogowany. Uruchom: gh auth login"
DEFAULT_KEYSTORE="${HOME}/.eg-android/upload.keystore"
if [ ! -f "$KEYSTORE" ]; then
  [ "$KEYSTORE" = "$DEFAULT_KEYSTORE" ] || die "Nie ma pliku keystore: $KEYSTORE (podaj poprawna sciezke w --keystore)"
  [ "$DRY_RUN" -eq 0 ] || die "Nie ma pliku keystore: $KEYSTORE (w trybie --dry-run nie generuje nowego)"
  say "Nie ma jeszcze klucza upload - generuje nowy: $KEYSTORE"
  say "keytool zapyta DWA RAZY o NOWE haslo (min. 6 znakow, wpisywanie niewidoczne). Zapisz je od razu w menedzerze hasel."
  mkdir -p "$(dirname "$KEYSTORE")"
  chmod 700 "$(dirname "$KEYSTORE")"
  keytool -genkeypair -storetype PKCS12 -keystore "$KEYSTORE" -alias "$ALIAS" \
    -keyalg RSA -keysize 2048 -validity 10950 -dname "CN=Education game, C=PL" \
    || { rm -f "$KEYSTORE"; die "keytool nie wygenerowal klucza."; }
  chmod 600 "$KEYSTORE"
  say "Klucz zapisany. Teraz podasz to samo haslo jeszcze raz - skrypt sprawdzi je i wysle do GitHub."
fi

if [ -z "$REPO" ]; then
  REPO="$(gh repo view --json nameWithOwner --jq .nameWithOwner 2>/dev/null || true)"
fi
[ -n "$REPO" ] || die "Nie wykryto repozytorium GitHub. Podaj: --repo wlasciciel/repo"
case "$REPO" in */*) ;; *) die "Niepoprawna nazwa repozytorium: '$REPO' (oczekiwano wlasciciel/repo)" ;; esac

say "Repozytorium GitHub: $REPO"
say "Keystore: $KEYSTORE (alias: $ALIAS)"
[ "$DRY_RUN" -eq 1 ] && say "(tryb --dry-run: nic nie zostanie ustawione)"

GH_NAMES="$(gh secret list --repo "$REPO" --json name --jq '.[].name' 2>/dev/null || true)"
has_gh() { printf '%s\n' "$GH_NAMES" | grep -qx -- "$1"; }

ALL_SET=1
for n in ANDROID_UPLOAD_KEYSTORE_BASE64 ANDROID_UPLOAD_KEYSTORE_PASSWORD ANDROID_UPLOAD_KEY_ALIAS ANDROID_UPLOAD_KEY_PASSWORD; do
  has_gh "$n" || ALL_SET=0
done
if [ "$ALL_SET" -eq 1 ] && [ "$ROTATE" -eq 0 ]; then
  say "Wszystkie 4 sekrety sa juz ustawione - nic do zrobienia (aby je podmienic: --rotate)."
  exit 0
fi

STORE_PASS=""
KEY_PASS=""
cleanup() { STORE_PASS=""; KEY_PASS=""; }
trap cleanup EXIT

if [ "$DRY_RUN" -eq 0 ]; then
  printf 'Haslo magazynu kluczy (wpisywanie ukryte): ' >&2
  IFS= read -r -s STORE_PASS || true
  printf '\n' >&2
  [ -n "$STORE_PASS" ] || die "Puste haslo."
  if [ "$SEPARATE" -eq 1 ]; then
    printf 'Haslo klucza (wpisywanie ukryte): ' >&2
    IFS= read -r -s KEY_PASS || true
    printf '\n' >&2
    [ -n "$KEY_PASS" ] || die "Puste haslo klucza."
  else
    KEY_PASS="$STORE_PASS"
  fi
  # Sprawdzenie: haslo otwiera magazyn i alias istnieje (haslo tylko w srodowisku jednego procesu, nie w argumentach).
  if ! EG_CHECK_PASS="$STORE_PASS" keytool -list -keystore "$KEYSTORE" -storepass:env EG_CHECK_PASS -alias "$ALIAS" >/dev/null 2>&1; then
    die "Nie da sie otworzyc keystore z tym haslem albo brak aliasu '$ALIAS'."
  fi
  say "Keystore otwiera sie, alias '$ALIAS' istnieje. SHA-256 certyfikatu UPLOAD (publiczny, tylko do porownania):"
  EG_CHECK_PASS="$STORE_PASS" keytool -list -v -keystore "$KEYSTORE" -storepass:env EG_CHECK_PASS -alias "$ALIAS" 2>/dev/null \
    | sed -n 's/^[[:space:]]*SHA256:[[:space:]]*/  /p'
fi

set_secret() { # NAZWA ; wartosc ze zmiennej SECRET_VALUE, przez stdin
  if [ "$DRY_RUN" -eq 1 ]; then say "  [dry-run] gh secret set $1"; return 0; fi
  printf '%s' "$SECRET_VALUE" | gh secret set "$1" --repo "$REPO" >/dev/null || die "gh secret set $1 nie powiodlo sie"
  say "  ustawiono $1"
}

SECRET_VALUE="$(base64 < "$KEYSTORE" | tr -d '\n')"; set_secret ANDROID_UPLOAD_KEYSTORE_BASE64
SECRET_VALUE="$STORE_PASS"; set_secret ANDROID_UPLOAD_KEYSTORE_PASSWORD
SECRET_VALUE="$ALIAS"; set_secret ANDROID_UPLOAD_KEY_ALIAS
SECRET_VALUE="$KEY_PASS"; set_secret ANDROID_UPLOAD_KEY_PASSWORD
SECRET_VALUE=""

say ""
say "Gotowe. Sprawdzenie (tylko nazwy, bez wartosci):  gh secret list --repo $REPO"
