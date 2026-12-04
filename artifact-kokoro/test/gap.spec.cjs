// Pauza między zdaniami w aplikacji (meta.gap_s): ramki ciszy MP3 wstawiane między zdania kwestii w jednym Blobie.
// Prawdziwe klipy MP3 z kodera pipeline'u (fixtures/gap-clips.js). Uruchomienie z katalogu repo:
//   NODE_PATH=$(npm root -g) npx playwright test -c artifact-kokoro/test/playwright.config.cjs
const { test, expect } = require('playwright/test');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ORIGIN = 'http://eg.test';
const SIDS = ['g45:c01:s0001', 'g45:c01:s0002', 'g45:c01:s0003'];

async function open(page, kind, gap) {
  await page.route(ORIGIN + '/**', (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/') return route.fulfill({ body: fs.readFileSync(path.join(__dirname, 'mock-gap.html')), contentType: 'text/html' });
    if (u.pathname === '/eg-core.js') return route.fulfill({ body: fs.readFileSync(path.join(ROOT, 'eg-core.js')), contentType: 'text/javascript' });
    if (u.pathname === '/fixtures/gap-clips.js') return route.fulfill({ body: fs.readFileSync(path.join(__dirname, 'fixtures', 'gap-clips.js')), contentType: 'text/javascript' });
    if (u.pathname.endsWith('index.json')) return route.fulfill({ body: '{"books":[]}', contentType: 'application/json' });
    return route.fulfill({ status: 404, body: 'nf' });
  });
  await page.goto(ORIGIN + '/');
  await page.waitForFunction(() => window.EG && window.EG.audio && window.__srv);
  await page.evaluate(([k, g]) => __srv.mode(k, g), [kind, gap]);
  await page.evaluate((s) => EG.audio.prepare(45, s, s).then(() => 1), SIDS);
  await expect.poll(() => page.evaluate((s) => EG.audio.status({ sids: s }), SIDS)).toBe('ready');
}

/* play() synchronicznie w kliknięciu (iOS), potem bajty Bloba, segmenty i (opcjonalnie) dekodowanie Web Audio */
async function playReq(page, req, decode) {
  // krok 1: kliknięcie (play() synchronicznie w geście), krok 2: stop, krok 3: bajty Bloba — osobne evaluate (diagnostyka)
  const out = await page.evaluate((rq) => {
    let r = null;
    const b = document.getElementById('b');
    b.onclick = () => { r = EG.audio.play('t', rq); };
    b.click();
    const dbg = EG.audio.__debug();
    return { state: r && r.state, src: !!(dbg.el && dbg.el.src.startsWith('blob:')), segs: dbg.lastSegs };
  }, req);
  await page.evaluate(() => EG.audio.stop());
  const more = await page.evaluate(async (dec) => {
    const out = {};
    const u = new Uint8Array(await window.__lastBlob.arrayBuffer());
    out.bytes = Array.from(u);
    if (dec) {
      let ctx = null;
      try {
        ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 24000 });
        const buf = await new Promise((res, rej) => { const p = ctx.decodeAudioData(u.buffer.slice(0), res, rej); if (p && p.catch) p.catch(rej); });
        const x = buf.getChannelData(0), sr = buf.sampleRate, rms = (a, z) => {
          let s = 0, n = 0; for (let i = Math.floor(a * sr); i < Math.min(x.length, Math.floor(z * sr)); i++) { s += x[i] * x[i]; n++; }
          return n ? Math.sqrt(s / n) : -1;
        };
        out.decoded = { dur: buf.duration, sr, rmsAt: dec.map(([a, z]) => rms(a, z)) };
      } catch (e) { out.decoded = { error: String(e && e.message || e) }; }
      try { if (ctx && ctx.close) await ctx.close(); } catch (e) {}
    }
    return out;
  }, decode || null);
  return Object.assign(out, more);
}
const clips = (page) => page.evaluate(() => __srv.clips.map((c) => Array.from(c)));
const frameBytes = (page) => page.evaluate(() => __CLIPS.frame_bytes);

test('kwestia: między zdaniami ramki ciszy gap_s, jeden Blob, segmenty z pauzą', async ({ page }) => {
  await open(page, 'new');
  const c = await clips(page);
  const FB = await frameBytes(page), FD = 0.024, K = Math.round(0.3 / FD); // 13 ramek = 0,312 s (ramka 576 próbek @ 24 kHz)
  const r = await playReq(page, { book: 45, sids: SIDS });
  expect(r.state).toBe('playing');
  expect(r.src).toBe(true);
  // bajty: zdanie1 + K ramek ciszy + zdanie2 + K ramek ciszy + zdanie3 (po ostatnim zdaniu bez pauzy)
  expect(r.bytes.length).toBe(c[0].length + c[1].length + c[2].length + 2 * K * FB);
  expect(r.bytes.slice(0, c[0].length)).toEqual(c[0]);
  const g = r.bytes.slice(c[0].length, c[0].length + K * FB);
  for (let k = 0; k < K; k++) {
    const f = g.slice(k * FB, (k + 1) * FB);
    expect(f.slice(0, 4)).toEqual([0xff, 0xf3, c[0][2] & 0xfc, c[0][3]]);
    expect(f.slice(4).every((x) => x === 0)).toBe(true);
  }
  expect(r.bytes.slice(c[0].length + K * FB, c[0].length + K * FB + c[1].length)).toEqual(c[1]);
  expect(r.bytes.slice(r.bytes.length - c[2].length)).toEqual(c[2]);
  // segmenty: t0 kolejnego zdania = koniec poprzedniego + K × 24 ms
  const d = c.map((x) => (x.length / FB) * FD);
  expect(r.segs.map((s) => s.sid)).toEqual(SIDS);
  expect(r.segs[1].t0).toBeCloseTo(d[0] + K * FD, 6);
  expect(r.segs[2].t0).toBeCloseTo(r.segs[1].t1 + K * FD, 6);
});

