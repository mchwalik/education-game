#!/usr/bin/env python3
"""Generuje apps/play/src/screens/katalog.json — katalog wyszukiwarki offline w Bibliotece.

Format (czyta go loadCatalog() w screens/biblioteka.html):
    {"a": ["Austen, Jane, 1775-1817", ...],            # unikalne, surowe wpisy autorów (jak w katalogu PG)
     "b": [[numer, "Tytuł", idx_autora | [idx, ...]], ...]}   # posortowane wg popularności (malejąco)

Źródło: oficjalny katalog Project Gutenberg pg_catalog.csv (Type = Text, Language = en). Główny adres
https://www.gutenberg.org/cache/epub/feeds/pg_catalog.csv bywa niedostępny (503, prace serwisowe) — skrypt próbuje po kolei
oficjalnych adresów (www.gutenberg.org, lustro gutenberg.pglaf.org). Pobrania nie ma w CSV: kolejność „popularności”
bierze z listy Gutendex (sort=popular, pierwsze --popular-pages stron po 32 książki; gdy niedostępny — pomijane),
reszta w kolejności rosnących numerów (starsze, klasyczne tytuły mają niższe numery).

Użycie (z katalogu repo):
    python3 apps/play/scripts/build-catalog.py [--out ścieżka] [--cache katalog_cache] [--popular-pages 150] [--csv plik.csv]
Pobrane pliki lądują w --cache (domyślnie apps/play/.cache/), kolejne uruchomienia nie pobierają ich ponownie
(--refresh wymusza pobranie). Zwraca kod 0 także przy braku sieci, jeśli plik wyjściowy już istnieje.
"""
import argparse
import csv
import io
import json
import os
import sys
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
CSV_URLS = [
    'https://www.gutenberg.org/cache/epub/feeds/pg_catalog.csv',
    'https://gutenberg.pglaf.org/cache/epub/feeds/pg_catalog.csv',
]
GUTENDEX = 'https://gutendex.com/books/?page='
MAX_AGE_S = 7 * 24 * 3600


def fetch(url, timeout=120):
    req = urllib.request.Request(url, headers={'User-Agent': 'education-game-build/1.0'})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def fresh(path, refresh):
    return (not refresh) and os.path.exists(path) and time.time() - os.path.getmtime(path) < MAX_AGE_S


def get_csv(args):
    path = args.csv or os.path.join(args.cache, 'pg_catalog.csv')
    if args.csv or fresh(path, args.refresh):
        return path
    os.makedirs(args.cache, exist_ok=True)
    last = None
    for url in CSV_URLS:
        try:
            data = fetch(url, 180)
            if not data.startswith(b'Text#,'):
                raise ValueError('to nie jest katalog CSV (strona serwisowa?)')
            with open(path, 'wb') as f:
                f.write(data)
            print('pobrano', url, len(data), 'B')
            return path
        except Exception as e:  # noqa: BLE001
            last = e
            print('UWAGA:', url, '->', e, file=sys.stderr)
    if os.path.exists(path):
        print('UWAGA: używam starego katalogu z cache', file=sys.stderr)
        return path
    raise SystemExit('Nie udało się pobrać pg_catalog.csv: %s' % last)


def get_popular(args):
    """lista numerów od najpopularniejszych (Gutendex); pusta, gdy usługa niedostępna"""
    path = os.path.join(args.cache, 'popular.json')
    if fresh(path, args.refresh):
        return json.load(open(path))
    ids = []
    try:
        for p in range(1, args.popular_pages + 1):
            for attempt in range(3):   # Gutendex bywa wolny — 3 próby na stronę
                try:
                    d = json.loads(fetch(GUTENDEX + str(p), 15))
                    break
                except Exception:  # noqa: BLE001
                    if attempt == 2:
                        raise
                    time.sleep(2)
            ids += [b['id'] for b in d.get('results', [])]
            if not d.get('next'):
                break
            time.sleep(0.15)
    except Exception as e:  # noqa: BLE001
        print('UWAGA: Gutendex niedostępny (%s) — kolejność wg numerów' % e, file=sys.stderr)
        if os.path.exists(path):
            return json.load(open(path))
        return ids
    os.makedirs(args.cache, exist_ok=True)
    json.dump(ids, open(path, 'w'))
    return ids


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', default=os.path.join(ROOT, 'src', 'screens', 'katalog.json'))
    ap.add_argument('--cache', default=os.path.join(ROOT, '.cache'))
    ap.add_argument('--csv', help='gotowy plik pg_catalog.csv (bez pobierania)')
    ap.add_argument('--popular-pages', type=int, default=150)
    ap.add_argument('--refresh', action='store_true')
    args = ap.parse_args()

    if not args.refresh and os.path.exists(args.out) and fresh(args.out, False) and not args.csv:
        print('katalog.json aktualny:', args.out)
        return
    try:
        csv_path = get_csv(args)
    except SystemExit:
        if os.path.exists(args.out):
            print('UWAGA: zostawiam istniejący', args.out, file=sys.stderr)
            return
        raise
    rows = []
    with open(csv_path, encoding='utf-8', newline='') as f:
        for r in csv.DictReader(f):
            if r['Type'] != 'Text' or r['Language'] != 'en':
                continue
            try:
                num = int(r['Text#'])
            except ValueError:
                continue
            title = ' '.join(r['Title'].split())
            if not title:
                continue
            rows.append((num, title, [a.strip() for a in r['Authors'].split(';') if a.strip()]))

    pop = {n: i for i, n in enumerate(get_popular(args))}
    rows.sort(key=lambda x: (pop.get(x[0], len(pop) + 1) if x[0] in pop else len(pop) + 1, x[0]))

    authors, index, books = [], {}, []
    for num, title, auth in rows:
        idx = []
        for a in auth:
            if a not in index:
                index[a] = len(authors)
                authors.append(a)
            idx.append(index[a])
        books.append([num, title, idx[0] if len(idx) == 1 else (idx or None)])

    os.makedirs(os.path.dirname(args.out), exist_ok=True)
    tmp = args.out + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump({'a': authors, 'b': books}, f, ensure_ascii=False, separators=(',', ':'))
    os.replace(tmp, args.out)
    print('katalog.json: %d książek, %d autorów, %.1f MB, z listy popularnych: %d' % (
        len(books), len(authors), os.path.getsize(args.out) / 1e6, sum(1 for b in books if b[0] in pop)))


if __name__ == '__main__':
    main()
