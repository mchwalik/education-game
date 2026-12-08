/**
 * Wiązania i zmienne Workera eg-batches.
 * Sekrety (wrangler secret put): GITHUB_TOKEN, MCP_PATH_SECRET, opcjonalnie MCP_BEARER, REST_TOKEN.
 * GITHUB_TOKEN (Contents: read) wystarcza też do odczytu assetów GitHub Release (audio), także w repo prywatnym.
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
  ALLOWED_ORIGINS?: string; // CORS dla REST, originy po przecinku; puste = brak CORS

  // --- publiczne API /p/v1 (aplikacja APK/PWA) ---
  /** Nowe tytuły zlecone z jednego urządzenia (X-EG-Device) na dobę UTC. */
  PUBLIC_NEW_TITLES_PER_DEVICE_PER_DAY?: string;
  /** Nowe tytuły z jednego adresu IP na dobę UTC. */
  PUBLIC_NEW_TITLES_PER_IP_PER_DAY?: string;
  /** Nowe tytuły globalnie na dobę UTC. */
  PUBLIC_MAX_NEW_TITLES_PER_DAY?: string;
  /** Zapytania /p/v1 na minutę z jednego IP. */
  PUBLIC_RATE_PER_IP_PER_MIN?: string;
  PUBLIC_RATE_PER_DEVICE_PER_MIN?: string;
  PUBLIC_AHEAD_PER_DEVICE_PER_MIN?: string;
  /** Numery książek zablokowane jako nowe tytuły (po przecinku). */
  PUBLIC_BLOCKED_BOOKS?: string;
  /** Sól skrótów identyfikatorów urządzenia i IP (sekret; brak = stała domyślna). */
  PUBLIC_HASH_SALT?: string;
  /** Statyczna PWA (binding [assets], katalog apps/play/dist). Brak = strona główna nieobsługiwana. */
  ASSETS?: Fetcher;

  // --- audio Kokoro (04.12.2026) ---
  /** "false" = bez audio: book.yml bez inputu `audio`, brak uzupełniania przez audio.yml. Domyślnie "true". */
  AUDIO_ENABLED?: string;
  /** Workflow uzupełniania audio (inputy: book, batches). */
  AUDIO_WORKFLOW?: string;
  /** Dzienny limit batchy audio (book.yml z audio=true + audio.yml); niezależny od limitu USD modelu. */
  MAX_AUDIO_BATCHES_PER_DAY?: string;
  /**
   * "true" (domyślnie) = tryb „cała książka” (offline): po oknie czytelnika zlecane jest audio WSZYSTKICH batchy z gotowym
   * tekstem (od miejsca czytelnika), z limitem równoległości MAX_AUDIO_IN_FLIGHT; cron Workera dokańcza bez aplikacji.
   */
  AUDIO_WHOLE_BOOK?: string;
  /** Tryb „cała książka”: najwyżej tyle batchy audio naraz (wszystkie książki); okno czytelnika nie jest tym limitowane. */
  MAX_AUDIO_IN_FLIGHT?: string;
  /** Batchy audio na jedno wywołanie (okno czytelnika + cała książka razem). */
  MAX_AUDIO_BATCHES_PER_CALL?: string;
  /** Ile godzin po ostatnim postępie cron dokańcza audio książki. */
  AUDIO_WHOLE_BOOK_HOURS?: string;
  /** Blokada zleconego audio (s); trwający run przedłuża ją jak przy tekście. */
  AUDIO_LOCK_TTL_SECONDS?: string;
  /** Maks. bajtów MP3 na jedno wywołanie book_audio (196608 B = 262144 znaków base64). */
  MCP_AUDIO_CHUNK_BYTES?: string;
  /** Cache metadanych audio (books/<num>/audio/NNN.json) i listy assetów release (s). */
  AUDIO_META_CACHE_SECONDS?: string;
  /** Jak długo używać podpisanego adresu assetu z przekierowania GitHuba (s; adres jest ważny ~30 min). */
  AUDIO_URL_CACHE_SECONDS?: string;
  /** Pamięć izolatu na bajty audio (MB) — kawałki i całe assety, gdy CDN zignoruje Range. */
  AUDIO_MEM_CACHE_MB?: string;
  /**
   * „Czytaj dalej” (04.12.2026): "false" = bez pilnowania audio w miejscu czytelnika. Domyślnie "true": cron Workera
   * utrzymuje gotowe audio batcha z zapamiętaną pozycją czytelnika i następnego — dla KAŻDEJ książki (bez wygasania).
   */
  AUDIO_RESUME?: string;
  /** „Czytaj dalej”: najwyżej tyle batchy audio zleconych przez cron w jednym przebiegu. */
  AUDIO_RESUME_PER_TICK?: string;
  /** „Czytaj dalej”: najwyżej tyle batchy audio naraz (wszystkie książki), zanim cron zleci kolejne. */
  AUDIO_RESUME_MAX_IN_FLIGHT?: string;
  /** „Czytaj dalej”: najwyżej tyle książek sprawdzanych przez cron w jednym przebiegu (limit podzapytań Workera). */
  AUDIO_RESUME_BOOKS_PER_TICK?: string;
  /** „Czytaj dalej”: książka z gotowym audio w miejscu czytelnika jest ponownie sprawdzana dopiero po tylu godzinach. */
  AUDIO_RESUME_OK_HOURS?: string;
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
  audioEnabled: boolean;
  audioWorkflow: string;
  maxAudioBatchesPerDay: number;
  audioWholeBook: boolean;
  maxAudioInFlight: number;
  maxAudioBatchesPerCall: number;
  audioWholeBookMs: number;
  audioLockTtlMs: number;
  mcpAudioChunkBytes: number;
  audioMetaCacheMs: number;
  audioUrlCacheMs: number;
  audioMemCacheBytes: number;
  audioResume: boolean;
  audioResumePerTick: number;
  audioResumeMaxInFlight: number;
  audioResumeBooksPerTick: number;
  audioResumeOkMs: number;
  publicTitlesPerDevice: number;
  publicTitlesPerIp: number;
  publicTitlesGlobal: number;
  publicRatePerIpPerMin: number;
  publicRatePerDevicePerMin: number;
  publicAheadPerDevicePerMin: number;
  publicBlockedBooks: Set<string>;
  publicHashSalt: string;
}

