// Verification-only: drives the running web app (with the mock API) in an installed browser,
// saves screenshots and reports console errors and horizontal overflow.
import { chromium, type Page } from 'playwright-core';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const BASE = 'http://localhost:3100';
const OUT = fileURLToPath(new URL('../../../../docs/screenshots/wave1/', import.meta.url));
mkdirSync(OUT, { recursive: true });

const sizes = { desktop: { width: 1440, height: 900 }, mobile: { width: 390, height: 844 } } as const;
const screens = [
  ['overview', '/overview'],
  ['api-access', '/api-access'],
  ['billing', '/billing'],
  ['invoice', '/billing/invoice/p3'],
  ['admin-payments', '/admin/payments'],
  ['models', '/models'],
  ['settings', '/settings'],
  ['unbuilt-people', '/people'],
] as const;

const problems: string[] = [];
const browser = await chromium.launch({ channel: process.env.CHANNEL ?? 'msedge', headless: true });

async function shot(page: Page, name: string) {
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(400);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  if (overflow > 1) problems.push(`${name}: horizontal overflow ${overflow}px`);
  await page.screenshot({ path: `${OUT}${name}.png`, fullPage: true });
}

for (const locale of ['fa', 'en'] as const) {
  for (const [sizeName, viewport] of Object.entries(sizes)) {
    const context = await browser.newContext({ viewport, locale: 'en-US' });
    const page = await context.newPage();
    const tag = `${locale}-${sizeName}`;
    page.on('console', (m) => {
      // The signed-out probe of /api/me answers 401 by design.
      if ((m.type() === 'error' || m.type() === 'warning') && !m.text().includes('status of 401'))
        problems.push(`${tag} console ${m.type()}: ${m.text().slice(0, 300)}`);
    });
    page.on('pageerror', (e) => problems.push(`${tag} pageerror: ${e.message}`));

    await page.goto(`${BASE}/${locale}`);
    await shot(page, `${tag}-landing`);
    await page.goto(`${BASE}/${locale}/sign-in`);
    await shot(page, `${tag}-sign-in`);
    await page.fill('#email', 'operator@mock.test');
    await page.fill('#password', 'wrong');
    await page.click('button[type=submit]');
    await page.getByRole('alert').filter({ hasText: /./ }).first().waitFor();
    await shot(page, `${tag}-sign-in-error`);
    problems.splice(0, problems.length, ...problems.filter((p) => !p.includes('401')));
    await page.fill('#password', 'mock-password');
    await page.click('button[type=submit]');
    await page.waitForURL(`**/${locale}/overview`);

    for (const [name, path] of screens) {
      await page.goto(`${BASE}/${locale}${path}`);
      await page.locator('h1').first().waitFor();
      await shot(page, `${tag}-${name}`);
    }

    // API key: create, show once, revoke confirmation.
    await page.goto(`${BASE}/${locale}/api-access`);
    await page.getByRole('button', { name: locale === 'fa' ? 'کلید جدید' : 'New key' }).click();
    await page.fill('#key-name', `shot-${tag}`);
    await shot(page, `${tag}-key-form`);
    await page.getByRole('button', { name: locale === 'fa' ? 'ساخت کلید' : 'Create key' }).click();
    await page.getByTestId('secret').waitFor({ timeout: 30_000 }).catch(async (error: unknown) => {
      await page.screenshot({ path: 'test-failure.png' });
      console.warn(problems.join('\n'));
      throw error;
    });
    await shot(page, `${tag}-key-secret`);
    await page.getByRole('button', { name: locale === 'fa' ? 'ذخیره کردم' : 'I have stored it' }).click();
    if (await page.getByText('not-a-real-secret').count()) problems.push(`${tag}: secret still in the page`);
    await page.getByRole('button', { name: new RegExp(`shot-${tag}`) }).first().click();
    await shot(page, `${tag}-revoke-confirm`);
    await page.keyboard.press('Escape');

    // Top-up: the server's amounts are shown.
    await page.goto(`${BASE}/${locale}/billing`);
    await page.getByRole('button', { name: locale === 'fa' ? 'درخواست افزایش اعتبار' : 'Request top-up' }).click();
    await page.fill('#amount', locale === 'fa' ? '۳۰۰۰۰۰۰' : '3000000');
    await page.getByRole('button', { name: locale === 'fa' ? 'ساخت پیش‌فاکتور' : 'Create pro forma invoice' }).click();
    await page.getByRole('link', { name: locale === 'fa' ? /مشاهده پیش‌فاکتور/ : /Open invoice/ }).waitFor();
    await shot(page, `${tag}-topup-created`);
    await page.getByRole('link', { name: locale === 'fa' ? /مشاهده پیش‌فاکتور/ : /Open invoice/ }).click();
    await page.fill('#reference', 'TRX-556677');
    await page.getByRole('button', { name: locale === 'fa' ? 'ثبت واریز' : 'Submit' }).click();
    await page.locator('#reference').waitFor({ state: 'detached' });
    await page.emulateMedia({ media: 'print' });
    await shot(page, `${tag}-invoice-print`);
    await page.emulateMedia({ media: 'screen' });

    // Operator approval.
    await page.goto(`${BASE}/${locale}/admin/payments`);
    await page.getByRole('button', { name: locale === 'fa' ? 'تأیید' : 'Approve', exact: true }).first().click();
    await shot(page, `${tag}-approve-confirm`);
    await page.getByRole('button', { name: locale === 'fa' ? 'تأیید و شارژ کیف پول' : 'Approve and credit wallet' }).click();
    await page.getByText(locale === 'fa' ? 'پرداخت تأیید شد.' : 'Payment approved.').waitFor();

    if (sizeName === 'mobile') {
      await page.getByRole('button', { name: locale === 'fa' ? 'باز کردن منو' : 'Open menu' }).click();
      await shot(page, `${tag}-menu`);
      await page.keyboard.press('Escape');
    }
    await context.close();
  }
}
await browser.close();
console.warn(problems.length ? [...new Set(problems)].join('\n') : 'no console errors or overflow');
