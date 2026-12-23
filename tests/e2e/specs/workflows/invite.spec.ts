// Test K: invitation from People, accepted through the link in the demo mailbox.
import { randomBytes } from 'node:crypto';
import { apiUrl, expect, test, USERS } from './support.ts';

// The link is read from the development mailbox, which only exists for a stack without a mail service.
test.beforeAll(async ({ request }) => {
  const meta = (await (await request.get(`${apiUrl}/api/meta`)).json()) as { data: { mail?: string } };
  test.skip(meta.data.mail === 'smtp', 'MAIL_DRIVER=smtp: links are mailed, not listed. Run with MAIL_DRIVER=none.');
});

test('a member is invited and joins through the demo mailbox link', async ({ newSession, t, uiLocale }, testInfo) => {
  const admin = await newSession();
  await admin.signIn(USERS.fundedAdmin, t);
  const email = `e2e-${testInfo.project.name}-${Date.now()}@demo.muxai.test`;
  const { page } = admin;

  await admin.open('/people');
  await page.getByRole('button', { name: t('people.invite'), exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(t('people.email'), { exact: true }).fill(email);
  await dialog.getByRole('button', { name: t('people.createLink'), exact: true }).click();
  await expect(dialog.getByTestId('invite-link')).toBeVisible();
  await dialog.getByRole('button', { name: t('common.done'), exact: true }).click();
  await admin.settle();
  await admin.shot('invitation-pending');

  await admin.open('/dev-mailbox');
  const mail = admin.entry(email);
  await expect(mail).toBeVisible();
  const link = (await mail.getByText(/^https?:\/\//).textContent()) ?? '';
  // Every listed link carries a token, so all of them are masked in the image.
  await admin.shot('dev-mailbox', [page.getByText(/^https?:\/\//)]);
  const target = new URL(link);
  expect(target.hostname).toBe('localhost');

  const invitee = await newSession();
  await invitee.page.goto(`/${uiLocale}${target.pathname.replace(/^\/(fa|en)(?=\/)/, '')}${target.hash}`);
  await invitee.settle();
  await invitee.page.getByRole('button', { name: t('public.invite.createAccount'), exact: true }).click();
  const form = invitee.page.getByRole('dialog');
  await form.getByLabel(t('public.invite.name'), { exact: true }).fill('E2E Invitee');
  await form.getByLabel(t('public.invite.password'), { exact: true }).fill(randomBytes(18).toString('base64url'));
  await form.getByRole('button', { name: t('public.invite.accept'), exact: true }).click();
  await invitee.page.waitForURL(/\/overview$/);
  await invitee.settle();
  await invitee.shot('invitation-accepted');

  const members = await admin.api<{ email: string; role: string }[]>('/api/workspaces/current/members');
  expect(members.find((m) => m.email === email)?.role).toBe('MEMBER');
});
