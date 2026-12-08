// Prosty serwer statyczny dist/ do testów (localhost = bezpieczny kontekst, działa service worker).
// /p/v1/* nie jest tu obsługiwane — w testach odpowiada atrapa (Playwright route()); bez atrapy: 503.
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIST = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const PORT = +(process.env.PORT || 4180);
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.css': 'text/css; charset=utf-8',
};

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  let p = decodeURIComponent(url.pathname);
  if (p.startsWith('/p/v1/')) {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end('{"error":"no_api","message":"Brak atrapy API"}');
    return;
  }
  if (p.endsWith('/')) p += 'index.html';
  const f = normalize(join(DIST, p));
  if (!f.startsWith(DIST)) {
    res.writeHead(403);
    res.end();
    return;
  }
  try {
    const s = await stat(f);
    if (!s.isFile()) throw new Error('nf');
    const body = await readFile(f);
    res.writeHead(200, {
      'content-type': TYPES[extname(f)] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  }
}).listen(PORT, () => console.log('serve dist on http://localhost:' + PORT));
