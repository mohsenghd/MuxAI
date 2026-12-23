// The theme choice of the user menu applies at once and survives a reload.
import { expect, test, USERS } from './support.ts';

test('dark theme is applied and persists across a reload', async ({ newSession, t }) => {
  const session = await newSession();
  await session.signIn(USERS.fundedAdmin, t);
  const { page } = session;
  const html = page.locator('html');
  await expect(html).not.toHaveClass(/(^|\s)dark(\s|$)/);

  await page.getByRole('button', { name: t('common.userMenu'), exact: true }).click();
  await page.getByTestId('theme-dark').click();
  await expect(html).toHaveClass(/(^|\s)dark(\s|$)/);

  await page.reload();
  await session.settle();
  await expect(html).toHaveClass(/(^|\s)dark(\s|$)/);
  await page.getByRole('button', { name: t('common.userMenu'), exact: true }).click();
  await expect(page.getByTestId('theme-dark')).toHaveAttribute('aria-checked', 'true');
});
