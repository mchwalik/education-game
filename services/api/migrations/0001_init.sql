-- Education game API - schemat poczatkowy (D1 / SQLite)

-- Urzadzenia (telefon, komputer) - informacyjnie; tozsamosc uzytkownika zapewnia Cloudflare Access.
CREATE TABLE devices (
  device_id     TEXT PRIMARY KEY,
  label         TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at  TEXT NOT NULL
);

-- Dziennik zdarzen: TYLKO DOPISYWANIE.
-- seq to kursor serwera (monotoniczny); event_id to klucz idempotencji nadawany przez klienta (uuid v7).
-- SQLite pozwala na AUTOINCREMENT wylacznie w kolumnie INTEGER PRIMARY KEY, dlatego seq jest kluczem glownym,
-- a event_id ma ograniczenie UNIQUE NOT NULL (efekt ten sam: jednoznaczna tozsamosc zdarzenia).
CREATE TABLE events (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id    TEXT NOT NULL UNIQUE,
  type        TEXT NOT NULL,
  ts          TEXT NOT NULL,           -- czas po stronie klienta (ISO 8601)
  device_id   TEXT NOT NULL,
  book_id     TEXT,
  payload     TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload)),
  received_at TEXT NOT NULL            -- czas przyjecia przez serwer
);
CREATE INDEX idx_events_book ON events (book_id, seq);

-- Ochrona w bazie: zadnych UPDATE ani DELETE na dzienniku.
CREATE TRIGGER events_no_update BEFORE UPDATE ON events
BEGIN
  SELECT RAISE(ABORT, 'events is append-only: UPDATE is forbidden');
END;

CREATE TRIGGER events_no_delete BEFORE DELETE ON events
BEGIN
  SELECT RAISE(ABORT, 'events is append-only: DELETE is forbidden');
END;

-- INSERT OR REPLACE (i REPLACE INTO) usuwa konfliktowy wiersz BEZ odpalania wyzwalacza DELETE (SQLite, domyslnie
-- recursive_triggers = OFF), wiec ten wyzwalacz zamyka te furtke: wstawienie istniejacego event_id/seq jest po cichu
-- pomijane (RAISE(IGNORE)) - dokladnie to, co robi nasze INSERT ... ON CONFLICT DO NOTHING (idempotencja).
CREATE TRIGGER events_no_replace BEFORE INSERT ON events
WHEN EXISTS (SELECT 1 FROM events WHERE event_id = NEW.event_id OR seq = NEW.seq)
BEGIN
  SELECT RAISE(IGNORE);
END;

-- Ksiazki (lektury) i stan importu.
CREATE TABLE books (
  book_id              TEXT PRIMARY KEY,             -- np. gutenberg:45
  title                TEXT,
  author               TEXT,
  status               TEXT NOT NULL CHECK (status IN ('queued','importing','ready','error')),
  status_detail        TEXT,                         -- ostatni komunikat (np. blad)
  chapters_ready       INTEGER NOT NULL DEFAULT 0,
  chapters_total       INTEGER,
  text_hash            TEXT,                         -- sha256 oczyszczonego tekstu (z pipeline'u)
  schema_version       TEXT,
  package_key          TEXT,                         -- klucz obiektu w R2
  package_sha256       TEXT,
  package_size         INTEGER,
  package_uploaded_at  TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL
);

-- Historia zadan importu (jeden wiersz na probe).
CREATE TABLE book_jobs (
  job_id               TEXT PRIMARY KEY,
  book_id              TEXT NOT NULL REFERENCES books (book_id),
  status               TEXT NOT NULL CHECK (status IN ('dispatching','dispatched','running','done','error','dispatch_failed')),
  dispatch_http_status INTEGER,
  detail               TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
  finished_at          TEXT
);
CREATE INDEX idx_book_jobs_book ON book_jobs (book_id, created_at);