test('kwestia: dekodowanie w przeglądarce — długość z pauzą, w pauzie cisza', async ({ page, browserName }) => {
  await open(page, 'new');
  const c = await clips(page);
  const FB = await frameBytes(page), FD = 0.024, K = 13, d = c.map((x) => (x.length / FB) * FD);
  const g0 = d[0], g1 = d[0] + K * FD; // pauza 1 w pliku kwestii
  const r = await playReq(page, { book: 45, sids: SIDS }, [[g0 + 0.06, g1 - 0.01], [0.15, 0.35], [g1 + 0.15, g1 + 0.35]]);
  test.skip(!!(r.decoded && r.decoded.error) && browserName === 'webkit', 'WebKit (Linux/GStreamer) bez dekodera MP3 w Web Audio: ' + (r.decoded && r.decoded.error));
  expect(r.decoded.error).toBeUndefined();
  const total = d[0] + d[1] + d[2] + 2 * K * FD;
  expect(Math.abs(r.decoded.dur - total)).toBeLessThan(0.06); // dekodery przycinają/dokładają opóźnienie ≤ ~1105 próbek
  const [gap, tone1, tone2] = r.decoded.rmsAt;
  expect(gap).toBeLessThan(0.001);
  expect(tone1).toBeGreaterThan(0.1);
  expect(tone2).toBeGreaterThan(0.1);
});

test('pojedyncze zdanie i słowo — bez zmian (bez ramek ciszy)', async ({ page }) => {
  await open(page, 'new');
  const c = await clips(page);
  const one = await playReq(page, { book: 45, sid: SIDS[1] });
  expect(one.state).toBe('playing');
  expect(one.bytes).toEqual(c[1]);
  const w = await playReq(page, { book: 45, word: { sid: SIDS[1], a: 0, b: 0 } });
  expect(w.state).toBe('playing');
  // wycinek ramek tego samego zdania (podciąg bajtów zdania 2)
  const s = c[1].join(','), x = w.bytes.join(',');
  expect(w.bytes.length).toBeGreaterThan(0);
  expect(s.includes(x)).toBe(true);
});

test('stare batche bez gap_s: kwestia = same sklejone zdania (cisza już w pliku)', async ({ page }) => {
  await open(page, 'old');
  const c = await clips(page);
  const r = await playReq(page, { book: 45, sids: SIDS });
  expect(r.state).toBe('playing');
  expect(r.bytes).toEqual([].concat(c[0], c[1], c[2]));
  expect(r.segs[1].t0).toBeCloseTo(r.segs[0].t1, 6);
});

for (const bad of [0, 'x', -1]) {
  test('gap_s = ' + JSON.stringify(bad) + ': bez pauzy', async ({ page }) => {
    await open(page, 'new', bad);
    const c = await clips(page);
    const r = await playReq(page, { book: 45, sids: SIDS });
    expect(r.bytes.length).toBe(c[0].length + c[1].length + c[2].length);
  });
}

test('odtwarzanie kwestii: zdarzenia seg w kolejności, przełączenie dopiero po pauzie', async ({ page, browserName }) => {
  await open(page, 'new');
  const res = await page.evaluate(() => new Promise((done) => {
    const ev = [], t0 = performance.now();
    EG.audio.onState((e) => ev.push({ st: e.state, seg: e.seg, reason: e.reason, ms: performance.now() - t0, ct: EG.audio.__debug().el && EG.audio.__debug().el.currentTime }));
    const b = document.getElementById('b');
    b.onclick = () => { EG.audio.play('t', { book: 45, sids: ['g45:c01:s0001', 'g45:c01:s0002', 'g45:c01:s0003'] }); };
    b.click();
    setTimeout(() => done({ ev, segs: EG.audio.__debug().lastSegs }), 4000);
  }));
  const playing = res.ev.filter((e) => e.st === 'playing');
  const errored = res.ev.some((e) => e.st === 'error');
  test.skip(errored && browserName === 'webkit', 'WebKit (Linux) bez odtwarzania MP3: ' + JSON.stringify(res.ev.slice(-1)));
  expect(playing.map((e) => e.seg)).toEqual([0, 1, 2]);
  // currentTime w chwili przełączenia na zdanie 2 i 3 ≥ jego t0 (nie w trakcie pauzy po poprzednim)
  expect(playing[1].ct).toBeGreaterThanOrEqual(res.segs[1].t0 - 1e-6);
  expect(playing[2].ct).toBeGreaterThanOrEqual(res.segs[2].t0 - 1e-6);
  expect(res.ev[res.ev.length - 1]).toMatchObject({ st: 'idle', reason: 'ended' });
});
