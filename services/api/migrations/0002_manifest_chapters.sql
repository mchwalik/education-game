-- Przejscie z jednej paczki ksiazki (books/<id>/book.json) na manifest + paczke na rozdzial.
-- Nic nie jest wdrozone, wiec stare kolumny package_* sa usuwane bez migracji danych.

ALTER TABLE books DROP COLUMN package_key;
ALTER TABLE books DROP COLUMN package_sha256;
ALTER TABLE books DROP COLUMN package_size;
ALTER TABLE books DROP COLUMN package_uploaded_at;

-- Ostatni wgrany manifest (obiekt w R2: books/<id>/manifest.json).
ALTER TABLE books ADD COLUMN manifest_key TEXT;
ALTER TABLE books ADD COLUMN manifest_sha256 TEXT;
ALTER TABLE books ADD COLUMN manifest_size INTEGER;
ALTER TABLE books ADD COLUMN manifest_uploaded_at TEXT;

-- Wgrane paczki rozdzialow (obiekt w R2: books/<id>/chapters/<NN>.json). Jeden wiersz na rozdzial.
-- announced_sha256 = sha256, ktore manifest ostatnio wymienil jako "ready" (i dla ktorego dopisano zdarzenie
-- import_chapter_ready). Rozdzial "uploaded" = sha256 <> announced_sha256 (albo announced NULL); "ready" = rowne.
CREATE TABLE book_chapters (
  book_id          TEXT NOT NULL REFERENCES books (book_id),
  n                INTEGER NOT NULL CHECK (n >= 1),
  r2_key           TEXT NOT NULL,
  sha256           TEXT NOT NULL,
  size             INTEGER NOT NULL,
  schema_version   TEXT,
  uploaded_at      TEXT NOT NULL,
  announced_sha256 TEXT,
  PRIMARY KEY (book_id, n)
);
