// Verification-only, against a production build and the REAL API: walks the screens that load
// scripts, styles, streams, media and uploads, in both themes, and fails on any CSP violation.
// Run: node test/real-api/csp.ts <credentials file> [screenshot dir]
import { mkdirSync, readFileSync } from 'node:fs';
import { chromium, type Page } from 'playwright-core';

const BASE = process.env.WEB ?? 'http://localhost:3100';
const users = (JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as { users: Record<string, { password: string }> }).users;
const OUT = process.argv[3];
if (OUT) mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ channel: process.env.CHANNEL ?? 'msedge', headless: true });
const problems: string[] = [];
const passed: string[] = [];

async function signIn(prefix: string, theme: 'light' | 'dark'): Promise<Page> {
  const email = Object.keys(users).find((e) => e.startsWith(prefix))!;
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addCookies([{ name: 'muxai_theme', value: theme, url: BASE }]);
  await context.exposeFunction('cspViolation', (text: string) => problems.push(`CSP ${prefix} ${theme}: ${text}`));
  await context.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      void (window as unknown as { cspViolation: (t: string) => void }).cspViolation(`${e.violatedDirective} ${e.blockedURI} on ${location.pathname}`);
    });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  page.on('console', (m) => {
    if (m.type() === 'error' && !m.text().includes('status of 401')) problems.push(`${prefix} ${theme} console: ${m.text().slice(0, 300)}`);
  });
  await visit(page, '/en/sign-in');
  await page.fill('#email', email);
  await page.fill('#password', users[email]!.password);
  await page.getByTestId('sign-in-submit').click();
  await page.waitForURL((url) => !url.pathname.endsWith('/sign-in'), { timeout: 60_000 });
  const applied = await page.evaluate(() => document.documentElement.className + ' ' + (document.documentElement.dataset.theme ?? ''));
  if (applied.includes('dark') !== (theme === 'dark')) problems.push(`theme ${theme} not applied: "${applied}"`);
  return page;
}

async function visit(page: Page, path: string) {
  await page.goto(`${BASE}${path}`);
  await page.waitForLoadState('networkidle');
}

async function step(name: string, run: () => Promise<void>) {
  try {
    await run();
    passed.push(name);
  } catch (error) {
    problems.push(`${name} FAILED: ${(error as Error).message.split('\n').slice(0, 4).join(' ')}`);
  }
}

/** A generated file has to load into its element, not only be listed. */
async function loaded(page: Page, selector: 'img' | 'audio' | 'video') {
  const element = page.locator(`[role=tabpanel][data-state=active] li ${selector}`).first();
  await element.waitFor({ timeout: 90_000 });
  await page.waitForFunction(
    (tag) => {
      const e = document.querySelector(`[role=tabpanel][data-state=active] li ${tag}`);
      return e instanceof HTMLImageElement ? e.complete && e.naturalWidth > 0 : (e as HTMLMediaElement).readyState > 0;
    },
    selector,
    { timeout: 30_000 },
  );
}

