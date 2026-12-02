-- Runda 2, A5/A6: ponowny przebieg nie moze cofnac gotowej ksiazki ani po cichu przenumerowac sentence_id.
--
-- A5: paczka rozdzialu jest wersjonowana trescia (R2: books/<id>/chapters/<NN>/<sha256>.json). Wiersz book_chapters opisuje
-- DWIE rzeczy: r2_key/sha256/size = ostatnio wgrany KANDYDAT, oraz live_* / announced_sha256 / sentence_count = wersje
-- ZATWIERDZONA przez manifest (to ja serwuje GET). Kandydat staje sie wersja zywa dopiero po przyjeciu manifestu, ktory ja wymienia.
ALTER TABLE book_chapters ADD COLUMN live_r2_key TEXT;
ALTER TABLE book_chapters ADD COLUMN live_size INTEGER;
ALTER TABLE book_chapters ADD COLUMN sentence_count INTEGER;

-- Dotychczasowe wiersze: rozdzial "ready" (announced = sha256) ma wersje zywa pod starym kluczem books/<id>/chapters/NN.json.
UPDATE book_chapters SET live_r2_key = r2_key, live_size = size
 WHERE announced_sha256 IS NOT NULL AND announced_sha256 = sha256;

-- A6: epoka tekstu ksiazki (zmienia sie tylko przez jawne new_edition) oraz jawne zgody na reimport.
--  reimport_authorized     - POST /v1/books {reimport:true}: manifest moze oznaczyc rozdzialy "ready" jako niegotowe.
--  new_edition_authorized  - POST /v1/books {new_edition:true}: wolno zmienic text_hash (nowa epoka, rozdzialy kasowane).
ALTER TABLE books ADD COLUMN epoch INTEGER NOT NULL DEFAULT 1;
ALTER TABLE books ADD COLUMN reimport_authorized INTEGER NOT NULL DEFAULT 0;
ALTER TABLE books ADD COLUMN new_edition_authorized INTEGER NOT NULL DEFAULT 0;
