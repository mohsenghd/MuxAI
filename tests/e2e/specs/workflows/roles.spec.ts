// Test K: every demo role signs in through the real form and sees only its own navigation.
import { expect, test, USERS } from './support.ts';

const ROLES = [
  { name: 'operator', email: USERS.operator, landing: /\/admin\/payments$/, admin: true },
  { name: 'funded-admin', email: USERS.fundedAdmin, landing: /\/overview$/, admin: false },
  { name: 'funded-member', email: USERS.fundedMember, landing: /\/overview$/, admin: false },
  { name: 'reseller-admin', email: USERS.resellerAdmin, landing: /\/overview$/, admin: false },
] as const;

for (const role of ROLES) {
  test(`${role.name} signs in`, async ({ newSession, t, isMobile }) => {
    const session = await newSession();
    await session.signIn(role.email, t);
    const { page } = session;
    await expect(page).toHaveURL(role.landing);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByTestId('demo-badge')).toBeVisible();
    await session.shot(`signed-in-${role.name}`);

    if (isMobile) await page.getByRole('button', { name: t('common.openMenu') }).click();
    const nav = page.getByRole('navigation', { name: t('common.mainNavigation') });
    await expect(nav).toBeVisible();
    await expect(nav.getByRole('link', { name: t('common.nav.administration') })).toHaveCount(0);
    await expect(nav.locator('a[href*="/admin/"]').first())[role.admin ? 'toBeVisible' : 'toBeHidden']();
    const reseller = nav.locator('a[href*="/reseller"]');
    if (role.name === 'reseller-admin') await expect(reseller.first()).toBeVisible();
    else await expect(reseller).toHaveCount(0);
    if (isMobile) await session.shot(`menu-${role.name}`);
  });
}