for (const theme of ['light', 'dark'] as const) {
  const member = await signIn('member@funded.', theme);
  const panel = member.locator('[role=tabpanel][data-state=active]');
  const tab = (name: string) => member.getByRole('tab', { name, exact: true }).click();

  await step(`${theme}: overview and billing`, async () => {
    await visit(member, '/en/overview');
    await visit(member, '/en/billing');
    await visit(member, '/fa/billing');
  });
  await step(`${theme}: chat streams an answer`, async () => {
    await visit(member, '/en/studio');
    await member.getByRole('textbox', { name: 'Write a message' }).fill('Say hello');
    await member.keyboard.press('Enter');
    await panel.getByText(/Output: \d+ tokens/).last().waitFor({ timeout: 60_000 });
  });
  await step(`${theme}: image is generated and shown`, async () => {
    await tab('Image');
    await panel.locator('#image-prompt').fill('A small teal square');
    await panel.getByRole('button', { name: 'Generate image' }).click();
    await loaded(member, 'img');
    if (OUT) await member.screenshot({ path: `${OUT}/csp-image-${theme}.png`, fullPage: true });
  });
  await step(`${theme}: speech is generated and playable`, async () => {
    await tab('Audio');
    await panel.locator('#speech-prompt').fill('Hello from the check');
    await panel.getByRole('button', { name: 'Generate speech' }).click();
    await loaded(member, 'audio');
  });
  await step(`${theme}: video is generated and shown`, async () => {
    await tab('Video');
    await panel.locator('#video-prompt').fill('A slow pan');
    await panel.getByRole('button', { name: 'Generate video' }).click();
    // The demo adapter may answer with a still or a clip; whichever element it is has to load.
    const media = panel.locator('li img, li video').first();
    await media.waitFor({ timeout: 90_000 });
    await loaded(member, (await media.evaluate((e) => e.tagName.toLowerCase())) as 'img' | 'video');
  });
  await step(`${theme}: knowledge upload is indexed`, async () => {
    await tab('Knowledge');
    await panel.locator('input[type=file]').setInputFiles({
      name: `csp-${theme}.txt`,
      mimeType: 'text/plain',
      buffer: Buffer.from(`Security header check, ${theme} theme.`),
    });
    await panel.getByText(`csp-${theme}.txt`).waitFor();
    await panel.getByText('Ready').first().waitFor({ timeout: 60_000 });
  });

  const admin = await signIn('admin@funded.', theme);
  await step(`${theme}: invoice print view`, async () => {
    await visit(admin, '/en/billing');
    await admin.getByRole('tab', { name: 'Payment requests' }).click();
    await admin.locator('a[href*="/billing/invoice/"]').first().click();
    await admin.waitForURL(/\/billing\/invoice\//);
    await admin.waitForLoadState('networkidle');
    await admin.emulateMedia({ media: 'print' });
    if (OUT) await admin.screenshot({ path: `${OUT}/csp-invoice-${theme}.png`, fullPage: true });
    await admin.emulateMedia({ media: 'screen' });
  });
  await step(`${theme}: plan cards list features, notifications open`, async () => {
    await visit(admin, '/en/billing');
    await admin.getByRole('tab', { name: /Subscriptions/ }).click();
    await admin.getByTestId('plan-features').first().waitFor();
    if (OUT) await admin.screenshot({ path: `${OUT}/csp-plans-${theme}.png`, fullPage: true });
    await visit(admin, '/fa/notifications');
  });
  const operator = await signIn('operator@', theme);
  await step(`${theme}: operator screens, plan form and provider dialog`, async () => {
    for (const path of ['admin', 'admin/reports', 'admin/providers', 'notifications']) await visit(operator, `/en/${path}`);
    if (!(await operator.getByTestId('notification-bell').count())) problems.push('operator has no notification bell');
    await visit(operator, '/en/admin/models');
    await operator.getByRole('tab', { name: /plans/i }).click();
    await operator.getByRole('button', { name: /^Edit/ }).first().click();
    const boxes = operator.getByRole('dialog').getByRole('group', { name: 'Included tools' }).getByRole('checkbox');
    if ((await boxes.count()) !== 5) problems.push(`plan form has ${await boxes.count()} tool checkboxes`);
    if (OUT) await operator.screenshot({ path: `${OUT}/csp-plan-form-${theme}.png` });
    await operator.getByRole('dialog').getByRole('button', { name: /save/i }).click();
    await operator.getByRole('dialog').waitFor({ state: 'detached' });
  });
  for (const context of browser.contexts()) await context.close();
}

await browser.close();
process.stdout.write(`passed (${passed.length}):\n  ${passed.join('\n  ')}` + "\n");
process.stdout.write(problems.length ? `problems (${problems.length}):\n  ${problems.join('\n  ')}` : 'no problems' + "\n");
process.exit(problems.length ? 1 : 0);
