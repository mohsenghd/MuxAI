// The steps of the Add Connection wizard that the connection specs share. Everything they create is
// synthetic. Owner: ATLAS.
import type { Page } from '@playwright/test';
import { call, expect, findId, SUPPLY, type Translate } from './support.ts';

const SUPPLIER_NAME = 'Synthetic Supplier (local demo fixture, not real)';
const PROFILE = 'synthetic-contracted-bundle';
export const unique = (project: string) => `${project} ${Date.now()}`;

/** An approved agreement of this test alone, through the operator's own API. */
export async function approvedAgreement(
  page: Page,
  name: string,
  exclusiveUse = true,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const supplierId = await findId(page, 'suppliers', SUPPLIER_NAME);
  const made = await call<{ id: string }>(page, 'POST', `${SUPPLY}/agreements`, {
    supplierId,
    name,
    validFrom: new Date(Date.now() - 86_400_000).toISOString(),
    validTo: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    apiDistributionAllowed: true,
    studioUseAllowed: true,
    capacitySharing: 'UNRESTRICTED',
    customerScope: 'ANY',
    exclusiveUse,
    ...extra,
  });
  expect(made.status, made.text).toBeLessThan(300);
  const url = `${SUPPLY}/agreements/${made.data.id}`;
  const submitted = await call(page, 'POST', `${url}/submit`);
  expect(submitted.status, submitted.text).toBeLessThan(300);
  const { data } = await call<{ version: number }>(page, 'GET', url);
  const approved = await call(page, 'POST', `${url}/approve`, {
    version: data.version,
    documentRef: 'E2E-SYNTHETIC',
    attestation: 'Browser test: covers only the local synthetic supplier fixture.',
  });
  expect(approved.status, approved.text).toBeLessThan(300);
  return made.data.id;
}

/** Nothing may be wider than the screen: a long name must wrap. */
export async function fitsTheScreen(page: Page) {
  const extra = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect.soft(extra, 'horizontal overflow in pixels').toBeLessThanOrEqual(0);
}

/** Steps 1 to 4 of the wizard. Returns the id of the connection that was made. */
export async function addConnection(
  page: Page,
  t: Translate,
  choice: { agreementId: string; name: string; access: string; mode?: string },
): Promise<string> {
  const wizard = page.getByTestId('connection-wizard');
  await wizard
    .getByRole('button', { name: t('supply-connections.family.other'), exact: true })
    .click();
  await wizard.locator(`input[name="profile"][value="${PROFILE}"]`).check();
  await wizard.locator('#cx-agreement').selectOption(choice.agreementId);
  await wizard.locator(`input[name="mode"][value="${choice.mode ?? 'BUNDLE'}"]`).check();
  await wizard.locator('#cx-access').selectOption(choice.access);
  await expect(page.getByTestId('connection-create')).toBeDisabled();
  await wizard.locator('#cx-name').fill(choice.name);
  await page.getByTestId('connection-create').click();
  await page.waitForURL(/\/admin\/supply\/connections\/(?!new)[^/]+$/);
  return page.url().split('/').at(-1)!;
}
