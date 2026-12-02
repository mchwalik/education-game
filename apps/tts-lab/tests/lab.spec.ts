import { expect, test } from '@playwright/test';

test('tts-lab ładuje się i pokazuje 10 zdań, środowisko oraz przyciski', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

  await page.goto('/');
  await expect(page).toHaveTitle(/TTS Lab/);
  await expect(page.getByRole('button', { name: 'Pobierz model' })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Generuj 10 zdań' })).toBeDisabled();
  await expect(page.locator('#sentences .sent')).toHaveCount(10);
  await expect(page.locator('#sentences .sent').first()).toContainText('c1s01');
  await expect(page.locator('#envTable')).toContainText('crossOriginIsolated');
  // serwer lab wysyła COOP/COEP => wielowątkowy WASM możliwy
  expect(await page.evaluate(() => self.crossOriginIsolated)).toBe(true);
  // ustawienia
  await expect(page.locator('#voice')).toHaveValue('af_heart');
  expect(errors).toEqual([]);
});

// Pełny test z prawdziwym modelem (pobiera ~92 MB z Hugging Face) – uruchom: LAB_E2E_MODEL=1 npm run test:e2e
test('pełny przebieg q8/WASM: pobranie, 2 zdania, słowo z wycinka', async ({ page }) => {
  test.skip(!process.env.LAB_E2E_MODEL, 'ustaw LAB_E2E_MODEL=1, aby pobrać model');
  test.setTimeout(20 * 60_000);
  await page.goto('/');
  await page.evaluate(() =>
    (window as never as { __lab: { configure(c: object): void } }).__lab.configure({
      backend: 'wasm',
      dtype: 'q8',
    }),
  );
  await page.getByRole('button', { name: 'Pobierz model' }).click();
  await expect(page.getByRole('button', { name: 'Generuj 10 zdań' })).toBeEnabled({
    timeout: 15 * 60_000,
  });
  const res = await page.evaluate(async () => {
    const lab = (
      window as never as {
        __lab: {
          runAll(): Promise<void>;
          results(): Promise<{
            sentences: { id: string; audioSec?: number; wordsOffered?: number }[];
          }>;
        };
      }
    ).__lab;
    await lab.runAll();
    return lab.results();
  });
  const ok = res.sentences.filter((s) => (s.audioSec ?? 0) > 0);
  expect(ok.length).toBe(10);
  expect(ok.every((s) => (s.wordsOffered ?? 0) > 0)).toBe(true);
});
