// Verification-only: the theme control of the user menu against the running app, and dark
// screenshots of what a plain page visit does not show (open menu and dialog, invoice, a Studio
// answer with a code block).
// Run: node test/real-api/theme.ts <credentials file> [screenshot dir]
import { mkdirSync, readFileSync } from 'node:fs';
import { chromium, type Page } from 'playwright-core';

const BASE = process.env.WEB ?? 'http://localhost:3100';
const users = (JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as { users: Record<string, { password: string }> }).users;
const OUT = process.argv[3];
if (OUT) mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ channel: process.env.CHANNEL ?? 'msedge', headless: true });
const problems: string[] = [];

const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
page.setDefaultTimeout(30_000);
page.on('console', (m) => {
  if (m.type() === 'error' && !m.text().includes('status of 401')) problems.push(`console: ${m.text().slice(0, 300)}`);
});
const dark = (target: Page) => target.evaluate(() => document.documentElement.classList.contains('dark'));
const expect = (ok: boolean, what: string) => {
  if (!ok) problems.push(what);
};
const shot = async (name: string) => {
  if (OUT) await page.screenshot({ path: `${OUT}/dark-${name}.png` });
};

const email = Object.keys(users).find((e) => e.startsWith('admin@funded.'))!;
await page.goto(`${BASE}/en/sign-in`);
await page.waitForLoadState('networkidle');
expect(!(await dark(page)), 'light system, no saved choice: should be light');
await page.emulateMedia({ colorScheme: 'dark' });
await page.waitForFunction(() => document.documentElement.classList.contains('dark'));
await page.emulateMedia({ colorScheme: 'light' });
await page.fill('#email', email);
await page.fill('#password', users[email]!.password);
await page.getByTestId('sign-in-submit').click();
await page.waitForURL((url) => !url.pathname.endsWith('/sign-in'), { timeout: 60_000 });
await page.waitForLoadState('networkidle');

const userMenu = () => page.getByRole('button', { name: /User menu|منوی کاربر|حساب/ });
await userMenu().click();
await page.getByTestId('theme-dark').click();
expect(await dark(page), 'choosing dark did not apply it');

// Applied before the first paint after a reload: the class is there while the body is still empty.
await context.addInitScript(() => {
  new MutationObserver((_, observer) => {
    if (!document.body) return;
    observer.disconnect();
    (window as unknown as { darkAtBody: boolean }).darkAtBody = document.documentElement.classList.contains('dark');
  }).observe(document, { childList: true, subtree: true });
});
await page.reload();
await page.waitForLoadState('networkidle');
expect(await page.evaluate(() => (window as unknown as { darkAtBody?: boolean }).darkAtBody === true), 'the page was first built light');

for (const locale of ['en', 'fa']) {
  for (const [width, height] of [[1440, 900], [390, 844]] as const) {
    const tag = `${locale}-${width}`;
    await page.setViewportSize({ width, height });
    await page.goto(`${BASE}/${locale}/billing`);
    await page.waitForLoadState('networkidle');
    expect(await dark(page), `${tag}: the choice was not kept`);
    await userMenu().click();
    await page.getByTestId('theme-dark').waitFor();
    expect((await page.getByTestId('theme-dark').getAttribute('aria-checked')) === 'true', `${tag}: menu does not mark the choice`);
    await shot(`menu-${tag}`);
    await page.keyboard.press('Escape');

    await page.goto(`${BASE}/${locale}/people`);
    await page.waitForLoadState('networkidle');
    await page.getByTestId('invite-member').click();
    await page.getByRole('dialog').waitFor();
    await shot(`dialog-${tag}`);
    await page.keyboard.press('Escape');

    await page.goto(`${BASE}/${locale}/billing`);
    await page.waitForLoadState('networkidle');
    await page.getByRole('tab', { name: locale === 'en' ? 'Payment requests' : /درخواست‌های پرداخت/ }).click();
    await page.locator('main a[href*="/billing/invoice/"]:visible').first().click();
    await page.waitForURL(/\/billing\/invoice\//);
    await page.waitForLoadState('networkidle');
    if (OUT) await page.screenshot({ path: `${OUT}/dark-invoice-${tag}.png`, fullPage: true });
  }
}

// A Studio answer, then the playground's highlighted code.
// AI Studio needs a subscription seat: the member has one.
await context.clearCookies();
await context.addCookies([{ name: 'muxai_theme', value: 'dark', url: BASE }]);
const member = Object.keys(users).find((e) => e.startsWith('member@funded.'))!;
await page.setViewportSize({ width: 1440, height: 900 });
await page.goto(`${BASE}/en/sign-in`);
await page.waitForLoadState('networkidle');
await page.fill('#email', member);
await page.fill('#password', users[member]!.password);
await page.getByTestId('sign-in-submit').click();
await page.waitForURL((url) => !url.pathname.endsWith('/sign-in'), { timeout: 60_000 });
await page.goto(`${BASE}/en/studio`);
await page.waitForLoadState('networkidle');
await page.getByRole('textbox', { name: 'Message' }).or(page.locator('main textarea').last()).first().fill('Show **bold**, a list and code.');
await page.keyboard.press('Enter');
await page.waitForTimeout(4000);
await shot('studio-answer');
await page.getByRole('tab', { name: 'Playground' }).click();
await page.waitForLoadState('networkidle');
await page.screenshot(OUT ? { path: `${OUT}/dark-studio-playground.png`, fullPage: true } : {});

await browser.close();
console.warn(problems.length ? problems.join('\n') : 'no problems found');
