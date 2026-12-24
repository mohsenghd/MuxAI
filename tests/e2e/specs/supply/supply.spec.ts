// The operator's Supply section against the synthetic supplier (a local fixture, not a real
// supplier), in both languages at 1440 and 375 px. Owner: ATLAS.
import type { Page } from '@playwright/test';
import {
  apiUrl,
  call,
  chat,
  expect,
  findId,
  fromBase32,
  NAMES,
  operators,
  query,
  served,
  supplier,
  SUPPLY,
  test,
  totpCode,
  totpStep,
  USERS,
  type Translate,
} from './support.ts';

const ROUTES = [
  '',
  '/suppliers',
  '/subscriptions',
  '/pools',
  '/routing',
  '/usage',
  '/economics',
  '/renewals',
  '/incidents',
];

test('every Supply screen opens with data', async ({ newSession, t }) => {
  const operator = await newSession();
  await operator.signIn(USERS.operator, t);
  for (const route of ROUTES) {
    await operator.open(`/admin/supply${route}`);
    await expect(operator.page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(operator.page.getByText(t('common.loadFailed'))).toHaveCount(0);
    await operator.shot(`supply${route.replace('/', '-') || '-overview'}`);
  }
});

test('agreement lifecycle: a suspended agreement serves nothing', async ({
  newSession,
  t,
}, info) => {
  const operator = await newSession();
  const { page } = operator;
  await operator.signIn(USERS.operator, t);
  const name = `E2E supplier ${info.project.name} ${Date.now()}`;

  await operator.open('/admin/supply/suppliers');
  await page.getByTestId('supplier-create').click();
  await page.getByRole('dialog').getByLabel(t('supply.suppliers.name'), { exact: true }).fill(name);
  await page.getByTestId('supplier-create-submit').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const supplierId = await findId(page, 'suppliers', name);

  await operator.open(`/admin/supply/suppliers/${supplierId}`);
  await page.getByTestId('agreement-create').click();
  await page
    .getByRole('dialog')
    .getByLabel(t('supply.agreements.name'), { exact: true })
    .fill(`${name} agreement`);
  await page.getByTestId('agreement-create-submit').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const agreementId = await findId(page, 'agreements', `${name} agreement`);

  await operator.open(`/admin/supply/agreements/${agreementId}`);
  const status = (value: string) =>
    page.getByText(t(`supply.values.${value}`), { exact: true }).first();
  await expect(status('DRAFT')).toBeVisible();
  // Without a start date the server does not offer approval, and the screen says why.
  await page.getByTestId('agreement-edit').click();
  const form = page.getByRole('dialog');
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 16);
  await form.getByLabel(t('supply.agreements.validFrom'), { exact: true }).fill(yesterday);
  await page.getByTestId('agreement-edit-submit').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByTestId('agreement-submit').click();
  await page.getByTestId('agreement-submit-confirm').click();
  await expect(status('PENDING_VERIFICATION')).toBeVisible();
  await approve(operator.page, t);
  await expect(status('APPROVED')).toBeVisible();
  await suspend(operator.page, t, 'E2E lifecycle check');
  await expect(status('SUSPENDED')).toBeVisible();
  await operator.shot('supply-agreement-suspended');

  // The agreement that carries the demo capacity.
  const serving = await findId(page, 'agreements', NAMES.agreement);
  await served();
  try {
    await operator.open(`/admin/supply/agreements/${serving}`);
    await suspend(page, t, 'E2E: serving must stop');
    await expect(status('SUSPENDED')).toBeVisible();
    const refused = await chat();
    expect(refused.status, refused.text).toBeGreaterThanOrEqual(400);
    expect(refused.text).toContain('no_eligible_route');
    expect(refused.text).not.toContain('[DONE]');
    await approve(page, t);
    await expect(status('APPROVED')).toBeVisible();
  } finally {
    await restoreAgreement(page, serving);
  }
  await served();
});

async function approve(page: Page, t: Translate) {
  await page.getByTestId('agreement-approve').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(t('supply.agreements.documentRef'), { exact: true }).fill('E2E-DOCUMENT');
  await dialog
    .getByLabel(t('supply.agreements.attestation'), { exact: true })
    .fill('Browser test: covers only the local synthetic supplier fixture.');
  await page.getByTestId('agreement-approve-submit').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
}

