// Verification-only: the dialogs and delivery states of a server with MAIL_DRIVER=smtp. Starts a
// loopback mail sink (ORION's test sink) that the API's worker sends to; nothing leaves the
// machine. Needs the API and worker started with
//   MAIL_DRIVER=smtp SMTP_URL=smtp://127.0.0.1:3105 MAIL_FROM="MuxAI <no-reply@muxai.test>"
// Run: node --experimental-transform-types test/real-api/mail.ts <credentials file> [screenshot dir]
import { mkdirSync, readFileSync } from 'node:fs';
import { chromium, type Page } from 'playwright-core';
import { SmtpSink } from '../../../api/test/identity/smtp-sink.ts';

const BASE = process.env.WEB ?? 'http://localhost:3100';
const users = (JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as { users: Record<string, { password: string }> }).users;
const OUT = process.argv[3];
if (OUT) mkdirSync(OUT, { recursive: true });
const sink = new SmtpSink(Number(process.env.SINK_PORT ?? 3105));
await sink.start();
const browser = await chromium.launch({ channel: process.env.CHANNEL ?? 'msedge', headless: true });
const problems: string[] = [];
const passed: string[] = [];
const stamp = String(Date.now()).slice(-7);

async function signIn(prefix: string): Promise<Page> {
  const email = Object.keys(users).find((e) => e.startsWith(prefix))!;
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  page.on('console', (m) => {
    if (m.type() === 'error' && !/status of (401|429)/.test(m.text())) problems.push(`${prefix} console: ${m.text().slice(0, 300)}`);
  });
  await page.goto(`${BASE}/en/sign-in`);
  await page.waitForLoadState('networkidle');
  await page.fill('#email', email);
  await page.fill('#password', users[email]!.password);
  await page.getByTestId('sign-in-submit').click();
  await page.waitForURL((url) => !url.pathname.endsWith('/sign-in'), { timeout: 60_000 });
  return page;
}

async function step(name: string, run: () => Promise<void>) {
  try {
    await run();
    passed.push(name);
  } catch (error) {
    problems.push(`${name} FAILED: ${(error as Error).message.split('\n').slice(0, 4).join(' ')}`);
  }
}

async function visit(page: Page, path: string) {
  await page.goto(`${BASE}${path}`);
  await page.waitForLoadState('networkidle');
}
const shot = async (page: Page, name: string) => {
  if (OUT) await page.screenshot({ path: `${OUT}/mail-${name}.png`, fullPage: true });
};
const dialog = (page: Page) => page.getByRole('dialog');
const close = async (page: Page) => {
  await page.keyboard.press('Escape');
  await dialog(page).waitFor({ state: 'detached' });
};

/** The worker sends; reload until the list shows the state. */
async function state(page: Page, path: string, text: string, before?: () => Promise<void>) {
  for (let i = 0; i < 15; i++) {
    await visit(page, path);
    await before?.();
    const shown = page.getByTestId('mail-status').getByText(text).filter({ visible: true }).first();
    if (await shown.waitFor({ timeout: 2000 }).then(() => true, () => false)) return;
  }
  throw new Error(`no "${text}" on ${path}`);
}

async function invite(page: Page, email: string) {
  await visit(page, '/en/people');
  await page.getByTestId('invite-member').click();
  await dialog(page).getByLabel('Email').fill(email);
  await dialog(page).getByRole('button', { name: 'Send invitation' }).click();
}

