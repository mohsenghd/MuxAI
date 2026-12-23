// Smoke checks only. Workflow specs arrive with the features they cover.
import { apiUrl, expect, test } from './fixtures.ts';

test('API reports ready', async ({ request }) => {
  const response = await request.get(`${apiUrl}/health/ready`);
  expect(response.status()).toBe(200);
  expect(await response.json()).toMatchObject({ status: 'ok' });
});

test('web root renders in the requested language and direction', async ({ page, uiLocale }) => {
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(error.message));

  const response = await page.goto(`/${uiLocale}`, { waitUntil: 'networkidle' });
  expect(response?.ok()).toBeTruthy();
  const html = page.locator('html');
  await expect(html).toHaveAttribute('lang', uiLocale);
  await expect(html).toHaveAttribute('dir', uiLocale === 'fa' ? 'rtl' : 'ltr');
  await expect(page.locator('body')).not.toBeEmpty();
  // No horizontal scrolling at any tested width.
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  expect(errors).toEqual([]);
});
