// The Add Connection wizard and a connection's page, in both languages at 1440 and 375 px, against
// the contracted (prepaid bundle) mode of the SYNTHETIC supplier. No real seller, product or
// contract is behind anything here. Owner: ATLAS.
import { addConnection, approvedAgreement, fitsTheScreen, unique } from './connection-steps.ts';
import { call, expect, supplier, SUPPLY, test, USERS } from './support.ts';

test('interactive-only products cannot be chosen, and say why', async ({ newSession, t }) => {
  const operator = await newSession();
  const { page } = operator;
  await operator.signIn(USERS.operator, t);
  await operator.open('/admin/supply/connections/new');
  for (const id of ['zai-coding-plan', 'alibaba-token-plan', 'alibaba-coding-plan', 'kimi-code']) {
    const radio = page.locator(`input[name="profile"][value="${id}"]`);
    await expect(radio).toBeDisabled();
    await expect(page.locator(`#why-${id}`)).not.toBeEmpty();
  }
  await expect(page.getByTestId('connection-create')).toBeDisabled();
  await fitsTheScreen(page);
  await operator.shot('supply-connection-wizard');
});

test('a portal login is inventory only: pending technical access', async ({
  newSession,
  t,
}, info) => {
  const operator = await newSession();
  const { page } = operator;
  await operator.signIn(USERS.operator, t);
  const name = `E2E portal ${unique(info.project.name)}`;
  const agreementId = await approvedAgreement(page, `${name} agreement`);
  await operator.open('/admin/supply/connections/new');
  await addConnection(page, t, { agreementId, name, access: 'PORTAL_LOGIN_ONLY' });
  await operator.settle();
  await expect(page.getByTestId('pending-access')).toContainText(
    t('supply-connections.connection.pendingAccess'),
  );
  // No field takes a password or a key for such a connection.
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
  await expect(page.getByTestId('credential-form')).toHaveCount(0);
  await fitsTheScreen(page);
  await operator.shot('supply-connection-pending-access');
});

