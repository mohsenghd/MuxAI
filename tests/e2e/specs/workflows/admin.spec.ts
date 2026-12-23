// Test K: the operator screens open with data and without console errors.
import { expect, test, USERS } from './support.ts';

test('the operator screens open', async ({ newSession, t }) => {
  const operator = await newSession();
  await operator.signIn(USERS.operator, t);
  for (const route of ['payments', 'providers', 'models', 'health'] as const) {
    await operator.open(`/admin/${route}`);
    await expect(operator.page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(operator.page.getByText(t('common.loadFailed'))).toHaveCount(0);
    await operator.shot(`admin-${route}`);
  }
});