async function suspend(page: Page, t: Translate, reason: string) {
  await page.getByTestId('agreement-suspend').click();
  await page
    .getByRole('dialog')
    .getByLabel(t('supply.agreements.reason'), { exact: true })
    .fill(reason);
  await page.getByTestId('agreement-suspend-submit').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
}

async function restoreAgreement(page: Page, id: string) {
  const { data } = await call<{ status: string; version: number }>(
    page,
    'GET',
    `${SUPPLY}/agreements/${id}`,
  );
  if (data.status === 'APPROVED') return;
  await call(page, 'POST', `${SUPPLY}/agreements/${id}/approve`, {
    version: data.version,
    documentRef: 'E2E-RESTORE',
    attestation: 'Browser test clean-up: the local synthetic supplier fixture only.',
  });
}

const dialogOf = (page: Page) => page.getByRole('dialog');
const closed = (page: Page) => expect(page.getByRole('dialog')).toHaveCount(0);

/** A supplier account of this test only, under the demo agreement; it never serves. */
async function newAccount(page: Page, name: string): Promise<string> {
  const source = await findId(page, 'accounts', NAMES.account, 'displayName');
  const { data } = await call<{ agreementId: string; providerId: string }>(
    page,
    'GET',
    `${SUPPLY}/accounts/${source}`,
  );
  const made = await call<{ id: string }>(page, 'POST', `${SUPPLY}/accounts`, {
    displayName: name,
    agreementId: data.agreementId,
    providerId: data.providerId,
    supplyType: 'SUBSCRIPTION_CAPACITY',
  });
  expect(made.status, made.text).toBeLessThan(300);
  return made.data.id;
}

const unique = (info: { project: { name: string } }, what: string) =>
  `E2E ${what} ${info.project.name} ${Date.now()}`;

test('subscriptions show the consumption of served requests', async ({ newSession, t }) => {
  const operator = await newSession();
  await operator.signIn(USERS.operator, t);
  const settled = async () =>
    Number(
      (
        await query<{ n: string }>(
          `SELECT count(*) AS n FROM supply_capacity_reservations WHERE state = 'SETTLED'`,
        )
      )[0]!.n,
    );
  const before = await settled();
  for (let i = 0; i < 4; i += 1) await served(`Consumption ${i}.`);
  await expect.poll(settled).toBeGreaterThanOrEqual(before + 4);

  await operator.open('/admin/supply/subscriptions');
  // The list is paged by name, and the other journeys of a run add accounts that sort before.
  await operator.page
    .getByRole('searchbox', { name: t('supply.accounts.search'), exact: true })
    .fill(NAMES.account);
  const row = operator.entry(NAMES.account).first();
  await expect(row.getByTestId('quota-bar').first()).toBeVisible();
  const ids = await query<{ id: string }>(
    `SELECT id FROM supply_accounts WHERE display_name LIKE 'Synthetic shared%'`,
  );
  let consumed = 0;
  for (const { id } of ids) {
    const quota = await call<{ windows: { unit: string; consumed: string }[] }>(
      operator.page,
      'GET',
      `${SUPPLY}/accounts/${id}/quota`,
    );
    for (const w of quota.data.windows) if (w.unit === 'REQUESTS') consumed += Number(w.consumed);
  }
  expect(consumed).toBeGreaterThanOrEqual(4);
  await operator.shot('supply-subscriptions');
});

