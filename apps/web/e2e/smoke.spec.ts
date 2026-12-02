import { expect, test } from '@playwright/test';

test('strona się ładuje', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveTitle('Education game');
  await expect(page.locator('h1')).toHaveText('Education game — szkielet');
});

test('manifest jest poprawny', async ({ page, request }) => {
  await page.goto('/');
  const href = await page.locator('link[rel="manifest"]').getAttribute('href');
  expect(href).toBeTruthy();
  const res = await request.get(href!);
  expect(res.ok()).toBe(true);
  const m = await res.json();
  expect(m.name).toBe('Education game');
  expect(m.lang).toBe('pl');
  expect(m.display).toBe('standalone');
  expect(m.start_url).toBe('/');
  const sizes = m.icons.map((i: { sizes: string }) => i.sizes);
  expect(sizes).toContain('192x192');
  expect(sizes).toContain('512x512');
  for (const icon of m.icons) {
    const r = await request.get(icon.src);
    expect(r.ok(), icon.src).toBe(true);
  }
});

test('service worker się rejestruje', async ({ page }) => {
  await page.goto('/');
  const scope = await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.ready;
    return reg.scope;
  });
  expect(scope).toBe('http://localhost:4173/');
});

test.describe('service worker a API pod tym samym originem (/v1/*)', () => {
  test('/v1/* idzie zawsze do sieci: bez cache SW i bez HTML zamiast JSON, także offline', async ({
    page,
    context,
  }) => {
    await page.goto('/');
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload(); // po reloadzie strona jest kontrolowana przez SW
    await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);

    const call = () =>
      page.evaluate(async () => {
        const r = await fetch('/v1/ping');
        return { type: r.headers.get('content-type'), body: await r.text() };
      });
    const first = await call();
    const second = await call();
    expect(first.type).toContain('application/json');
    // licznik rośnie: oba żądania doszły do serwera (żadne nie wyszło z cache)
    expect(JSON.parse(second.body).hits).toBe(JSON.parse(first.body).hits + 1);

    // nic z /v1/ nie wylądowało w żadnym cache SW
    const cached = await page.evaluate(async () => {
      for (const name of await caches.keys()) {
        const c = await caches.open(name);
        for (const req of await c.keys())
          if (new URL(req.url).pathname.startsWith('/v1/')) return req.url;
      }
      return null;
    });
    expect(cached).toBeNull();

    // offline: API daje zwykły błąd sieci (nie HTML powłoki), a nawigacja nadal dostaje powłokę z cache
    await context.setOffline(true);
    const offline = await page.evaluate(async () => {
      try {
        const r = await fetch('/v1/ping');
        return { ok: true, type: r.headers.get('content-type') };
      } catch (e) {
        return { ok: false, error: String(e) };
      }
    });
    expect(offline.ok).toBe(false);
    await page.goto('/');
    await expect(page.locator('h1')).toHaveText('Education game — szkielet');
    await context.setOffline(false);
  });
});
