// Test K: top-up request -> bank reference -> operator approval -> credit visible to the customer.
import { randomInt } from 'node:crypto';
import { expect, nano, test, USERS } from './support.ts';

test('a top-up is requested, approved and credited', async ({ newSession, t }) => {
  const customer = await newSession();
  await customer.signIn(USERS.fundedAdmin, t);
  const before = await customer.api<{ available: string }>('/api/billing/wallet');
  const reference = `E2E${Date.now()}${randomInt(100, 999)}`;

  const { page } = customer;
  await customer.open('/billing');
  await page.getByRole('button', { name: t('billing.topUp.request'), exact: true }).click();
  const dialog = page.getByRole('dialog');
  // 300,000 TOMAN at the seeded rate is exactly 1 USD of credit.
  await dialog.getByLabel(t('billing.topUp.amount'), { exact: true }).fill('300000');
  await dialog.getByRole('button', { name: t('billing.topUp.createInvoice') }).click();
  await customer.settle();
  await customer.shot('top-up-created');
  await dialog.getByRole('link', { name: t('billing.topUp.openInvoice') }).click();
  await page.waitForURL(/\/billing\/invoice\//);
  await customer.settle();

  await page.getByRole('button', { name: t('billing.invoice.referenceTitle'), exact: true }).click();
  await page.getByRole('dialog').getByLabel(t('billing.invoice.bankReference'), { exact: true }).fill(reference);
  await page.getByRole('dialog').getByRole('button', { name: t('billing.invoice.submit'), exact: true }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  await customer.settle();
  await customer.shot('top-up-submitted-invoice');

  const operator = await newSession();
  await operator.signIn(USERS.operator, t);
  await operator.open('/admin/payments');
  const row = operator.entry(reference);
  await expect(row).toBeVisible();
  await operator.shot('payment-waiting-for-operator');
  await row.getByRole('button', { name: t('admin.payments.approve'), exact: true }).click();
  await operator.page
    .getByRole('alertdialog')
    .getByRole('button', { name: t('admin.payments.approveConfirm'), exact: true })
    .click();
  // While the dialog is open the table behind it is hidden from the accessibility tree.
  await expect(operator.page.getByRole('alertdialog')).toBeHidden();
  await expect(row).toBeHidden();
  await operator.settle();

  const after = await customer.api<{ available: string }>('/api/billing/wallet');
  expect(nano(after.available) - nano(before.available)).toBe(1_000_000_000n);
  await customer.open('/billing');
  await page.getByRole('tab', { name: t('billing.transactions.title') }).click();
  await expect(customer.entry(reference)).toBeVisible();
  await customer.settle();
  await customer.shot('balance-after-approval');
});