test('a supplier credential is write-only', async ({ newSession, t }, info) => {
  const operator = await newSession();
  const { page } = operator;
  await operator.signIn(USERS.operator, t);
  const name = unique(info, 'credential');
  const accountId = await newAccount(page, name);
  const secret = `syn_e2e_${crypto.randomUUID().replaceAll('-', '')}`;
  const bodies: Promise<string>[] = [];
  page.on('response', (response) => bodies.push(response.text().catch(() => '')));

  await operator.open('/admin/supply/subscriptions');
  await operator.entry(name).first().getByTestId('account-open').click();
  await page.getByTestId('credential-form').click();
  const form = dialogOf(page).last();
  await form.getByLabel(t('supply.credential.apiKey'), { exact: true }).fill(secret);
  await page.getByTestId('credential-form-submit').click();
  await expect(page.getByTestId('credential-form-submit')).toHaveCount(0);
  await dialogOf(page)
    .getByRole('tab', { name: t('supply.drawer.connection'), exact: true })
    .click();
  await expect(dialogOf(page).getByText(`•••• ${secret.slice(-4)}`)).toBeVisible();
  expect(await page.content()).not.toContain(secret);
  // Opening the form again starts empty.
  await dialogOf(page)
    .getByRole('tab', { name: t('supply.drawer.overview'), exact: true })
    .click();
  await page.getByTestId('credential-form').click();
  await expect(
    dialogOf(page).last().getByLabel(t('supply.credential.apiKey'), { exact: true }),
  ).toHaveValue('');
  await page.keyboard.press('Escape');

  for (const url of [
    `${SUPPLY}/accounts`,
    `${SUPPLY}/accounts/${accountId}`,
    `${SUPPLY}/accounts/${accountId}/credential`,
    `${SUPPLY}/accounts/${accountId}/events`,
    `${SUPPLY}/accounts/export`,
  ]) {
    const answer = await call(page, 'GET', url);
    expect(answer.status, url).toBe(200);
    expect(answer.text, url).not.toContain(secret);
  }
  for (const body of await Promise.all(bodies)) expect(body).not.toContain(secret);
  const stored = await query<{ row: string }>(
    `SELECT row_to_json(c)::text AS row FROM supply_credentials c`,
  );
  for (const { row } of stored) expect(row).not.toContain(secret);
});

test('a CSV with a secret column is refused in the dry run', async ({ newSession, t }, info) => {
  const operator = await newSession();
  const { page } = operator;
  await operator.signIn(USERS.operator, t);
  const source = await findId(page, 'accounts', NAMES.account, 'displayName');
  const { data } = await call<{ agreementId: string; providerId: string }>(
    page,
    'GET',
    `${SUPPLY}/accounts/${source}`,
  );
  const reference = unique(info, 'csv').replaceAll(' ', '-');
  const row = [reference, reference, data.agreementId, data.providerId, 'SUBSCRIPTION_CAPACITY'];
  const head = [
    'supplierAccountReference',
    'displayName',
    'agreementId',
    'providerId',
    'supplyType',
  ];
  const csv = (columns: string[], values: string[]) =>
    Buffer.from(`${columns.join(',')}\n${values.join(',')}\n`);
  const count = async () =>
    (await query<{ n: string }>('SELECT count(*) AS n FROM supply_accounts'))[0]!.n;
  const before = await count();

  await operator.open('/admin/supply/subscriptions');
  await page.getByTestId('import-open').click();
  const dialog = dialogOf(page);
  await page.getByTestId('import-file').setInputFiles({
    name: 'secret.csv',
    mimeType: 'text/csv',
    buffer: csv([...head, 'apiKey'], [...row, 'syn_never_stored']),
  });
  operator.provoked.push(/400/);
  await dialog.getByRole('button', { name: t('supply.import.dryRun'), exact: true }).click();
  await expect(dialog.getByRole('alert')).toHaveText(
    t('supply.import.fileErrors.CSV_SECRET_COLUMN', { column: 'apiKey' }),
  );
  await expect(
    dialog.getByRole('button', { name: t('supply.import.import'), exact: true }),
  ).toBeDisabled();

  await page
    .getByTestId('import-file')
    .setInputFiles({ name: 'ok.csv', mimeType: 'text/csv', buffer: csv(head, row) });
  await dialog.getByRole('button', { name: t('supply.import.dryRun'), exact: true }).click();
  await expect(dialog.getByText(t('supply.import.dryRunResult'))).toBeVisible();
  await expect(dialog.getByTestId('row-results')).toBeVisible();
  expect(await count()).toBe(before);
  await operator.shot('supply-import-dry-run');
});

