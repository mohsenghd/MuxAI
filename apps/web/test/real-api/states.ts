// Verification-only: creates, through the REAL API, the states the demo seed does not contain
// (an over-limit budget, low-balance and budget-threshold notifications) and checks them and the
// empty deletion/closed-wallet lists in the browser. Needs a freshly seeded private database and a
// running worker (alerts are delivered by a job).
// Run: node test/real-api/states.ts <credentials file> [screenshot dir]
import { mkdirSync, readFileSync } from 'node:fs';
import { chromium, type Page } from 'playwright-core';

const BASE = process.env.WEB ?? 'http://localhost:3100';
const API = process.env.API ?? 'http://localhost:3102';
const users = (JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as { users: Record<string, { password: string }> }).users;
const OUT = process.argv[3];
if (OUT) mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ channel: process.env.CHANNEL ?? 'msedge', headless: true });
const problems: string[] = [];
const passed: string[] = [];

async function signIn(prefix: string): Promise<Page> {
  const email = Object.keys(users).find((e) => e.startsWith(prefix))!;
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  page.on('console', (m) => {
    if (m.type() === 'error' && !m.text().includes('status of 401')) problems.push(`${prefix} console: ${m.text().slice(0, 300)}`);
  });
  await page.goto(`${BASE}/en/sign-in`);
  await page.waitForLoadState('networkidle');
  await page.fill('#email', email);
  await page.fill('#password', users[email]!.password);
  await page.getByTestId('sign-in-submit').click();
  await page.waitForURL((url) => !url.pathname.endsWith('/sign-in'), { timeout: 60_000 });
  return page;
}

/** A call from the signed-in page itself, so cookies, origin and CSRF are the browser's. */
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

async function step(name: string, run: () => Promise<void>) {
  try {
    await run();
    passed.push(name);
  } catch (error) {
    problems.push(`${name} FAILED: ${(error as Error).message.split('\n').slice(0, 4).join(' ')}`);
  }
}

async function shot(page: Page, name: string) {
  if (OUT) await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: true });
}

async function visit(page: Page, path: string) {
  await page.goto(`${BASE}${path}`);
  await page.waitForLoadState('networkidle');
}

const operator = await signIn('operator@');
await step('empty deletion-request and closed-wallet lists', async () => {
  await visit(operator, '/en/admin/customers');
  await operator.getByRole('tab', { name: 'Deletion requests' }).click();
  await operator.getByText('No requests').waitFor();
  await shot(operator, 'state-deletions-empty');
  await visit(operator, '/en/admin/reports');
  await operator.getByRole('tab', { name: 'Closed wallets' }).click();
  await operator.getByText('No closed wallet holds credit').waitFor();
  await shot(operator, 'state-closed-wallets-empty');
});

const admin = await signIn('admin@low.');
await step('spend past the low-balance and budget thresholds', async () => {
  await call(admin, '/api/billing/budgets/workspace', 'PUT', { limit: '0.05', period: 'MONTHLY' });
  const key = await call<{ secret: string }>(admin, '/api/workspaces/current/api-keys', 'POST', {
    name: 'states-check',
    expiresAt: null,
    spendingLimit: null,
    allowedModels: null,
  });
  let served = 0;
  let refusal = 'none';
  // Stops at the first refusal: the budget or the balance is then used up.
  for (let i = 0; i < 150; i++) {
    const response = await fetch(`${API}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key.secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'muxai-demo-large',
        max_tokens: 200,
        messages: [{ role: 'user', content: 'Count the thresholds. '.repeat(150) }],
      }),
    });
    if (response.ok) await response.arrayBuffer();
    if (!response.ok) {
      refusal = `${response.status} ${await response.text()}`.slice(0, 300);
      break;
    }
    served++;
  }
  console.warn(`served ${served}, then ${refusal}`);
  if (served === 0) throw new Error('no request was served');
  // More than was used: the cap is now exceeded.
  await call(admin, '/api/billing/budgets/workspace', 'PUT', { limit: '0.000001', period: 'MONTHLY' });
});
await step('over-limit budget is shown', async () => {
  for (const locale of ['en', 'fa']) {
    await visit(admin, `/${locale}/billing`);
    await admin.getByRole('tab', { name: locale === 'en' ? 'Budgets' : /بودجه‌ها/ }).click();
    await admin.getByText(locale === 'en' ? /Over the limit/i : /بیش از سقف|فراتر/).first().waitFor();
    await shot(admin, `state-over-limit-${locale}`);
  }
});
await step('low-balance and budget notifications arrive and read as sentences', async () => {
  let kinds: string[] = [];
  for (let i = 0; i < 25; i++) {
    const page = await call<{ kind: string }[]>(admin, '/api/notifications');
    kinds = page.map((n) => n.kind);
    if (kinds.includes('wallet.low_balance') && kinds.includes('budget.threshold')) break;
    await admin.waitForTimeout(4000);
  }
  for (const kind of ['wallet.low_balance', 'budget.threshold']) {
    if (!kinds.includes(kind)) throw new Error(`no ${kind} notification (${kinds.join(', ') || 'none'})`);
  }
  await visit(admin, '/en/notifications');
  await admin.getByText(/Wallet balance is running low/).first().waitFor();
  await admin.getByText(/The budget of the workspace reached/).first().waitFor();
  await shot(admin, 'state-notifications-en');
  await visit(admin, '/fa/notifications');
  await shot(admin, 'state-notifications-fa');
});

await browser.close();
console.warn(`passed: ${passed.join(', ')}\n${problems.length ? problems.join('\n') : 'no problems found'}`);
