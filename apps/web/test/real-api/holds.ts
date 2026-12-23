// Verification-only: creates real holds with the demo provider's directives (a provider that never
// answers, and one that stalls mid-answer; the operator first shortens that route's timeouts, so use
// a private database) and checks the held-credit panel and usage badges in the browser,
// for an admin (wallet, through the public API) and a member (allowance, through AI Studio). The
// other reasons (`usage_unknown`, `interrupted`) are not producible this way; test/holds.test.tsx
// covers them.
// Run: node test/real-api/holds.ts <credentials file> [screenshot dir]
import { mkdirSync, readFileSync } from 'node:fs';
import { chromium, type Page } from 'playwright-core';

const BASE = process.env.WEB ?? 'http://localhost:3100';
const API = process.env.API ?? 'http://localhost:3102';
const users = (JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as { users: Record<string, { password: string }> }).users;
const OUT = process.argv[3];
if (OUT) mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ channel: process.env.CHANNEL ?? 'msedge', headless: true });
const problems: string[] = [];

async function signIn(prefix: string): Promise<Page> {
  const email = Object.keys(users).find((e) => e.startsWith(prefix))!;
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  page.on('console', (m) => {
    // A cut-off Studio answer is what this script provokes.
    if (m.type() === 'error' && !/status of (401|502|504)/.test(m.text())) problems.push(`${prefix} console: ${m.text().slice(0, 300)}`);
  });
  await page.goto(`${BASE}/en/sign-in`);
  await page.waitForLoadState('networkidle');
  await page.fill('#email', email);
  await page.fill('#password', users[email]!.password);
  await page.getByTestId('sign-in-submit').click();
  await page.waitForURL((url) => !url.pathname.endsWith('/sign-in'), { timeout: 60_000 });
  return page;
}

async function check(page: Page, who: string, figure: string) {
  for (const locale of ['en', 'fa']) {
    for (const width of [1280, 375]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${BASE}/${locale}/billing`);
      await page.waitForLoadState('networkidle');
      const panel = page.getByTestId('held-credit');
      await panel.getByTestId('holds-totals').waitFor();
      const totals = await panel.getByTestId('holds-totals').locator('dt').allInnerTexts();
      if (totals.length !== 1) problems.push(`${who} ${locale}: totals shown: ${totals.join(', ')}`);
      if (locale === 'en' && totals[0] !== figure) problems.push(`${who}: expected "${figure}", saw "${totals[0]}"`);
      const tab = page.getByRole('tab', { name: locale === 'en' ? 'Usage' : 'مصرف', exact: true });
      await tab.click();
      await page.waitForLoadState('networkidle');
      const badge = page.getByTestId('usage-hold').filter({ visible: true }).first();
      await badge.locator('summary').click();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      if (overflow > 1) problems.push(`${who} ${locale}@${width}: overflows by ${overflow}px`);
      if (OUT) await page.screenshot({ path: `${OUT}/holds-${who}-${locale}-${width}.png`, fullPage: true });
    }
  }
}

/** A call from the signed-in page, so cookies, origin and CSRF are the browser's. */
async function call<T>(page: Page, path: string, method = 'GET', body?: unknown): Promise<T> {
  return page.evaluate(
    async ({ api, path, method, body }) => {
      const me = await (await fetch(`${api}/api/me`, { credentials: 'include' })).json();
      const response = await fetch(`${api}${path}`, {
        method,
        credentials: 'include',
        headers: { ...(method === 'GET' ? {} : { 'x-muxai-csrf': me.data.csrfToken }), ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const json = await response.json();
      if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${json.error?.code}`);
      return json.data;
    },
    { api: API, path, method, body },
  ) as Promise<T>;
}

const operator = await signIn('operator@');
const models = await call<{ id: string; routes: { id: string }[] }[]>(operator, '/api/admin/models');
for (const route of models.find((m) => m.id === 'muxai-demo-large')!.routes) {
  await call(operator, `/api/admin/routes/${route.id}`, 'PATCH', { firstContentTimeoutMs: 2000, idleTimeoutMs: 2000 });
}

const admin = await signIn('admin@funded.');
// Before anything is held the panel is absent.
await admin.goto(`${BASE}/en/billing`);
await admin.waitForLoadState('networkidle');
if (await admin.getByTestId('held-credit').count()) problems.push('panel shown although nothing is held');
const { secret } = await call<{ secret: string }>(admin, '/api/workspaces/current/api-keys', 'POST', {
  name: 'holds-check',
  expiresAt: null,
  spendingLimit: null,
  allowedModels: null,
});
for (const directive of ['timeout', 'stall']) {
  const response = await fetch(`${API}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'muxai-demo-large', max_tokens: 200, messages: [{ role: 'user', content: `[[demo:${directive}]] hold` }] }),
  });
  await response.arrayBuffer();
}
await check(admin, 'admin', 'Held from the wallet');

const member = await signIn('member@funded.');
await member.goto(`${BASE}/en/studio`);
await member.waitForLoadState('networkidle');
await member.getByRole('textbox', { name: 'Write a message' }).fill('[[demo:timeout]] hold');
await member.keyboard.press('Enter');
await member.waitForTimeout(8000);
await check(member, 'member', 'Held from the subscription allowance');

await browser.close();
console.warn(problems.length ? problems.join('\n') : 'no problems found');
