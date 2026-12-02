import type { AppEnv } from './env';

/**
 * CORS tylko dla jednej domeny aplikacji (zmienna APP_ORIGIN, pelny origin, np. https://eg.example.com).
 * Brak APP_ORIGIN = brak naglowkow CORS (aplikacja i API pod tym samym originem).
 */
export function allowedOrigin(request: Request, env: AppEnv): string | null {
  const origin = request.headers.get('origin');
  if (!origin || !env.APP_ORIGIN) return null;
  return origin === env.APP_ORIGIN ? origin : null;
}

export function preflight(request: Request, env: AppEnv): Response {
  const origin = allowedOrigin(request, env);
  if (!origin) return new Response(null, { status: 403 });
  return new Response(null, {
    status: 204,
    headers: {
      'access-control-allow-origin': origin,
      'access-control-allow-methods': 'GET, POST, PUT, OPTIONS',
      'access-control-allow-headers': 'content-type, if-none-match, x-audio-voice, x-audio-model',
      'access-control-allow-credentials': 'true',
      'access-control-max-age': '600',
      vary: 'Origin',
    },
  });
}

export function withCors(response: Response, request: Request, env: AppEnv): Response {
  const origin = allowedOrigin(request, env);
  const headers = new Headers(response.headers);
  headers.append('vary', 'Origin');
  if (origin) {
    headers.set('access-control-allow-origin', origin);
    headers.set('access-control-allow-credentials', 'true');
    headers.set('access-control-expose-headers', 'etag');
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
