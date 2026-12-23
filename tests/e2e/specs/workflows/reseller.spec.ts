// Test K: a reseller transfers purchased credit to its customer.
import { expect, nano, test, USERS } from './support.ts';

interface Overview {
  customers: { name: string; available: string }[];
}

test('a reseller transfers credit to a customer', async ({ newSession, t }) => {
  const session = await newSession();
  await session.signIn(USERS.resellerAdmin, t);
  const { page } = session;
  const name = 'Demo - Reseller Customer';
  const balance = async () =>
    nano((await session.api<Overview>('/api/reseller/credit')).customers.find((c) => c.name === name)?.available ?? '');
  const before = await balance();

  await session.open('/reseller/credit');
  const row = session.entry(name);
  await row.getByRole('button', { name: t('reseller.transfer'), exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(t('reseller.amountUsd'), { exact: true }).fill('0.25');
  await dialog.getByRole('button', { name: t('reseller.transferConfirm'), exact: true }).click();
  await expect(dialog).toBeHidden();
  await session.settle();
  await session.shot('reseller-transfer');
  expect((await balance()) - before).toBe(250_000_000n);
});
