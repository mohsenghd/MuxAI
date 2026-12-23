// Test K: an API key is created (secret shown once) and revoked.
import { expect, test, USERS } from './support.ts';

test('an API key is created and revoked', async ({ newSession, t }, testInfo) => {
  const session = await newSession();
  await session.signIn(USERS.fundedAdmin, t);
  const { page } = session;
  const name = `e2e ${testInfo.project.name} ${Date.now()}`;

  await session.open('/api-access');
  await page.getByRole('button', { name: t('api.newKey'), exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(t('api.name'), { exact: true }).fill(name);
  await dialog.getByRole('button', { name: t('api.create'), exact: true }).click();
  const stored = dialog.getByRole('button', { name: t('api.secretStored') });
  await expect(stored).toBeVisible();
  // No screenshot here: the secret is on screen.
  await stored.click();
  await expect(dialog).toBeHidden();

  const revoke = page.getByRole('button', { name: t('api.revokeNamed', { name }), exact: true });
  await expect(revoke).toBeVisible();
  await session.settle();
  await session.shot('api-key-created');
  await revoke.click();
  await page.getByRole('alertdialog').getByRole('button', { name: t('api.revokeConfirm'), exact: true }).click();
  await expect(page.getByRole('alertdialog')).toBeHidden();
  await expect(revoke).toBeHidden();
  await session.settle();
  await session.shot('api-key-revoked');

  const keys = await session.api<{ name: string; status: string }[]>('/api/workspaces/current/api-keys');
  expect(keys.find((k) => k.name === name)?.status).toBe('REVOKED');
});
