import { DEFAULT_BLOCKED_BOOKS } from './content';

/**
 * Wiązania i zmienne Workera eg-batches.
 * Sekrety (wrangler secret put): GITHUB_TOKEN, MCP_PATH_SECRET, opcjonalnie MCP_BEARER, REST_TOKEN.
 * Zmienne (wrangler.toml [vars]): reszta. Wszystkie liczby jako tekst (tak przekazuje je Cloudflare).
 */
export interface AppEnv {
  COORD: DurableObjectNamespace;

  // --- sekrety ---
  /** Fine-grained PAT: tylko repo projektu, Actions: write + Contents: read (+ Metadata: read, dodawane automatycznie). */
  GITHUB_TOKEN?: string;
  /** Długi losowy ciąg w adresie konektora: https://<worker>/mcp/<MCP_PATH_SECRET>. Brak = MCP wyłączone (503). */
  MCP_PATH_SECRET?: string;
  /** Opcjonalnie: wartość nagłówka Authorization (bez "Bearer "), gdy w claude.ai dostępne są „Request headers”. */
  MCP_BEARER?: string;
  /** Token Bearer dla trasy REST /v1/* (testy curl-em, przyszła PWA). Brak = REST wyłączone (503). */
  REST_TOKEN?: string;

  // --- zmienne ---
  GITHUB_REPO?: string; // "wlasciciel/repo"
  GITHUB_API_BASE?: string;
  GITHUB_WORKFLOW?: string; // plik workflow, np. book.yml
  GITHUB_WORKFLOW_REF?: string; // gałąź z workflow, np. main
  GITHUB_BOOKS_REF?: string; // gałąź wyników, np. books
  /** "true" = workflow dostaje mock=true (atrapa modelu, 0 USD) — do pierwszego testu łańcucha. Domyślnie w wrangler.toml: true. */
  DISPATCH_MOCK?: string;
  ALLOWED_BOOKS?: string; // numery po przecinku, np. "45" — dozwolone bez walidacji
  OPEN_BOOKS?: string; // "true" = inne książki po walidacji (GITenberg, angielski, rozmiar)
  MIN_BOOK_BYTES?: string;
  MAX_BOOK_BYTES?: string;
  LOOKAHEAD?: string; // reguła wyprzedzenia: okno 1..k+LOOKAHEAD (produkcja: 1 = po skończeniu k rusza k+2)
  MAX_BATCHES_PER_CALL?: string;
  MAX_BATCHES_PER_DAY?: string;
  MAX_DISPATCHES_PER_DAY?: string;
  EST_USD_PER_BATCH?: string; // tylko do raportu dziennego limitu kosztu
  MAX_USD_PER_DAY?: string;
  LOCK_TTL_SECONDS?: string; // jak długo batch „wysłany” blokuje ponowne uruchomienie (trwający run przedłuża)
  MAX_ATTEMPTS?: string; // prób na batch: nieudany run -> auto-ponowienie do tej liczby, potem „failed”
  FAILED_HOLD_SECONDS?: string; // jak długo batch „failed” nie jest zlecany ponownie
  RUN_CHECK_SECONDS?: string; // co ile najczęściej sprawdzać stan runu w GitHubie (na batch)
  RATE_PER_IP_PER_MIN?: string; // REST: zapytania na minutę z jednego IP
  RATE_GLOBAL_PER_MIN?: string; // wszystkie zapytania (REST + MCP) na minutę
  MANIFEST_CACHE_SECONDS?: string;
  BATCH_CACHE_SECONDS?: string;
  MCP_CHUNK_CHARS?: string; // rozmiar kawałka batcha w odpowiedzi narzędzia MCP
  MCP_ALLOWED_CIDRS?: string; // dozwolone adresy wywołań MCP (wychodzące IP Anthropic); "*" = bez filtra
  PUBLIC_NEW_TITLES_PER_DEVICE_PER_DAY?: string; // /p/v1: nowe tytuły na urządzenie (X-EG-Device) na dobę UTC
  PUBLIC_NEW_TITLES_PER_IP_PER_DAY?: string; // /p/v1: nowe tytuły na IP na dobę
  PUBLIC_MAX_NEW_TITLES_PER_DAY?: string; // /p/v1: nowe tytuły globalnie na dobę
  PUBLIC_RATE_PER_IP_PER_MIN?: string; // /p/v1: zapytania na minutę z jednego IP
  /** numery książek zablokowane (po przecinku) — dopisywane do DEFAULT_BLOCKED_BOOKS (content.ts); blokada obejmuje
   *  nowe tytuły, odczyty manifestu/batchy (REST, MCP, /p/v1) i katalog publiczny */
  PUBLIC_BLOCKED_BOOKS?: string;
  /** Sól do skrótu SHA-256 identyfikatora urządzenia i IP w /p/v1 (opcjonalny sekret; brak = stała wbudowana). */
  PUBLIC_HASH_SALT?: string;
  /** Workers Static Assets (PWA z apps/play/dist); w testach brak. */
  ASSETS?: Fetcher;
  ALLOWED_ORIGINS?: string; // CORS dla REST, originy po przecinku; puste = brak CORS
}