/** Twardy limit kawałka audio: base64 z 196608 B = 262144 znaków (jak kawałek book_batch). */
export const MAX_AUDIO_CHUNK_BYTES = 196_608;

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
    audioEnabled: (env.AUDIO_ENABLED ?? 'true').trim().toLowerCase() !== 'false',
    audioWorkflow: env.AUDIO_WORKFLOW || 'audio.yml',
    // 04.12.2026: cała książka w jeden dzień (Anne = 28 batchy) z zapasem na drugą książkę i ponowienia
    maxAudioBatchesPerDay: num(env.MAX_AUDIO_BATCHES_PER_DAY, 60),
    audioWholeBook: (env.AUDIO_WHOLE_BOOK ?? 'true').trim().toLowerCase() !== 'false',
    maxAudioInFlight: Math.max(1, num(env.MAX_AUDIO_IN_FLIGHT, 3)),
    maxAudioBatchesPerCall: Math.max(1, num(env.MAX_AUDIO_BATCHES_PER_CALL, 4)),
    audioWholeBookMs: num(env.AUDIO_WHOLE_BOOK_HOURS, 24) * 3_600_000,
    audioLockTtlMs: num(env.AUDIO_LOCK_TTL_SECONDS, 3600) * 1000,
    // wielokrotność 3 -> base64 bez dopełnienia w środku pliku (kawałki można skleić po zdekodowaniu albo przed)
    mcpAudioChunkBytes:
      Math.floor(
        Math.min(MAX_AUDIO_CHUNK_BYTES, Math.max(3072, num(env.MCP_AUDIO_CHUNK_BYTES, 196_608))) /
          3,
      ) * 3,
    audioMetaCacheMs: num(env.AUDIO_META_CACHE_SECONDS, 300) * 1000,
    audioUrlCacheMs: num(env.AUDIO_URL_CACHE_SECONDS, 240) * 1000,
    audioMemCacheBytes: num(env.AUDIO_MEM_CACHE_MB, 24) * 1024 * 1024,
    audioResume: (env.AUDIO_RESUME ?? 'true').trim().toLowerCase() !== 'false',
    audioResumePerTick: Math.max(1, num(env.AUDIO_RESUME_PER_TICK, 2)),
    audioResumeMaxInFlight: Math.max(1, num(env.AUDIO_RESUME_MAX_IN_FLIGHT, 4)),
    audioResumeBooksPerTick: Math.max(1, num(env.AUDIO_RESUME_BOOKS_PER_TICK, 5)),
    audioResumeOkMs: num(env.AUDIO_RESUME_OK_HOURS, 6) * 3_600_000,
    publicTitlesPerDevice: num(env.PUBLIC_NEW_TITLES_PER_DEVICE_PER_DAY, 1),
    publicTitlesPerIp: num(env.PUBLIC_NEW_TITLES_PER_IP_PER_DAY, 3),
    publicTitlesGlobal: num(env.PUBLIC_MAX_NEW_TITLES_PER_DAY, 10),
    publicRatePerIpPerMin: num(env.PUBLIC_RATE_PER_IP_PER_MIN, 300),
    publicRatePerDevicePerMin: num(env.PUBLIC_RATE_PER_DEVICE_PER_MIN, 120),
    // „Przygotuj dalej” (progress z ahead): osobny, ciasny limit zapytań na urządzenie/min (poza limitem ogólnym)
    publicAheadPerDevicePerMin: num(env.PUBLIC_AHEAD_PER_DEVICE_PER_MIN, 6),
    publicBlockedBooks: new Set(list(env.PUBLIC_BLOCKED_BOOKS)),
    publicHashSalt: env.PUBLIC_HASH_SALT ?? '',
  };
}