test('pool members and a routing policy from draft to active', async ({ newSession, t }, info) => {
  const operator = await newSession();
  const { page } = operator;
  await operator.signIn(USERS.operator, t);
  const name = unique(info, 'pool');

  await operator.open('/admin/supply/pools');
  await page.getByTestId('pool-create').click();
  await dialogOf(page).getByLabel(t('supply.pools.name'), { exact: true }).fill(name);
  await page.getByTestId('pool-create-submit').click();
  await closed(page);
  const poolId = await findId(page, 'pools', name);
  const accountId = await findId(page, 'accounts', NAMES.account, 'displayName');

  await operator.open(`/admin/supply/pools/${poolId}`);
  await page.getByTestId('member-add').click();
  await dialogOf(page)
    .getByLabel(t('supply.pools.account'), { exact: true })
    .selectOption(accountId);
  await page.getByTestId('member-add-submit').click();
  await closed(page);
  await expect(operator.entry(NAMES.account).first()).toBeVisible();
  await operator.shot('supply-pool');

  await operator.open('/admin/supply/routing');
  await page.getByLabel(t('supply.policies.pool'), { exact: true }).selectOption(poolId);
  await page.getByTestId('policy-create').click();
  await dialogOf(page)
    .getByLabel(t('supply.policies.strategy'), { exact: true })
    .selectOption('ROUND_ROBIN');
  await dialogOf(page).getByLabel(t('supply.policies.note'), { exact: true }).fill('E2E draft');
  await page.getByTestId('policy-create-submit').click();
  await closed(page);
  const version = operator.entry('E2E draft');
  await expect(version.getByText(t('supply.values.DRAFT'), { exact: true })).toBeVisible();

  await version.getByTestId('policy-preview').click();
  const preview = dialogOf(page);
  const workspaces = await query<{ id: string }>(
    `SELECT id FROM workspaces WHERE id LIKE 'ws_demo%' ORDER BY id`,
  );
  await preview
    .getByLabel(t('supply.simulator.workspace'), { exact: true })
    .selectOption(workspaces[0]!.id);
  await preview
    .getByLabel(t('supply.simulator.model'), { exact: true })
    .selectOption('synthetic-chat-small');
  await page.getByTestId('policy-preview-submit').click();
  await expect(preview.getByTestId('routing-plan').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await closed(page);

  await version.getByTestId('policy-activate').click();
  await page.getByTestId('policy-activate-confirm').click();
  await closed(page);
  await expect(version.getByText(t('supply.values.ACTIVE'), { exact: true })).toBeVisible();
  await operator.shot('supply-policy-active');

  const removed = await call(page, 'DELETE', `${SUPPLY}/pools/${poolId}/members/${accountId}`);
  expect(removed.status, removed.text).toBeLessThan(300);
});

test('the simulator names the reason and the clause, and reserves nothing', async ({
  newSession,
  t,
}) => {
  const operator = await newSession();
  const { page } = operator;
  await operator.signIn(USERS.operator, t);
  const reservations = async () =>
    (await query<{ n: string }>('SELECT count(*) AS n FROM supply_capacity_reservations'))[0]!.n;
  const model = { id: 'synthetic-chat-small' };
  const [workspace] = await query<{ id: string }>(
    `SELECT id FROM workspaces WHERE id LIKE 'ws_demo%' AND id <> 'ws_demo_reseller' ORDER BY id`,
  );
  const agreement = await findId(page, 'agreements', NAMES.agreement);
  const before = await reservations();

  const simulate = async () => {
    await operator.open('/admin/supply/routing');
    await page.getByRole('tab', { name: t('supply.policies.tabSimulator'), exact: true }).click();
    await page.getByLabel(t('supply.simulator.model'), { exact: true }).selectOption(model.id);
    await page
      .getByLabel(t('supply.simulator.workspace'), { exact: true })
      .selectOption(workspace!.id);
    await page.getByTestId('simulate').click();
    await expect(page.getByTestId('routing-plan')).toBeVisible();
  };
  await simulate();
  const plan = page.getByTestId('routing-plan');
  await expect(plan.getByText(t('supply.plan.routable'), { exact: true })).toBeVisible();
  // The dedicated account belongs to another workspace.
  await expect(plan).toContainText(
    new RegExp(
      `${t('supply.refusals.not_dedicated_to_workspace')}|${t('supply.refusals.pool_workspace')}`,
    ),
  );
  await operator.shot('supply-simulator');

  try {
    const stopped = await call(page, 'POST', `${SUPPLY}/agreements/${agreement}/suspend`, {
      reason: 'E2E simulator',
    });
    expect(stopped.status, stopped.text).toBeLessThan(300);
    await simulate();
    await expect(plan.getByText(t('supply.plan.notRoutable'), { exact: true })).toBeVisible();
    await expect(plan).toContainText(
      t('supply.refusals.withClause', {
        reason: t('supply.refusals.agreement_inactive'),
        clause: t('supply.clauses.status'),
      }),
    );
  } finally {
    await restoreAgreement(page, agreement);
  }
  expect(await reservations()).toBe(before);
});

test('an incident places a hold that only a confirmed lift removes', async ({ newSession, t }) => {
  const operator = await newSession();
  const { page } = operator;
  await operator.signIn(USERS.operator, t);
  const accountId = await findId(page, 'accounts', NAMES.account, 'displayName');
  const openHolds = () =>
    query<{ id: string }>(
      `SELECT id FROM supply_enforcement_holds WHERE lifted_at IS NULL AND scope_id = $1`,
      [accountId],
    );

  // An earlier run that stopped half way must not decide this one.
  await restoreAccount(page, accountId);
  try {
    await supplier().faults({ accountId: 'demo-shared-1', authFailure: true });
    await expect
      .poll(
        async () => {
          await chat('Provoke the failing account.');
          return (await openHolds()).length;
        },
        { timeout: 30_000, intervals: [500] },
      )
      .toBeGreaterThan(0);
    await supplier().faults({ accountId: 'demo-shared-1' });
    // The other accounts keep serving.
    await served();

    await operator.open('/admin/supply/incidents');
    const incident = operator.entry(t('supply.incidents.codes.authentication_failed')).first();
    await expect(incident).toBeVisible();
    await operator.shot('supply-incidents');
    await incident.getByTestId('incident-ack').click();
    await page.getByTestId('incident-ack-confirm').click();
    await closed(page);

    await operator
      .entry(NAMES.account)
      .filter({ has: page.getByTestId('hold-lift') })
      .first()
      .getByTestId('hold-lift')
      .click();
    const dialog = dialogOf(page);
    await dialog
      .getByLabel(t('supply.holds.reason'), { exact: true })
      .fill('E2E: the fixture fault was cleared');
    await page.getByTestId('hold-lift-submit').click();
    // Without the confirmation nothing is lifted.
    await expect(dialog).toBeVisible();
    expect((await openHolds()).length).toBeGreaterThan(0);
    await dialog.getByRole('checkbox').check();
    await page.getByTestId('hold-lift-submit').click();
    await closed(page);
    expect(await openHolds()).toHaveLength(0);

    await operator
      .entry(t('supply.incidents.codes.authentication_failed'))
      .first()
      .getByTestId('incident-resolve')
      .click();
    await dialogOf(page)
      .getByLabel(t('supply.incidents.resolution'), { exact: true })
      .fill('E2E: fault cleared');
    await page.getByTestId('incident-resolve-submit').click();
    await closed(page);
  } finally {
    await supplier().faults({ accountId: 'demo-shared-1' });
    await restoreAccount(page, accountId);
  }
});

/** Closes what an incident left behind and puts the account back into service. */
async function restoreAccount(page: Page, id: string) {
  const incidents = await query<{ id: string }>(
    `SELECT id FROM supply_incidents WHERE account_id = $1 AND status <> 'RESOLVED'`,
    [id],
  );
  for (const incident of incidents) {
    await call(page, 'POST', `${SUPPLY}/incidents/${incident.id}/resolve`, {
      resolution: 'E2E clean-up',
    });
  }
  const holds = await query<{ id: string }>(
    'SELECT id FROM supply_enforcement_holds WHERE lifted_at IS NULL AND scope_id = $1',
    [id],
  );
  for (const hold of holds) {
    await call(page, 'POST', `${SUPPLY}/holds/${hold.id}/lift`, {
      reason: 'E2E clean-up: fixture fault',
    });
  }
  const account = await call<{ state: string }>(page, 'GET', `${SUPPLY}/accounts/${id}`);
  if (account.data.state === 'ACTIVE') return;
  const verified = await call(page, 'POST', `${SUPPLY}/accounts/${id}/verify`);
  expect(verified.status, verified.text).toBeLessThan(300);
  const after = await call<{ state: string }>(page, 'GET', `${SUPPLY}/accounts/${id}`);
  if (after.data.state === 'ACTIVE') return;
  const moved = await call(page, 'POST', `${SUPPLY}/accounts/${id}/transition`, {
    to: 'ACTIVE',
    reason: 'E2E clean-up',
  });
  expect(moved.status, moved.text).toBeLessThan(300);
}

test('a term that ends soon is listed and its renewal recorded', async ({
  newSession,
  t,
}, info) => {
  const operator = await newSession();
  const { page } = operator;
  await operator.signIn(USERS.operator, t);
  const name = unique(info, 'renewal');
  const accountId = await newAccount(page, name);
  const day = 86_400_000;
  const term = await call(page, 'POST', `${SUPPLY}/accounts/${accountId}/terms`, {
    startsAt: new Date(Date.now() - 20 * day).toISOString(),
    endsAt: new Date(Date.now() + 10 * day).toISOString(),
    purchasedAt: new Date(Date.now() - 20 * day).toISOString(),
    currency: 'USD',
    price: '12',
  });
  expect(term.status, term.text).toBeLessThan(300);

  await operator.open('/admin/supply/renewals');
  const row = operator.entry(name).first();
  await expect(row).toBeVisible();
  await operator.shot('supply-renewals');
  await row.getByTestId('term-form').click();
  const dialog = dialogOf(page);
  const local = (at: number) => new Date(at).toISOString().slice(0, 16);
  await dialog
    .getByLabel(t('supply.terms.endsAt'), { exact: true })
    .fill(local(Date.now() + 375 * day));
  await dialog
    .getByLabel(t('supply.terms.purchasedAt'), { exact: true })
    .fill(local(Date.now() - day));
  await dialog.getByLabel(t('supply.terms.price'), { exact: true }).fill('12');
  await dialog.getByRole('checkbox').check();
  await page.getByTestId('term-form-submit').click();
  await closed(page);
  const terms = await query<{ sequence: number }>(
    'SELECT sequence FROM supply_terms WHERE account_id = $1 ORDER BY sequence',
    [accountId],
  );
  expect(terms.map((x) => x.sequence)).toEqual([1, 2]);
});

test('usage and economics mark where figures come from', async ({ newSession, t }) => {
  const operator = await newSession();
  const { page } = operator;
  await operator.signIn(USERS.operator, t);
  await served('Usage marks.');
  // A stream the supplier cuts has no usage report: what it consumed can only be estimated.
  await supplier().faults({ midStreamCut: { afterTokens: 3 }, times: 1 });
  await chat('A stream that is cut. [[usage]]');
  await supplier().faults({});
  const account = await findId(page, 'accounts', NAMES.account, 'displayName');
  const reported = await call(page, 'POST', `${SUPPLY}/accounts/${account}/refresh-quota`);
  expect(reported.status, reported.text).toBeLessThan(300);
  const mark = (source: string) =>
    page
      .getByTestId('source-mark')
      .filter({ hasText: t(`supply.values.${source}`), visible: true })
      .first();

  await operator.open('/admin/supply/usage');
  await expect(mark('MEASURED')).toBeVisible();
  await expect(mark('SUPPLIER_REPORTED')).toBeVisible();
  await expect(mark('ESTIMATED')).toBeVisible();
  await operator.shot('supply-usage');

  await operator.open('/admin/supply/economics');
  await expect(page.getByTestId('profit-basis').filter({ visible: true }).first()).toBeVisible();
  await expect(page.getByTestId('source-mark').filter({ visible: true }).first()).toBeVisible();
  // Forecasts and planning figures are set apart and labelled as estimates.
  await expect(page.getByTestId('estimate-box').filter({ visible: true }).first()).toContainText(
    '≈',
  );
  await operator.shot('supply-economics');
});

test('a pool draft can be previewed with the model choice the dialog starts with', async ({
  newSession,
  t,
}, info) => {
  const operator = await newSession();
  const { page } = operator;
  await operator.signIn(USERS.operator, t);
  const made = await call<{ id: string }>(page, 'POST', `${SUPPLY}/pools`, {
    name: unique(info, 'preview'),
  });
  expect(made.status, made.text).toBeLessThan(300);
  const draft = await call(page, 'POST', `${SUPPLY}/routing/policies`, {
    scope: 'POOL',
    scopeId: made.data.id,
    strategy: 'ROUND_ROBIN',
    note: 'E2E default',
  });
  expect(draft.status, draft.text).toBeLessThan(300);

  const dialog = dialogOf(page);
  const preview = async () => {
    await operator.open('/admin/supply/routing');
    await page.getByLabel(t('supply.policies.pool'), { exact: true }).selectOption(made.data.id);
    await operator.entry('E2E default').getByTestId('policy-preview').click();
    await dialog
      .getByLabel(t('supply.simulator.workspace'), { exact: true })
      .selectOption('ws_demo_funded');
    await page.getByTestId('policy-preview-submit').click();
  };
  // A pool without members serves no model: the server refuses and the dialog says why.
  operator.provoked.push(/409/);
  await preview();
  await expect(dialog.getByText(t('supply.reasons.POOL_SERVES_NO_MODEL'))).toBeVisible();
  await expect(dialog.getByTestId('routing-plan')).toHaveCount(0);

  const accountId = await findId(page, 'accounts', NAMES.account, 'displayName');
  const member = `${SUPPLY}/pools/${made.data.id}/members/${accountId}`;
  const added = await call(page, 'PUT', member, {});
  expect(added.status, added.text).toBeLessThan(300);
  try {
    await preview();
    await expect(dialog.getByTestId('routing-plan').first()).toBeVisible();
  } finally {
    await call(page, 'DELETE', member);
  }
});

test('a second factor is asked for again before an agreement is approved', async ({
  newSession,
  t,
}, info) => {
  const account = operators()[info.project.name]!;
  const operator = await newSession();
  const { page } = operator;
  const signIn = async (code?: string) => {
    await operator.open('/sign-in');
    await page.getByLabel(t('auth.email'), { exact: true }).fill(account.email);
    await page.getByLabel(t('auth.password'), { exact: true }).fill(account.password);
    await page.getByTestId('sign-in-submit').click();
    if (code) {
      await page.getByLabel(t('auth.code'), { exact: true }).fill(code);
      await page.getByTestId('sign-in-submit').click();
    }
    await page.waitForURL((url) => !url.pathname.endsWith('/sign-in'));
    await operator.settle();
  };
  await signIn();

  await operator.open('/settings');
  await page.getByTestId('second-factor-begin').click();
  await dialogOf(page)
    .getByLabel(t('settings.secondFactor.password'), { exact: true })
    .fill(account.password);
  await page.getByTestId('second-factor-begin-submit').click();
  const secret = (await page.getByTestId('totp-secret').innerText()).trim();
  await page.getByTestId('second-factor-confirm').click();
  await dialogOf(page)
    .last()
    .getByLabel(t('settings.secondFactor.code'), { exact: true })
    .fill(totpCode(fromBase32(secret), totpStep(new Date())));
  await page.getByTestId('second-factor-confirm-submit').click();
  const codes =
    (await page.getByTestId('recovery-codes').innerText()).match(
      /[A-Za-z0-9]{4,}(-[A-Za-z0-9]{4,})+/g,
    ) ?? [];
  expect(codes.length, 'recovery codes shown once').toBeGreaterThan(2);

  // The next sign-in needs a code.
  await page.context().clearCookies();
  operator.provoked.push(/401/);
  await signIn(codes[0]);

  // A waiting agreement, prepared by this operator.
  const name = unique(info, 'second factor');
  const supplierRow = await call<{ id: string }>(page, 'POST', `${SUPPLY}/suppliers`, {
    name,
    billingCurrency: 'USD',
  });
  const agreement = await call<{ id: string }>(page, 'POST', `${SUPPLY}/agreements`, {
    supplierId: supplierRow.data.id,
    name,
    validFrom: new Date(Date.now() - 86_400_000).toISOString(),
  });
  expect(agreement.status, agreement.text).toBeLessThan(300);
  await call(page, 'POST', `${SUPPLY}/agreements/${agreement.data.id}/submit`);

  // As after the 15 minutes a proof lasts (this run's own database).
  await query(
    `UPDATE sessions SET second_factor_at = now() - interval '20 minutes'
      WHERE user_id = (SELECT id FROM users WHERE email = $1)`,
    [account.email],
  );
  await operator.open(`/admin/supply/agreements/${agreement.data.id}`);
  operator.provoked.push(/403/);
  await page.getByTestId('agreement-approve').click();
  const dialog = dialogOf(page);
  await dialog.getByLabel(t('supply.agreements.documentRef'), { exact: true }).fill('E2E-DOCUMENT');
  await dialog
    .getByLabel(t('supply.agreements.attestation'), { exact: true })
    .fill('Browser test of the step-up.');
  await page.getByTestId('agreement-approve-submit').click();
  await expect(page.getByTestId('step-up-code')).toBeVisible();
  await operator.shot('supply-step-up', [page.getByTestId('totp-secret')]);
  const status = async () =>
    (
      await query<{ status: string }>('SELECT status FROM supplier_agreements WHERE id = $1', [
        agreement.data.id,
      ])
    )[0]!.status;
  expect(await status()).toBe('PENDING_VERIFICATION');
  await page.getByTestId('step-up-code').fill(codes[1]!);
  await page.getByTestId('step-up-submit').click();
  await expect.poll(status).toBe('APPROVED');
});

test('a customer sees no Supply section and no supply detail', async ({ newSession, t }, info) => {
  const operator = await newSession();
  await operator.signIn(USERS.operator, t);
  const ids = await query<{ id: string }>(
    `SELECT id FROM suppliers UNION ALL SELECT id FROM supplier_agreements UNION ALL SELECT id FROM supply_accounts
     UNION ALL SELECT id FROM supply_pools`,
  );
  const names = await query<{ name: string }>(
    `SELECT name FROM suppliers UNION SELECT name FROM supplier_agreements UNION SELECT name FROM supply_plans
     UNION SELECT name FROM supply_pools UNION SELECT name FROM supply_quota_groups
     UNION SELECT display_name FROM supply_accounts`,
  );
  const internal = [...ids.map((x) => x.id), ...names.map((x) => x.name)];
  const fields =
    /supplyAccount|supplierId|agreementId|poolId|capacityReservation|quotaGroup|syn_demo/;
  const clean = (text: string, where: string) => {
    for (const value of internal)
      expect(text.includes(value), `${where} shows ${value}`).toBe(false);
    expect(text, where).not.toMatch(fields);
  };

  const answer = await chat('Customer view.');
  expect(answer.status).toBe(200);
  clean(answer.text, '/v1 body');
  clean(answer.headers, '/v1 headers');

  for (const user of [USERS.fundedAdmin, USERS.fundedMember, USERS.resellerAdmin]) {
    const session = await newSession();
    const { page } = session;
    await session.signIn(user, t);
    session.provoked.push(/403|404/);
    for (const url of [
      ...[
        'suppliers',
        'agreements',
        'plans',
        'accounts',
        'accounts/export',
        'pools',
        'holds',
        'incidents',
      ],
      ...[
        'quota-groups',
        'quota-definitions',
        'routing/policies',
        'routing/decisions',
        'usage',
        'overview',
      ],
      ...[
        'cost-rates',
        'expenses',
        'renewals/upcoming',
        'capacity/reservations',
        'capacity/invariants',
      ],
    ]) {
      const refused = await page.request.get(`${apiUrl}${SUPPLY}/${url}`);
      expect([403, 404], `${user} GET ${url}`).toContain(refused.status());
      clean(await refused.text(), url);
    }
    const write = await call(page, 'POST', `${SUPPLY}/routing/simulate`, {
      modelId: 'synthetic-chat-small',
    });
    expect([403, 404], `${user} POST simulate`).toContain(write.status);

    for (const route of ROUTES) {
      await session.open(`/admin/supply${route}`);
      // The screen is refused as a whole: the operator-only notice and no data.
      await expect(page.getByText(t('common.operatorOnly'), { exact: true })).toBeVisible();
      await expect(page.getByTestId('supply-accounts')).toHaveCount(0);
      clean(await page.locator('body').innerText(), `${user} ${route}`);
    }
    await session.open('/overview');
    if (info.project.use.isMobile)
      await page.getByRole('button', { name: t('common.openMenu'), exact: true }).click();
    await expect(page.getByRole('navigation').first()).toBeVisible();
    await expect(page.locator('a[href*="/admin/supply"]')).toHaveCount(0);
  }

  const admin = await newSession();
  await admin.signIn(USERS.fundedAdmin, t);
  await admin.open('/usage');
  await expect(admin.page.getByRole('heading', { level: 1 })).toBeVisible();
  clean(await admin.page.locator('body').innerText(), 'usage page');
  for (const groupBy of ['day', 'model', 'api_key', 'member']) {
    const exported = await admin.page.request.get(
      `${apiUrl}/api/billing/reports/usage/export?groupBy=${groupBy}`,
    );
    expect(exported.status(), groupBy).toBe(200);
    clean(await exported.text(), `usage export by ${groupBy}`);
  }
  await admin.shot('customer-usage');
});