export function num(v: string | undefined, def: number): number {
  if (v === undefined || v.trim() === '') return def;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : def;
}

export function list(v: string | undefined): string[] {
  return (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export interface Config {
  repo: string;
  apiBase: string;
  workflow: string;
  workflowRef: string;
  booksRef: string;
  dispatchMock: boolean;
  allowedBooks: Set<string>;
  /** numery zablokowane: DEFAULT_BLOCKED_BOOKS + PUBLIC_BLOCKED_BOOKS (nowe tytuły, odczyty, katalog) */
  blockedBooks: Set<string>;
  /** true = książki spoza ALLOWED_BOOKS dozwolone po walidacji (GITenberg, angielski, rozmiar) */
  openBooks: boolean;
  minBookBytes: number;
  maxBookBytes: number;
  lookahead: number;
  maxBatchesPerCall: number;
  maxBatchesPerDay: number;
  maxDispatchesPerDay: number;
  estUsdPerBatch: number;
  maxUsdPerDay: number;
  lockTtlMs: number;
  maxAttempts: number;
  failedHoldMs: number;
  runCheckMs: number;
  ratePerIpPerMin: number;
  rateGlobalPerMin: number;
  manifestCacheMs: number;
  batchCacheMs: number;
  mcpChunkChars: number;
  mcpAllowedCidrs: string[];
  allowedOrigins: string[];
  publicTitlesPerDevice: number;
  publicTitlesPerIp: number;
  publicTitlesGlobal: number;
  publicRatePerIpPerMin: number;
}

export function config(env: AppEnv): Config {
  return {
    repo: env.GITHUB_REPO ?? '',
    apiBase: (env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/+$/, ''),
    workflow: env.GITHUB_WORKFLOW || 'book.yml',
    workflowRef: env.GITHUB_WORKFLOW_REF || 'main',
    booksRef: env.GITHUB_BOOKS_REF || 'books',
    // fail safe: tylko dokładnie "false" włącza prawdziwe (płatne) przebiegi
    dispatchMock: (env.DISPATCH_MOCK ?? 'true').trim().toLowerCase() !== 'false',
    allowedBooks: new Set(list(env.ALLOWED_BOOKS)),
    blockedBooks: new Set([...DEFAULT_BLOCKED_BOOKS, ...list(env.PUBLIC_BLOCKED_BOOKS)]),
    openBooks: (env.OPEN_BOOKS ?? 'false').trim().toLowerCase() === 'true',
    minBookBytes: num(env.MIN_BOOK_BYTES, 20_000),
    maxBookBytes: num(env.MAX_BOOK_BYTES, 2_500_000),
    lookahead: num(env.LOOKAHEAD, 2),
    maxBatchesPerCall: num(env.MAX_BATCHES_PER_CALL, 3),
    maxBatchesPerDay: num(env.MAX_BATCHES_PER_DAY, 12),
    maxDispatchesPerDay: num(env.MAX_DISPATCHES_PER_DAY, 12),
    estUsdPerBatch: num(env.EST_USD_PER_BATCH, 0.52),
    maxUsdPerDay: num(env.MAX_USD_PER_DAY, 5),
    lockTtlMs: num(env.LOCK_TTL_SECONDS, 1800) * 1000,
    maxAttempts: Math.max(1, num(env.MAX_ATTEMPTS, 2)),
    failedHoldMs: num(env.FAILED_HOLD_SECONDS, 21_600) * 1000,
    runCheckMs: num(env.RUN_CHECK_SECONDS, 20) * 1000,
    ratePerIpPerMin: num(env.RATE_PER_IP_PER_MIN, 30),
    rateGlobalPerMin: num(env.RATE_GLOBAL_PER_MIN, 120),
    manifestCacheMs: num(env.MANIFEST_CACHE_SECONDS, 15) * 1000,
    batchCacheMs: num(env.BATCH_CACHE_SECONDS, 600) * 1000,
    mcpChunkChars: Math.max(1024, num(env.MCP_CHUNK_CHARS, 262144)),
    mcpAllowedCidrs: list(env.MCP_ALLOWED_CIDRS),
    allowedOrigins: list(env.ALLOWED_ORIGINS),
    publicTitlesPerDevice: num(env.PUBLIC_NEW_TITLES_PER_DEVICE_PER_DAY, 1),
    publicTitlesPerIp: num(env.PUBLIC_NEW_TITLES_PER_IP_PER_DAY, 3),
    publicTitlesGlobal: num(env.PUBLIC_MAX_NEW_TITLES_PER_DAY, 10),
    publicRatePerIpPerMin: num(env.PUBLIC_RATE_PER_IP_PER_MIN, 60),
  };
}
