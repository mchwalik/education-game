/** Wiazania i zmienne Workera (patrz wrangler.toml). Sekrety sa opcjonalne w typie: brak = tryb awaryjny (odmowa), nigdy "otwarte". */
export interface AppEnv {
  DB: D1Database;
  BUCKET: R2Bucket;

  // zmienne jawne (wrangler.toml [vars])
  APP_ORIGIN?: string;
  MAX_EVENTS_PER_BATCH?: string;
  MAX_EVENTS_BODY_BYTES?: string;
  MAX_EVENT_PAYLOAD_BYTES?: string;
  MAX_PACKAGE_BYTES?: string;
  MAX_AUDIO_BYTES?: string;
  EVENTS_PAGE_DEFAULT?: string;
  EVENTS_PAGE_MAX?: string;
  GITHUB_API_BASE?: string;

  // tylko lokalnie (.dev.vars)
  DEV_BYPASS_AUTH?: string;

  // sekrety (wrangler secret put)
  PIPELINE_TOKEN?: string;
  GITHUB_DISPATCH_TOKEN?: string;
  GITHUB_REPO?: string;
  ACCESS_AUD?: string;
  ACCESS_TEAM_DOMAIN?: string;
  /** Dozwolone e-maile (po przecinku); pusta/brak = bramka uzytkownika odmawia (503). */
  ALLOWED_EMAILS?: string;
  /** Client ID OSOBNEGO service tokenu Access, ktoremu wolno wgrywac audio (PUT /v1/audio/*). Brak = tylko uzytkownicy. */
  AUDIO_SERVICE_CLIENT_ID?: string;
}

export interface Limits {
  maxEventsPerBatch: number;
  maxEventsBodyBytes: number;
  maxEventPayloadBytes: number;
  maxPackageBytes: number;
  maxAudioBytes: number;
  eventsPageDefault: number;
  eventsPageMax: number;
}

function num(v: string | undefined, fallback: number): number {
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** Limity aplikacji - nasze decyzje projektowe (nie limity Cloudflare); domyslne wartosci gdy zmienna nie ustawiona. */
export function readLimits(env: AppEnv): Limits {
  return {
    maxEventsPerBatch: num(env.MAX_EVENTS_PER_BATCH, 100),
    maxEventsBodyBytes: num(env.MAX_EVENTS_BODY_BYTES, 512 * 1024),
    maxEventPayloadBytes: num(env.MAX_EVENT_PAYLOAD_BYTES, 16 * 1024),
    maxPackageBytes: num(env.MAX_PACKAGE_BYTES, 32 * 1024 * 1024),
    maxAudioBytes: num(env.MAX_AUDIO_BYTES, 5 * 1024 * 1024),
    eventsPageDefault: num(env.EVENTS_PAGE_DEFAULT, 200),
    eventsPageMax: num(env.EVENTS_PAGE_MAX, 500),
  };
}
