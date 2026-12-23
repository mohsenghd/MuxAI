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
const operator = ['/admin', '/admin/customers', '/admin/customers/ws_demo_funded', '/admin/providers', '/admin/models', '/admin/payments', '/admin/reports', '/admin/health', '/admin/settings'];
const admin = ['/overview', '/api-access', '/models', '/people', '/billing', '/settings', '/notifications'];
const reseller = ['/reseller', '/reseller/customers', '/reseller/credit', '/reseller/usage', '/reseller/transactions'];
const only = process.env.ONLY?.split(',');
const accounts: [account: string, screens: string[]][] = [
  ['operator@', operator],
  ['admin@funded.', admin],
  ['member@funded.', ['/overview', '/api-access', '/billing', '/settings', '/notifications']],
  ['admin@empty.', ['/overview', '/api-access', '/billing']],
  ['admin@reseller.', reseller],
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
    for (const table of document.querySelectorAll('table')) {
      const wrap = table.parentElement!;
      if (wrap.offsetParent && wrap.scrollWidth - wrap.clientWidth > 1)
        result.push(`table "${table.getAttribute('aria-label') ?? table.querySelector('caption')?.textContent}" scrolls by ${wrap.scrollWidth - wrap.clientWidth}px`);
    }
    return result;
  });
  for (const item of found) problems.add(`${tag}: ${item}`);
  if (await page.getByText(/Could not load this data|دریافت اطلاعات ناموفق بود/).count()) problems.add(`${tag}: error state shown`);
  if (OUT) await page.screenshot({ path: path.join(OUT, `${tag.replaceAll(/[/:]/g, '_')}.png`), fullPage: true });
}

for (const [prefix, all] of accounts) {
  const screens = only ? all.filter((s) => only.includes(s)) : all;
  if (!screens.length) continue;
  const email = Object.keys(users).find((e) => e.startsWith(prefix));
  if (!email) {
    problems.add(`no seeded account ${prefix}`);
    continue;
  }
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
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
  await page.goto(`${BASE}/en/sign-in`);
  await page.waitForLoadState('networkidle');
  await page.fill('#email', email);
  await page.fill('#password', users[email]!.password);
  await page.click('button[type=submit]');
  await page.waitForURL((url) => !url.pathname.endsWith('/sign-in'), { timeout: 60_000 });

  for (const locale of LOCALES) {
    for (const screen of screens) {
      tag = `${prefix.replace('@', '')}${screen}:${locale}`;
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${BASE}/${locale}${screen}`);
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
