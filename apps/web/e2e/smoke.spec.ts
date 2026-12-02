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
