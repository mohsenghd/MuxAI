// Verification-only: signs in to the running web app against the REAL API with the seeded demo
// accounts and reports console errors, contract mismatches, error states, overflow and tables
// that do not fit. Credentials are read from the local file and never written anywhere.
// Run: node test/real-api/check.ts <credentials file> [screenshot dir]
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { chromium, type Page } from 'playwright-core';

const BASE = process.env.WEB ?? 'http://localhost:3100';
const users = (JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as { users: Record<string, { password: string }> }).users;
const OUT = process.argv[3];
if (OUT) mkdirSync(OUT, { recursive: true });

const WIDTHS = (process.env.WIDTHS ?? '1440,1280,1200,1024,390').split(',').map(Number);
const LOCALES = (process.env.LOCALES ?? 'fa,en').split(',');
// THEME=dark saves the choice in the theme cookie before the first page loads.
const THEME = process.env.THEME;
const operator = ['/admin', '/admin/customers', '/admin/customers/ws_demo_funded', '/admin/providers', '/admin/providers>first', '/admin/models', '/admin/payments', '/admin/reports', '/admin/health', '/admin/settings'];
const admin = ['/overview', '/studio', '/api-access', '/models', '/people', '/billing', '/settings', '/notifications'];
const reseller = ['/reseller', '/reseller/customers', '/reseller/credit', '/reseller/usage', '/reseller/transactions'];
const only = process.env.ONLY?.split(',');
const accounts: [account: string, screens: string[]][] = [
  ['operator@', operator],
  ['admin@funded.', admin],
  ['member@funded.', ['/overview', '/api-access', '/billing', '/settings', '/notifications']],
  ['admin@empty.', ['/overview', '/api-access', '/billing']],
  ['admin@reseller.', reseller],
  // Signed out.
  ['', ['/sign-in', '/forgot-password', '']],
];

const problems = new Set<string>();
const browser = await chromium.launch({ channel: process.env.CHANNEL ?? 'msedge', headless: true });

async function inspect(page: Page, tag: string) {
  await page.waitForLoadState('networkidle', { timeout: 60_000 }).catch(() => problems.add(`${tag}: network never idle`));
  await page.locator('[role=status][aria-busy=true], [data-skeleton]').first().waitFor({ state: 'detached', timeout: 15_000 }).catch(() => {});
  await page.waitForTimeout(300);
  const found = await page.evaluate(() => {
    const result: string[] = [];
    const overflow = document.documentElement.scrollWidth - window.innerWidth;
    if (overflow > 1) result.push(`page overflows by ${overflow}px`);
    // The document ends where its content does: nothing hidden stretches it below the layout.
    const layout = document.querySelector('main')?.parentElement;
    const below = layout ? document.documentElement.scrollHeight - Math.max(window.innerHeight, layout.getBoundingClientRect().bottom + window.scrollY) : 0;
    if (below > 1) result.push(`page is ${Math.round(below)}px longer than its layout`);
    for (const table of document.querySelectorAll('table')) {
      const wrap = table.parentElement!;
      if (!table.closest('.sr-only') && wrap.offsetParent && wrap.scrollWidth - wrap.clientWidth > 1)
        result.push(`table "${table.getAttribute('aria-label') ?? table.querySelector('caption')?.textContent}" scrolls by ${wrap.scrollWidth - wrap.clientWidth}px`);
    }
    return result;
  });
  for (const item of found) problems.add(`${tag}: ${item}`);
  if (await page.getByText(/Could not load this data|دریافت اطلاعات ناموفق بود/).count()) problems.add(`${tag}: error state shown`);
  if (OUT) await page.screenshot({ path: path.join(OUT, `${tag.replaceAll(/[/:>]/g, '_')}.png`), fullPage: true });
}

for (const [prefix, all] of accounts) {
  const screens = only ? all.filter((s) => only.includes(s)) : all;
  if (!screens.length) continue;
  const email = prefix ? Object.keys(users).find((e) => e.startsWith(prefix)) : null;
  if (email === undefined) {
    problems.add(`no seeded account ${prefix}`);
    continue;
  }
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  if (THEME) await context.addCookies([{ name: 'muxai_theme', value: THEME, url: BASE }]);
  const page = await context.newPage();
  let tag = prefix;
  page.on('console', (m) => {
    if ((m.type() === 'error' || m.type() === 'warning') && !m.text().includes('status of 401'))
      problems.add(`${tag} console: ${m.text().slice(0, 600)}`);
  });
  page.on('pageerror', (e) => problems.add(`${tag} pageerror: ${e.message}`));
  page.on('response', (r) => {
    if (r.url().includes('/api/') && r.status() >= 400 && r.status() !== 401) problems.add(`${tag}: HTTP ${r.status()} ${new URL(r.url()).pathname}`);
  });
  if (email) {
    await page.goto(`${BASE}/en/sign-in`);
    await page.waitForLoadState('networkidle');
    await page.fill('#email', email);
    await page.fill('#password', users[email]!.password);
    await page.click('button[type=submit]');
    await page.waitForURL((url) => !url.pathname.endsWith('/sign-in'), { timeout: 60_000 });
  }

  for (const locale of LOCALES) {
    for (const screen of screens) {
      tag = `${prefix.replace('@', '')}${screen}:${locale}`;
      await page.setViewportSize({ width: 1440, height: 900 });
      // "path>first" opens the detail page behind the first row's link.
      const [target, detail] = screen.split('>');
      await page.goto(`${BASE}/${locale}${target}`);
      if (detail) {
        await page.locator('main table a').first().click();
        await page.waitForURL((url) => !url.pathname.endsWith(target!));
      }
      // A user without a workspace sees an empty state instead of the screen's heading.
      await page.locator('main h1, main h2, main h3').first().waitFor({ timeout: 60_000 })
        .catch(() => problems.add(`${tag}: no heading`));
      const tabs = await page.getByRole('tab').count();
      for (let i = 0; i < Math.max(tabs, 1); i++) {
        if (tabs) await page.getByRole('tab').nth(i).click();
        for (const width of WIDTHS) {
          await page.setViewportSize({ width, height: 900 });
          await inspect(page, `${tag}${tabs ? `-tab${i}` : ''}@${width}`);
        }
      }
    }
  }
  await context.close();
}
await browser.close();
console.warn(problems.size ? [...problems].join('\n') : 'no problems found');