test('a bundle connection from the wizard to its policy review', async ({
  newSession,
  t,
}, info) => {
  const operator = await newSession();
  const { page } = operator;
  await operator.signIn(USERS.operator, t);
  const name = `E2E bundle ${unique(info.project.name)}`;
  // Without exclusive use on record, so that three gaps stand and each must show its remedy.
  const agreementId = await approvedAgreement(page, `${name} agreement`, false);

  await operator.open('/admin/supply/connections/new');
  const id = await addConnection(page, t, {
    agreementId,
    name,
    access: 'PROGRAMMATIC_CREDENTIAL',
  });
  await operator.settle();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(name);
  await expect(
    page.getByText(t('supply-connections.connection.off'), { exact: true }).first(),
  ).toBeVisible();
  // Nothing is mapped, so switching on is offered as refused.
  await expect(
    page.locator('[data-gated]').filter({ hasText: t('supply-connections.connection.switchOn') }),
  ).toBeVisible();

  // The wizard has no address field and the server takes none for the fixture: it uses its own
  // SYNTHETIC_SUPPLIER_URL, which is where the fixture of this run listens.
  const made = await call<{ address: string | null }>(page, 'GET', `${SUPPLY}/connections/${id}`);
  expect(made.data.address, made.text).toContain(new URL(process.env.E2E_SUPPLIER_URL!).origin);

  // Account and key. The key is the fixture's own, for a bundle of this test.
  const accountName = `Synthetic bundle account ${unique(info.project.name)}`;
  const [fixtureAccount] = await supplier().contracted.accounts({
    accounts: [
      {
        id: `e2e-${info.project.name}-${Date.now()}`,
        bundle: { unit: 'TOKENS_TOTAL', amount: 100_000 },
      },
    ],
  });
  const dialog = page.getByRole('dialog');
  await page.getByTestId('account-create').click();
  await dialog.getByLabel(t('supply.accounts.displayName'), { exact: true }).fill(accountName);
  await page.getByTestId('account-create-submit').click();
  await expect(dialog).toHaveCount(0);
  await fitsTheScreen(page);
  await page.getByTestId('credential-form').click();
  await dialog
    .getByLabel(t('supply.credential.apiKey'), { exact: true })
    .fill(fixtureAccount!.apiKey);
  await page.getByTestId('credential-form-submit').click();
  await expect(dialog).toHaveCount(0);
  // A stored key is never shown again.
  await expect(page.locator('body')).not.toContainText(fixtureAccount!.apiKey);

  const mapping = page.getByRole('button', { name: t('supply-connections.connection.addModel') });
  await mapping.click();
  const pick = (label: string) =>
    page
      .locator('label')
      .filter({ hasText: t(label) })
      .locator('select');
  await pick('supply-connections.connection.catalogueModel').selectOption('synthetic-chat-small');
  await pick('supply-connections.connection.sellerModel').selectOption('synthetic-bundle-chat');
  await page.getByLabel(t('supply-connections.connection.modelOn'), { exact: true }).check();
  await page.getByTestId('models-save').click();
  await expect(page.getByTestId('models-save')).toBeDisabled();

  await page.getByTestId('account-verify').click();
  await page.getByTestId('account-verify-confirm').click();
  await expect(page.getByTestId('check-status').first()).toContainText(
    t('supply-connections.check.VERIFIED'),
  );

  // The seller charges beyond this bundle and nothing has confirmed a stop: never called safe.
  const review = page.getByTestId('policy-review');
  await expect(review.getByTestId('bundle-only')).toHaveText(
    t('supply-connections.policy.bundleNotSafe'),
  );
  await expect(
    review.getByText(t('supply-connections.policy.bundleSafe'), { exact: true }),
  ).toHaveCount(0);
  // The fixture offers a stop setting that nobody confirmed, no quota bounds the bundle, and the
  // agreement does not record exclusive use. Each gap blocks and says what to do.
  const gap = (key: string) => t(`supply-connections.gap.${key}`);
  const gaps = review
    .getByRole('listitem')
    .filter({ hasText: t('supply-connections.policy.blocking') });
  await expect(gaps).toHaveCount(3);
  await expect(gaps.nth(0)).toContainText(gap('hardStopNotConfirmed'));
  for (const [index, key] of [
    [1, 'NO_BOUNDING_QUOTA'],
    [2, 'NOT_EXCLUSIVE_USE'],
  ] as const) {
    await expect(gaps.nth(index)).toContainText(gap(key));
    await expect(gaps.nth(index)).toContainText(gap(`${key}_fix`));
  }
  await fitsTheScreen(page);
  await operator.shot('supply-connection-bundle');

  // The account's own "Overage control" section, reached by the link beside the gaps. Where the
  // server has no such route yet it must say so; it is never an error page or an empty box.
  const link = review.getByRole('link', {
    name: t('supply-connections.policy.recordConfirmation'),
  });
  const accountId = new URL((await link.getAttribute('href'))!, page.url()).searchParams.get(
    'account',
  )!;
  const answer = await call(page, 'GET', `${SUPPLY}/accounts/${accountId}/overage`);
  expect([200, 404], answer.text).toContain(answer.status);
  info.annotations.push({ type: 'overage route', description: `HTTP ${answer.status}` });
  console.warn(`overage route: HTTP ${answer.status}`);
  await link.click();
  await page
    .getByRole('dialog')
    .getByRole('tab', { name: t('supply.drawer.service'), exact: true })
    .click();
  const overage = page.getByRole('region', {
    name: t('supply-connections.overage.title'),
    exact: true,
  });
  await expect(overage).toBeVisible();
  if (answer.status === 200) {
    await expect(overage.getByTestId('overage-gaps').getByRole('listitem')).toHaveCount(3);
  } else {
    await expect(overage).toContainText(t('common.notAvailableTitle'));
  }
  await overage.scrollIntoViewIfNeeded();
  await fitsTheScreen(page);
  await operator.shot('supply-connection-overage');

  await operator.open('/admin/supply/connections');
  await expect(operator.entry(name)).toBeVisible();
});
