// Test K: Studio chat as the seated member. The answer streams in, the seat allowance moves and
// the workspace wallet does not. Only an admin may read the wallet, so a second session reads it.
import { apiUrl, expect, nano, test, USERS } from './support.ts';

test('Studio chat is paid from the seat allowance', async ({ newSession, t }) => {
  const session = await newSession();
  await session.signIn(USERS.fundedMember, t);
  const { page } = session;
  const allowance = () => session.api<{ consumed: string; reserved: string }>('/api/subscriptions/allowance');
  expect((await page.request.get(`${apiUrl}/api/billing/wallet`)).status(), 'wallet as a member').toBe(403);
  const admin = await newSession();
  await admin.signIn(USERS.fundedAdmin, t);
  const wallet = () => admin.api<{ available: string; reserved: string }>('/api/billing/wallet');
  const [allowanceBefore, walletBefore] = [await allowance(), await wallet()];

  await session.open('/studio');
  await page.getByLabel(t('studio.composer'), { exact: true }).fill('Say hello in a few sentences. [[demo:tokens=300]]');
  await page.getByRole('button', { name: t('studio.send'), exact: true }).click();
  const answered = page.getByText(t('studio.usage.cost'), { exact: false });
  await expect(answered.first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(t('studio.demoAnswer')).first()).toBeVisible();
  await session.settle();
  await session.shot('studio-answer');

  const [allowanceAfter, walletAfter] = [await allowance(), await wallet()];
  expect(nano(allowanceAfter.consumed) > nano(allowanceBefore.consumed)).toBe(true);
  expect(allowanceAfter.reserved).toBe(allowanceBefore.reserved);
  expect(walletAfter).toMatchObject({ available: walletBefore.available, reserved: walletBefore.reserved });
});