const admin = await signIn('admin@funded.');
await step('an invitation is queued, then accepted by the mail server', async () => {
  await invite(admin, `accepted-${stamp}@example.test`);
  await admin.getByTestId('invite-link-mailed').waitFor();
  if (await admin.getByTestId('invite-link').count()) problems.push('a mailed link was shown');
  await shot(admin, 'invite-queued');
  await close(admin);
  await state(admin, '/en/people', 'Accepted by the mail server');
  await shot(admin, 'people-sent');
});
await step('a rejected address is reported with the reason and can be sent again', async () => {
  sink.mode = 'reject_recipient';
  await invite(admin, `rejected-${stamp}@example.test`);
  await admin.getByTestId('invite-link-mailed').waitFor();
  await close(admin);
  await state(admin, '/en/people', 'Mail not delivered');
  await admin.getByText('Check the address.').first().waitFor();
  await shot(admin, 'people-failed');
  await state(admin, '/fa/people', 'ایمیل تحویل نشد');
  await shot(admin, 'people-failed-fa');
});
await step('the invitation limit is shown as such', async () => {
  sink.mode = 'accept';
  await visit(admin, '/en/people');
  const row = () => admin.getByRole('row', { name: new RegExp(`rejected-${stamp}`) });
  for (let i = 0; i < 6; i++) {
    await row().getByRole('button', { name: 'Send invitation' }).click();
    await dialog(admin).getByRole('button', { name: 'Send invitation' }).click();
    const limited = dialog(admin).getByText('Too many attempts');
    await limited.or(admin.getByTestId('invite-link-mailed')).first().waitFor();
    const stop = await limited.isVisible();
    if (stop) await shot(admin, 'rate-limit');
    await close(admin);
    if (stop) return;
  }
  throw new Error('no 429 after six resends');
});

const operator = await signIn('operator@');
await step('operator reset e-mail and its state', async () => {
  await visit(operator, '/en/admin/customers');
  await operator.getByRole('tab', { name: 'Users' }).click();
  await operator.getByRole('row', { name: /member@funded/ }).getByRole('button', { name: 'Send reset e-mail' }).click();
  await dialog(operator).getByRole('button', { name: 'Send reset e-mail' }).click();
  await operator.getByTestId('reset-link-mailed').waitFor();
  await shot(operator, 'reset-queued');
  await close(operator);
  await state(operator, '/en/admin/customers', 'Accepted by the mail server', () =>
    operator.getByRole('tab', { name: 'Users' }).click(),
  );
  await shot(operator, 'users-sent');
});

const reseller = await signIn('admin@reseller.');
await step('reseller customer: the first admin invitation is mailed, failed and sent again', async () => {
  sink.mode = 'reject_recipient';
  await visit(reseller, '/en/reseller/customers');
  await reseller.getByTestId('add-customer').click();
  await dialog(reseller).getByLabel('Name', { exact: false }).first().fill(`Mail customer ${stamp}`);
  await dialog(reseller).getByLabel('Email').fill(`customer-${stamp}@example.test`);
  await dialog(reseller).getByRole('button', { name: 'Add customer' }).click();
  await reseller.getByTestId('invite-link-mailed').waitFor();
  await close(reseller);
  await state(reseller, '/en/reseller/customers', 'Mail not delivered');
  await reseller.getByRole('button', { name: 'Send invitation' }).first().waitFor();
  await shot(reseller, 'reseller-failed');
});
await step('operator sees the failed invitation of that customer and sends it again', async () => {
  await visit(operator, '/en/admin/customers');
  await operator.getByRole('row', { name: new RegExp(`Mail customer ${stamp}`) }).getByRole('link', { name: 'Manage' }).click();
  await operator.getByTestId('mail-status').getByText('Mail not delivered').filter({ visible: true }).first().waitFor();
  await shot(operator, 'admin-open-invitation-failed');
  sink.mode = 'accept';
  await operator.getByRole('button', { name: 'Send again' }).click();
  await dialog(operator).getByRole('button', { name: 'Send invitation' }).click();
  await operator.getByTestId('invite-link-mailed').waitFor();
  await close(operator);
});

await step('forgotten password does not say whether the account exists', async () => {
  const page = await (await browser.newContext()).newPage();
  await visit(page, '/en/forgot-password');
  await page.getByRole('button', { name: /reset/i }).click();
  await dialog(page).getByLabel('Email').fill(`nobody-${stamp}@example.test`);
  await dialog(page).getByRole('button', { name: /reset/i }).click();
  await page.getByText('If an account exists, a message was sent.').waitFor();
  await shot(page, 'forgot-password');
});

await browser.close();
await sink.stop();
console.warn(`passed: ${passed.join(', ')}\n${problems.length ? problems.join('\n') : 'no problems found'}\nmails received: ${sink.mails.length}`);
