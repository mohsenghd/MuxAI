// Verification-only: exercises the main write actions against the REAL API (local demo seed) and
// reports contract mismatches and error messages. It changes data: use a private database.
// Run: node test/real-api/flows.ts <credentials file>
import { readFileSync } from 'node:fs';
import { chromium, type Page } from 'playwright-core';

const BASE = process.env.WEB ?? 'http://localhost:3100';
const users = (JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as { users: Record<string, { password: string }> }).users;
const browser = await chromium.launch({ channel: process.env.CHANNEL ?? 'msedge', headless: true });
const problems: string[] = [];
const passed: string[] = [];
/** `STATUS METHOD path` of refusals a step provokes on purpose. */
const expected = new Set<string>();

function watch(page: Page, who: string) {
  page.setDefaultTimeout(30_000);
  page.on('console', async (m) => {
    if (m.type() !== 'error' || m.text().includes('status of 401')) return;
    if (m.text().includes('status of 409') && expected.size > 0) return;
    const issues = await m.args()[1]?.jsonValue().catch(() => null);
    problems.push(`${who} console on ${new URL(page.url()).pathname}: ${m.text().slice(0, 80)} ${JSON.stringify(issues)?.slice(0, 600)}`);
  });
  page.on('response', (r) => {
    if (!r.url().includes('/api/') || r.status() < 400 || r.status() === 401) return;
    const line = `${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`;
    if (expected.has(line.replace(/workspaces\/[^/]+\/delete$/, 'workspaces/ID/delete'))) return;
    problems.push(`${who} HTTP ${line}`);
  });
}

async function signIn(prefix: string): Promise<Page> {
  const email = Object.keys(users).find((e) => e.startsWith(prefix))!;
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  watch(page, prefix);
  await page.goto(`${BASE}/en/sign-in`);
  await page.waitForLoadState('networkidle');
  await page.fill('#email', email);
  await page.fill('#password', users[email]!.password);
  await page.getByTestId('sign-in-submit').click();
  await page.waitForURL((url) => !url.pathname.endsWith('/sign-in'), { timeout: 60_000 });
  return page;
}

async function step(name: string, page: Page, run: () => Promise<void>) {
  try {
    await run();
    await page.waitForLoadState('networkidle');
    passed.push(name);
  } catch (error) {
    const alert = await page.getByRole('alert').allInnerTexts().catch(() => []);
    problems.push(`${name} FAILED: ${(error as Error).message.split('\n').slice(0, 6).join(' ')} ${alert.join(' | ')}`);
  }
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
}

const dialog = (page: Page) => page.getByRole('dialog').or(page.getByRole('alertdialog'));
const closed = (page: Page) => dialog(page).waitFor({ state: 'detached' });
const submit = async (page: Page, name: string | RegExp) => dialog(page).getByRole('button', { name }).click();
const stamp = String(Date.now()).slice(-7);

const anonymous = await (await browser.newContext()).newPage();
await step('request access', anonymous, async () => {
  await anonymous.goto(`${BASE}/en`);
  await anonymous.waitForLoadState('networkidle');
  await anonymous.fill('#request-company', `Flow Co ${stamp}`);
  await anonymous.fill('#request-name', 'Flow Person');
  await anonymous.fill('#request-email', `flow${stamp}@example.test`);
  await anonymous.getByTestId('request-access-submit').click();
  await anonymous.locator('#request-access [role=status]').waitFor();
});

