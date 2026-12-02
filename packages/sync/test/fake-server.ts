import type { SyncEvent } from '../src/index.ts';

export type Fault =
  | 'network'
  | 'network-after-write'
  | 'http500'
  | 'http429'
  | 'html'
  | 'redirect'
  | 'opaqueredirect'
  | 'http401';

/** Atrapa Workera: dziennik z `seq`, idempotencja po event_id, walidacja koperty, limity partii. */
export class FakeServer {
  events: (SyncEvent & { seq: number })[] = [];
  faults: Fault[] = [];
  calls: { method: string; url: string; size: number }[] = [];
  maxBatch = 100;
  /** Typ uznawany za nieprawidłowy (kopertę waliduje „serwer”). */
  badType = 'bad_type';
  /** Gdy true, 400 dla złych zdarzeń nie niesie `details` (wymusza bisekcję). */
  hideDetails = false;

  private json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    this.calls.push({ method, url: url.pathname + url.search, size: body?.events?.length ?? 0 });

    const fault = this.faults[0];
    if (fault && fault !== 'network-after-write') {
      this.faults.shift();
      switch (fault) {
        case 'network':
          throw new TypeError('Failed to fetch');
        case 'http500':
          return this.json({ error: 'internal_error', message: 'x' }, 500);
        case 'http429':
          return new Response('{}', {
            status: 429,
            headers: { 'content-type': 'application/json', 'retry-after': '7' },
          });
        case 'html':
          return new Response('<html>Sign in</html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          });
        case 'redirect':
          return new Response(null, {
            status: 302,
            headers: { location: 'https://x.cloudflareaccess.com' },
          });
        case 'opaqueredirect':
          return {
            type: 'opaqueredirect',
            status: 0,
            headers: new Headers(),
            redirected: false,
          } as unknown as Response;
        case 'http401':
          return this.json({ error: 'unauthorized', message: 'x' }, 401);
      }
    }

    if (method === 'POST' && url.pathname === '/v1/events') {
      const evs = body.events as SyncEvent[];
      if (evs.length > this.maxBatch)
        return this.json({ error: 'batch_too_large', message: 'x' }, 413);
      const bad = evs.map((e, i) => (e.type === this.badType ? i : -1)).filter((i) => i >= 0);
      if (bad.length)
        return this.json(
          {
            error: 'validation_failed',
            message: 'x',
            ...(this.hideDetails
              ? {}
              : {
                  details: bad.map((index) => ({ index, field: 'type', message: 'nieznany typ' })),
                }),
          },
          400,
        );
      let accepted = 0;
      let duplicates = 0;
      for (const e of evs) {
        if (this.events.some((x) => x.event_id === e.event_id)) duplicates++;
        else {
          this.events.push({ ...e, seq: this.events.length + 1 });
          accepted++;
        }
      }
      if (this.faults[0] === 'network-after-write') {
        this.faults.shift();
        throw new TypeError('Failed to fetch'); // zapis się udał, odpowiedź zgubiona
      }
      return this.json({ accepted, duplicates, server_cursor: this.events.length, results: [] });
    }
    if (method === 'GET' && url.pathname === '/v1/events') {
      const since = Number(url.searchParams.get('since') ?? 0);
      const limit = Number(url.searchParams.get('limit') ?? 200);
      const rest = this.events.filter((e) => e.seq > since);
      const page = rest.slice(0, limit);
      return this.json({
        events: page,
        next_cursor: page.length ? (page[page.length - 1] as { seq: number }).seq : since,
        has_more: rest.length > page.length,
      });
    }
    return this.json({ error: 'not_found', message: 'x' }, 404);
  };
}
