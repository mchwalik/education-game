/** Narzędzia HTTP: odpowiedzi JSON, CORS, porównanie sekretów, dopasowanie adresów IP do zakresów CIDR. */

export function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extra,
    },
  });
}

export function errorBody(code: string, message: string, details?: unknown) {
  return details === undefined ? { error: code, message } : { error: code, message, details };
}

/** Porównanie w stałym czasie (długość też nie wycieka przez wczesny return po treści). */
export function safeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  const n = Math.max(ea.length, eb.length);
  for (let i = 0; i < n; i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  return diff === 0 && ea.length > 0;
}

export function corsHeaders(
  origin: string | null,
  allowed: string[],
): Record<string, string> | null {
  if (!origin || !allowed.includes(origin)) return null;
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type, if-none-match',
    'access-control-expose-headers': 'etag',
    'access-control-max-age': '600',
    vary: 'Origin',
  };
}

// --- CIDR ---

function ipv4ToBig(ip: string): bigint | null {
  const p = ip.split('.');
  if (p.length !== 4) return null;
  let v = 0n;
  for (const x of p) {
    if (!/^\d{1,3}$/.test(x)) return null;
    const n = Number(x);
    if (n > 255) return null;
    v = (v << 8n) | BigInt(n);
  }
  return v;
}

function ipv6ToBig(ip: string): bigint | null {
  if (!/^[0-9a-fA-F:.]+$/.test(ip)) return null;
  let head = ip;
  let tail = '';
  const dbl = ip.indexOf('::');
  if (dbl >= 0) {
    head = ip.slice(0, dbl);
    tail = ip.slice(dbl + 2);
    if (tail.includes('::')) return null;
  }
  const parse = (s: string): number[] | null => {
    if (s === '') return [];
    const out: number[] = [];
    for (const g of s.split(':')) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const h = parse(head);
  const t = parse(tail);
  if (!h || !t) return null;
  const fill = 8 - h.length - t.length;
  if (dbl < 0 ? fill !== 0 : fill < 0) return null;
  const all = [...h, ...new Array<number>(Math.max(0, fill)).fill(0), ...t];
  let v = 0n;
  for (const g of all) v = (v << 16n) | BigInt(g);
  return v;
}

export function ipInCidr(ip: string, cidr: string): boolean {
  const [base, lenS] = cidr.split('/');
  if (!base) return false;
  const v4 = base.includes('.') && !base.includes(':');
  const bits = v4 ? 32 : 128;
  const len = lenS === undefined ? bits : Number(lenS);
  if (!Number.isInteger(len) || len < 0 || len > bits) return false;
  const a = v4 ? ipv4ToBig(ip) : ip.includes(':') ? ipv6ToBig(ip) : null;
  const b = v4 ? ipv4ToBig(base) : ipv6ToBig(base);
  if (a === null || b === null) return false;
  const shift = BigInt(bits - len);
  return a >> shift === b >> shift;
}

export function ipAllowed(ip: string | null, cidrs: string[]): boolean {
  if (cidrs.includes('*')) return true;
  if (!ip) return false;
  return cidrs.some((c) => ipInCidr(ip, c));
}