const admin = await signIn('admin@funded.');
await step('api key create', admin, async () => {
  await admin.goto(`${BASE}/en/api-access`);
  await admin.getByTestId('create-api-key').click();
  await dialog(admin).locator('input').first().fill(`flow-${stamp}`);
  await admin.getByTestId('create-api-key-submit').click();
  await admin.getByTestId('secret').waitFor();
});
await step('api key edit', admin, async () => {
  await admin.getByRole('button', { name: `Edit key flow-${stamp}` }).click();
  await dialog(admin).locator('input[inputmode=decimal]').fill('5');
  await submit(admin, 'Save');
  await closed(admin);
});
await step('api key rotate', admin, async () => {
  await admin.getByRole('button', { name: `Rotate key flow-${stamp}` }).click();
  await submit(admin, 'Rotate');
  await admin.getByTestId('secret').waitFor();
});
await step('api key revoke', admin, async () => {
  await admin.getByRole('button', { name: `Revoke key flow-${stamp}` }).click();
  await dialog(admin).getByRole('button').last().click();
  await closed(admin);
});
let inviteLink = '';
await step('invite member', admin, async () => {
  await admin.goto(`${BASE}/en/people`);
  await admin.getByTestId('invite-member').click();
  await dialog(admin).locator('input[type=email]').fill(`invitee${stamp}@example.test`);
  await dialog(admin).getByRole('button', { name: /invite|link/i }).click();
  await admin.getByTestId('invite-link').waitFor();
  inviteLink = (await admin.getByTestId('invite-link').innerText()).match(/#token=[A-Za-z0-9_\-.%]+/)![0];
});
await step('accept invitation as a new account', admin, async () => {
  const guest = await (await browser.newContext()).newPage();
  watch(guest, 'invitee');
  await guest.goto(`${BASE}/en/invite${inviteLink}`);
  await guest.getByRole('button', { name: 'Create account' }).click();
  await dialog(guest).locator('input').first().fill('Flow Invitee');
  await dialog(guest).locator('input[type=password]').fill(`Flow-invitee-${stamp}-pass`);
  await dialog(guest).getByRole('button').last().click();
  await guest.waitForURL(/\/overview$/);
  await guest.waitForLoadState('networkidle');
});
await step('top-up and bank reference', admin, async () => {
  await admin.goto(`${BASE}/en/billing`);
  await admin.getByTestId('request-topup').click();
  await admin.fill('#amount', '3000000');
  await admin.getByTestId('request-topup-submit').click();
  await dialog(admin).getByRole('link', { name: /invoice/i }).click();
  await admin.getByTestId('submit-reference').click();
  await dialog(admin).locator('input').fill(`FLOW-${stamp}`);
  await submit(admin, 'Submit');
  await closed(admin);
});
await step('workspace budget', admin, async () => {
  await admin.goto(`${BASE}/en/billing`);
  await admin.getByRole('tab', { name: 'Budgets' }).click();
  await admin.getByRole('button', { name: /^(Edit|Set)$/ }).first().click();
  await dialog(admin).locator('input[inputmode=decimal]').fill('100');
  await submit(admin, 'Save');
  await closed(admin);
});
await step('workspace rate limit add and delete', admin, async () => {
  await admin.goto(`${BASE}/en/settings`);
  await admin.getByRole('button', { name: 'Add limit' }).click();
  await dialog(admin).locator('select').nth(1).selectOption('1h');
  await dialog(admin).locator('input[inputmode=numeric]').first().fill('5000');
  await submit(admin, 'Save');
  await closed(admin);
  await admin.getByRole('button', { name: 'Delete' }).first().click();
  await submit(admin, 'Delete');
  await closed(admin);
});

const operator = await signIn('operator@');
await step('approve payment', operator, async () => {
  await operator.goto(`${BASE}/en/admin/payments`);
  await operator.getByTestId('approve-payment').first().click();
  await submit(operator, 'Approve and credit wallet');
  await closed(operator);
});
await step('grant credit', operator, async () => {
  await operator.goto(`${BASE}/en/admin/customers/ws_demo_empty`);
  await operator.getByTestId('grant-credit').click();
  await dialog(operator).locator('input[inputmode=decimal]').fill('1');
  await operator.getByTestId('grant-credit-submit').click();
  await closed(operator);
});
await step('platform settings', operator, async () => {
  await operator.goto(`${BASE}/en/admin/settings`);
  await operator.getByRole('button', { name: 'Edit' }).nth(1).click();
  await dialog(operator).locator('input').first().fill('Demo Seller');
  await submit(operator, 'Save');
  await closed(operator);
});
await step('provider connection check', operator, async () => {
  await operator.goto(`${BASE}/en/admin/providers`);
  await operator.getByRole('link', { name: 'Manage' }).first().click();
  await operator.getByRole('button', { name: 'Check connection' }).click();
  await submit(operator, 'Check connection');
  await closed(operator);
});
await step('ledger check and CSV', operator, async () => {
  await operator.goto(`${BASE}/en/admin/reports`);
  const download = operator.waitForEvent('download');
  await operator.getByRole('button', { name: 'Export CSV' }).click();
  await download;
  await operator.getByRole('tab', { name: 'Reconciliation' }).click();
  await operator.getByText('Balanced').waitFor();
});

const reseller = await signIn('admin@reseller.');
await step('reseller transfer', reseller, async () => {
  await reseller.goto(`${BASE}/en/reseller/credit`);
  await reseller.getByTestId('transfer-credit').first().click();
  await dialog(reseller).locator('input[inputmode=decimal]').fill('1');
  await reseller.getByTestId('transfer-credit-submit').click();
  await closed(reseller);
});

await step('member overview and billing without the workspace balance', admin, async () => {
  const member = await signIn('member@funded.');
  member.on('request', (r) => {
    if (r.url().endsWith('/api/billing/wallet')) problems.push('member asked for the workspace wallet');
  });
  for (const path of ['overview', 'billing']) {
    await member.goto(`${BASE}/en/${path}`);
    await member.waitForLoadState('networkidle');
  }
  if (process.env.SHOTS) await member.screenshot({ path: `${process.env.SHOTS}/member-billing.png`, fullPage: true });
  await member.goto(`${BASE}/en/overview`);
  await member.waitForLoadState('networkidle');
  if (process.env.SHOTS) await member.screenshot({ path: `${process.env.SHOTS}/member-overview.png`, fullPage: true });
  await member.getByText('Your wallet spend, 30 days').waitFor();
  if (await member.getByText('Available balance').count()) problems.push('member sees a balance');
});
await step('notifications', admin, async () => {
  await admin.goto(`${BASE}/en/billing`);
  await admin.getByTestId('notification-bell').click();
  await admin.waitForURL(/\/notifications$/);
  await admin.waitForLoadState('networkidle');
  if (process.env.SHOTS) await admin.screenshot({ path: `${process.env.SHOTS}/notifications.png`, fullPage: true });
  const readAll = admin.getByTestId('read-all');
  if (await readAll.isEnabled()) await readAll.click();
});
await step('CSV exports of the workspace', admin, async () => {
  await admin.goto(`${BASE}/en/billing`);
  for (const [tab, kind] of [['Transactions', 'transactions'], ['Usage', 'usage'], ['Payment requests', 'payments']] as const) {
    await admin.getByRole('tab', { name: tab }).click();
    const download = admin.waitForEvent('download');
    await admin.getByTestId(`export-${kind}`).click();
    await download;
  }
});
await step('price below minimum, then override with a note', operator, async () => {
  await operator.goto(`${BASE}/en/admin/models`);
  await operator.getByRole('tab', { name: /price/i }).click();
  await operator.getByRole('button', { name: 'New version' }).first().click();
  const amounts = dialog(operator).locator('input[inputmode=decimal]');
  for (let i = 0; i < 4; i++) await amounts.nth(i).fill('0.000001');
  expected.add('409 POST /api/admin/pricing');
  await operator.getByTestId('publish-price-submit').click();
  await operator.getByTestId('price-violations').waitFor();
  if (process.env.SHOTS) await operator.screenshot({ path: `${process.env.SHOTS}/price-violations.png` });
  await dialog(operator).locator('input[type=checkbox]').check();
  await dialog(operator).locator('input[name=note]').fill('flow test override');
  await operator.getByTestId('publish-price-submit').click();
  await closed(operator);
  expected.clear();
});
await step('volume discount', operator, async () => {
  await operator.getByRole('tab', { name: 'Volume discounts' }).click();
  await operator.getByTestId('publish-discounts').click();
  await dialog(operator).locator('textarea').fill('1000 1');
  await dialog(operator).locator('input[type=checkbox]').check();
  await dialog(operator).locator('input[name=note]').fill('flow test');
  await operator.getByTestId('publish-discounts-submit').click();
  await closed(operator);
});
await step('financial report and export', operator, async () => {
  await operator.goto(`${BASE}/en/admin/reports`);
  await operator.getByRole('tab', { name: 'Financial report' }).click();
  for (const group of ['day', 'model', 'provider', 'route', 'workspace']) {
    await operator.locator('#report-group').selectOption(group);
    await operator.waitForLoadState('networkidle');
    await operator.getByTestId('report-table').waitFor();
    if (process.env.SHOTS) await operator.screenshot({ path: `${process.env.SHOTS}/report-${group}.png`, fullPage: true });
  }
  const download = operator.waitForEvent('download');
  await operator.getByTestId('export-report').click();
  await download;
});
await step('create an image model with its media support', operator, async () => {
  await operator.goto(`${BASE}/en/admin/models`);
  await operator.getByRole('button', { name: 'Add model' }).click();
  const form = dialog(operator);
  await form.getByLabel('Model ID').fill(`flow-image-${stamp}`);
  await form.getByLabel('Kind').selectOption('IMAGE');
  await form.getByLabel('Display name').fill('Flow image model');
  await form.getByLabel('Image generation').check();
  await form.getByLabel('Sizes').fill('1024x1024, 1536x1024');
  await form.getByLabel('Maximum count per request').fill('4');
  if (process.env.SHOTS) await operator.screenshot({ path: `${process.env.SHOTS}/model-media-form.png` });
  await operator.getByTestId('model-form-submit').click();
  await closed(operator);
  await operator.getByText(`flow-image-${stamp}`).first().waitFor();
});
await step('add an unverified provider with a prefilled address, then see its history', operator, async () => {
  await operator.goto(`${BASE}/en/admin/providers`);
  await operator.getByTestId('add-provider').click();
  const form = dialog(operator);
  const option = form.locator('option', { hasText: 'implemented but unverified' }).first();
  await form.getByLabel('Kind').selectOption((await option.getAttribute('value'))!);
  await form.getByLabel('Name', { exact: true }).fill(`Flow provider ${stamp}`);
  const address = form.getByLabel('Base URL');
  if ((await address.inputValue()) === '') await address.fill('https://provider.example.test/v1');
  if (process.env.SHOTS) await operator.screenshot({ path: `${process.env.SHOTS}/add-provider.png` });
  await operator.getByTestId('add-provider-submit').click();
  await closed(operator);
  await operator.getByRole('row', { name: new RegExp(`Flow provider ${stamp}`) }).getByRole('link', { name: 'Manage' }).click();
  await operator.getByTestId('health-history').waitFor();
  await operator.getByTestId('unverified').first().waitFor();
  if (process.env.SHOTS) await operator.screenshot({ path: `${process.env.SHOTS}/provider-detail.png`, fullPage: true });
});
const emptied = await signIn('admin@empty.');
await step('request workspace deletion', emptied, async () => {
  await emptied.goto(`${BASE}/en/settings`);
  await emptied.getByTestId('request-deletion').click();
  const label = await dialog(emptied).locator('label').first().innerText();
  await dialog(emptied).locator('input').fill(/“(.+)”/.exec(label)![1]!);
  await emptied.getByTestId('request-deletion-submit').click();
  await closed(emptied);
  await emptied.getByTestId('withdraw-deletion').waitFor();
});
await step('operator deletes the workspace only after acknowledging credit', operator, async () => {
  let sent = 0;
  operator.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/delete')) sent++;
  });
  await operator.goto(`${BASE}/en/admin/customers`);
  await operator.getByRole('tab', { name: 'Deletion requests' }).click();
  await operator.getByTestId('delete-workspace').first().click();
  await operator.getByTestId('deletion-credit').waitFor();
  const label = await dialog(operator).locator('label').first().innerText();
  await dialog(operator).locator('input').first().fill(/“(.+)”/.exec(label)![1]!);
  await operator.getByTestId('delete-workspace-submit').click();
  await operator.waitForTimeout(1000);
  if (sent !== 0) problems.push('deletion was sent without acknowledging the credit');
  if (process.env.SHOTS) await operator.screenshot({ path: `${process.env.SHOTS}/delete-workspace.png` });
  // The credit changes while the dialog is open: the server refuses and the new amounts are shown.
  const other = await operator.context().newPage();
  watch(other, 'operator@ (second tab)');
  await other.goto(`${BASE}/en/admin/customers/ws_demo_empty`);
  await other.getByTestId('grant-credit').click();
  await dialog(other).locator('input[inputmode=decimal]').fill('2');
  await other.getByTestId('grant-credit-submit').click();
  await closed(other);
  await other.close();
  const before = await operator.getByTestId('deletion-credit').innerText();
  expected.add('409 POST /api/admin/workspaces/ID/delete');
  await dialog(operator).locator('input[type=checkbox]').check();
  await operator.getByTestId('delete-workspace-submit').click();
  await operator.getByText('The credit changed since it was shown').waitFor();
  await operator.waitForFunction(
    (text) => (document.querySelector('[data-testid=deletion-credit]') as HTMLElement | null)?.innerText !== text,
    before,
  );
  if (process.env.SHOTS) await operator.screenshot({ path: `${process.env.SHOTS}/delete-credit-changed.png` });
  if (await dialog(operator).locator('input[type=checkbox]').isChecked()) problems.push('new amounts stay acknowledged');
  await dialog(operator).locator('input[type=checkbox]').check();
  await operator.getByTestId('delete-workspace-submit').click();
  await closed(operator);
  await operator.goto(`${BASE}/en/admin/reports`);
  await operator.getByRole('tab', { name: 'Closed wallets' }).click();
  await operator.getByTestId('closed-wallets-table').waitFor();
});

await browser.close();
console.warn(`passed: ${passed.join(', ')}\n${problems.length ? problems.join('\n') : 'no problems found'}`);
