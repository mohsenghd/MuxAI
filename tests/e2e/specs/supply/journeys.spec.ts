// A contracted connection from the wizard to a served request, against the contracted mode of the
// SYNTHETIC supplier: bundle only, hybrid with an overflow cap, and the missing account reference.
// Each project takes its own customer workspace and operator, and the two serving journeys enrol or
// create things that stay: one run per stack. Nothing here is a real seller. Owner: ATLAS.
import type { Page, TestInfo } from '@playwright/test';
import { addConnection, approvedAgreement, fitsTheScreen, unique } from './connection-steps.ts';
import {
  apiUrl,
  call,
  expect,
  fromBase32,
  operators,
  query,
  Session,
  supplier,
  SUPPLY,
  test,
  totpCode,
  totpStep,
  USERS,
  type Translate,
} from './support.ts';
import { readFileSync } from 'node:fs';

const MODEL = 'synthetic-chat-small';
const SELLER_MODEL = 'synthetic-bundle-chat';
const PROJECTS = ['desktop-fa', 'desktop-en', 'mobile-fa', 'mobile-en'];
const DAY = 86_400_000;

interface Workspace {
  id: string;
  apiKey: { secret: string };
}

/** The bundle journey takes workspaces 2 to 5, both hybrid ones 6 to 9; 0 is the other specs'. */
function workspaceOf(info: TestInfo, first: 2 | 6): Workspace {
  const file = process.env.E2E_DATASET_FILE!;
  const { workspaces } = JSON.parse(readFileSync(file, 'utf8')) as { workspaces: Workspace[] };
  return workspaces[first + PROJECTS.indexOf(info.project.name)]!;
}

/** `YYYY-MM-DDTHH:mm` of this machine, as a datetime-local field takes it. */
const localMinute = (at: Date) =>
  new Date(at.getTime() - at.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

async function made<T = { id: string }>(
  page: Page,
  method: 'POST' | 'PUT',
  url: string,
  data?: unknown,
): Promise<T> {
  const response = await call<T>(page, method, `${SUPPLY}${url}`, data);
  expect(response.status, `${method} ${url}: ${response.text}`).toBeLessThan(300);
  return response.data;
}

/** A sign-in that enrols the second factor. Returns recovery codes that are still unused. */
async function enrolledOperator(
  operator: Session,
  t: Translate,
  info: TestInfo,
): Promise<{ email: string; codes: string[] }> {
  const { page } = operator;
  const account = operators()[`connections-${info.project.name}`]!;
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
  const dialog = page.getByRole('dialog');
  await dialog
    .getByLabel(t('settings.secondFactor.password'), { exact: true })
    .fill(account.password);
  await page.getByTestId('second-factor-begin-submit').click();
  const secret = (await page.getByTestId('totp-secret').innerText()).trim();
  await page.getByTestId('second-factor-confirm').click();
  await dialog
    .last()
    .getByLabel(t('settings.secondFactor.code'), { exact: true })
    .fill(totpCode(fromBase32(secret), totpStep(new Date())));
  await page.getByTestId('second-factor-confirm-submit').click();
  const codes =
    (await page.getByTestId('recovery-codes').innerText()).match(
      /[A-Za-z0-9]{4,}(-[A-Za-z0-9]{4,})+/g,
    ) ?? [];
  expect(codes.length, 'recovery codes shown once').toBeGreaterThan(2);
  await page.context().clearCookies();
  operator.provoked.push(/401/);
  await signIn(codes[0]);
  return { email: account.email, codes: codes.slice(1) };
}

interface Built {
  connectionId: string;
  accountId: string;
  accountName: string;
  fixtureId: string;
  apiKey: string;
}

/** Wizard, account (with its reference unless told otherwise), credential: all in the browser. */
async function connectionWithAccount(
  operator: Session,
  t: Translate,
  info: TestInfo,
  choice: {
    kind: string;
    mode: 'BUNDLE' | 'HYBRID';
    reference: boolean;
    fixture: Record<string, unknown>;
    agreement?: Record<string, unknown>;
  },
): Promise<Built> {
  const { page } = operator;
  const name = `E2E ${choice.kind} ${unique(info.project.name)}`;
  const agreementId = await approvedAgreement(
    page,
    `${name} agreement`,
    true,
    choice.agreement ?? {},
  );
  await operator.open('/admin/supply/connections/new');
  // The page's first read of its accounts must be over before one is added: a save made while that
  // read is still on its way is not read again, and the list stays empty until a reload (reported as
  // a product finding).
  const accountsRead = page.waitForResponse((response) =>
    response.url().endsWith('/admin/supply/accounts?limit=100'),
  );
  const connectionId = await addConnection(page, t, {
    agreementId,
    name,
    access: 'PROGRAMMATIC_CREDENTIAL',
    mode: choice.mode,
  });
  await operator.settle();
  await accountsRead;

  const fixtureId = `e2e-${choice.kind}-${info.project.name}-${Date.now()}`;
  const [fixture] = await supplier().contracted.accounts({
    accounts: [{ id: fixtureId, ...(choice.fixture as { bundle: never }) }],
  });
  const accountName = `Synthetic ${choice.kind} account ${unique(info.project.name)}`;
  const dialog = page.getByRole('dialog');
  await page.getByTestId('account-create').click();
  await dialog.getByLabel(t('supply.accounts.displayName'), { exact: true }).fill(accountName);
  if (choice.reference) {
    await dialog
      .getByLabel(t('supply.accounts.supplierReference'), { exact: true })
      .fill(fixtureId);
  }
  await page.getByTestId('account-create-submit').click();
  await expect(dialog).toHaveCount(0);
  await page.getByTestId('credential-form').click();
  await dialog.getByLabel(t('supply.credential.apiKey'), { exact: true }).fill(fixture!.apiKey);
  await page.getByTestId('credential-form-submit').click();
  await expect(dialog).toHaveCount(0);

  const listed = await call<{ id: string; providerId: string }[]>(
    page,
    'GET',
    `${SUPPLY}/accounts?limit=100`,
  );
  const accountId = listed.data.find((a) => a.providerId === connectionId)!.id;
  return { connectionId, accountId, accountName, fixtureId, apiKey: fixture!.apiKey };
}

/** Model mapping and the free check, in the browser. */
async function mapAndVerify(page: Page, t: Translate): Promise<void> {
  await page.getByRole('button', { name: t('supply-connections.connection.addModel') }).click();
  const pick = (label: string) =>
    page
      .locator('label')
      .filter({ hasText: t(label) })
      .locator('select');
  await pick('supply-connections.connection.catalogueModel').selectOption(MODEL);
  await pick('supply-connections.connection.sellerModel').selectOption(SELLER_MODEL);
  await page.getByLabel(t('supply-connections.connection.modelOn'), { exact: true }).check();
  await page.getByTestId('models-save').click();
  await expect(page.getByTestId('models-save')).toBeDisabled();
  await page.getByTestId('account-verify').click();
  await page.getByTestId('account-verify-confirm').click();
  await expect(page.getByTestId('check-status').first()).toContainText(
    t('supply-connections.check.VERIFIED'),
  );
}

/** The bundle as the quota-definition form takes it. */
async function bundleQuota(
  page: Page,
  t: Translate,
  accountName: string,
  allowance: number,
  overflowMetered: boolean,
): Promise<void> {
  await page
    .getByRole('button', {
      name: t('supply-connections.connection.quotasOf', { name: accountName }),
    })
    .click();
  await page.getByTestId('quota-create').click();
  const dialog = page.getByRole('dialog');
  const field = (key: string) => dialog.getByLabel(t(`supply.quotaAdmin.${key}`), { exact: true });
  await field('unit').selectOption('TOKENS_TOTAL');
  await field('allowance').fill(String(allowance));
  await field('kind').selectOption('BUNDLE');
  await field('seconds').fill(String(30 * 86_400));
  await field('anchorAt').fill(localMinute(new Date(Date.now() - 120_000)));
  if (overflowMetered) await field('overflowMetered').check();
  await page.getByTestId('quota-create-submit').click();
  await expect(dialog).toHaveCount(0);
}

/**
 * What the named steps do not include, through the operator's API: the recorded purchase, the
 * planning rate and a pool dedicated to this journey's customer, so that only this account can serve
 * that customer's request.
 */
async function termRateAndPool(
  page: Page,
  built: Built,
  workspace: Workspace,
  overflow: boolean,
): Promise<void> {
  const startsAt = new Date(Date.now() - 180_000);
  await made(page, 'POST', `/accounts/${built.accountId}/terms`, {
    startsAt: startsAt.toISOString(),
    endsAt: new Date(startsAt.getTime() + 30 * DAY).toISOString(),
    purchasedAt: startsAt.toISOString(),
    currency: 'USD',
    price: '1',
    // Short and wordy: the operator-text guard refuses anything that looks like a key.
    reference: 'SYNTHETIC-PURCHASE',
    note: 'Synthetic purchase of the browser test. No money was paid.',
  });
  const terms = await call<{ id: string }[]>(
    page,
    'GET',
    `${SUPPLY}/accounts/${built.accountId}/terms`,
  );
  const rate = { input: '0.01', cachedInput: '0.01', cacheWrite: '0.01', output: '0.01' };
  await made(page, 'POST', '/cost-rates', {
    accountId: built.accountId,
    termId: terms.data[0]!.id,
    allowance: '100000',
    allowanceUnit: 'TOKENS_TOTAL',
    targetUtilizationBps: 8_000,
    allModels: false,
    models: [{ modelId: MODEL, unitCosts: rate, ...(overflow ? { overflowUnitCosts: rate } : {}) }],
    note: 'Synthetic planning rate of the browser test.',
  });
  const pool = await made(page, 'POST', '/pools', {
    name: `E2E pool ${built.fixtureId}`,
    description: 'Synthetic capacity of a browser test.',
    dedicatedWorkspaceId: workspace.id,
    sharedOverflowAllowed: false,
  });
  await made(page, 'PUT', `/pools/${pool.id}/members/${built.accountId}`, {
    weight: 1,
    priority: 100,
    enabled: true,
  });
  // A workspace on the shared-only profile never uses a dedicated pool.
  await made(page, 'PUT', `/workspace-profiles/${workspace.id}`, {
    segment: null,
    dataTags: [],
    dedicatedMode: 'DEDICATED_ONLY',
  });
}

/** Activation and routing in the browser, then the lifecycle step through the API. */
async function putInService(operator: Session, built: Built): Promise<void> {
  const { page } = operator;
  await operator.open(`/admin/supply/connections/${built.connectionId}`);
  await page.getByTestId('connection-enabled').click();
  await page.getByTestId('connection-enabled-confirm').click();
  await expect(page.getByTestId('connection-enabled-confirm')).toHaveCount(0);
  await page.getByTestId('account-enable_routing').click();
  await page.getByTestId('account-enable_routing-confirm').click();
  await expect(page.getByTestId('account-enable_routing-confirm')).toHaveCount(0);
  await made(page, 'POST', `/accounts/${built.accountId}/transition`, {
    to: 'ACTIVE',
    reason: 'Browser test set up',
  });
}

/** Stop only: a later run on the same stack must not be served by this account. */
const stopRouting = (page: Page, accountId: string) =>
  made(page, 'POST', `/accounts/${accountId}/routing`, { enabled: false });

/** One request of the customer with a MuxAI key. Neither the seller nor its key may show in it. */
async function customerRequest(workspace: Workspace, built: Built): Promise<void> {
  const response = await fetch(`${apiUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${workspace.apiKey.secret}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: 'user', content: 'Connection journey request.' }],
      max_tokens: 40,
      stream: true,
    }),
  });
  const headers = [...response.headers].map(([k, v]) => `${k}: ${v}`).join('\n');
  const text = await response.text();
  expect(response.status, text).toBe(200);
  expect(text).toContain('[DONE]');
  const answer = `${headers}\n${text}`;
  for (const hidden of sellerDetails(built)) expect(answer).not.toContain(hidden);
  // The witness of the fixture: this account served it, once.
  const state = await supplier().contracted.state();
  expect(state.accounts.find((a) => a.id === built.fixtureId)!.accepted).toBe(1);
}

const sellerDetails = (built: Built) => [
  built.apiKey,
  new URL(process.env.E2E_SUPPLIER_URL!).host,
  SELLER_MODEL,
  built.accountName,
];

/** The account's Service tab. */
async function openServiceTab(operator: Session, t: Translate, accountId: string) {
  await operator.open(`/admin/supply/subscriptions?account=${accountId}`);
  const dialog = operator.page.getByRole('dialog');
  await dialog.getByRole('tab', { name: t('supply.drawer.service'), exact: true }).click();
  await operator.settle();
  return dialog;
}

test('a bundle-only connection from the wizard to a served request', async ({
  newSession,
  t,
}, info) => {
  const operator = await newSession();
  const { page } = operator;
  const { email, codes } = await enrolledOperator(operator, t, info);
  const workspace = workspaceOf(info, 2);
  const zero = { currency: 'USD', total: '0.00', granted: '0.00', toppedUp: '0.00' };
  const built = await connectionWithAccount(operator, t, info, {
    kind: 'bundle',
    mode: 'BUNDLE',
    reference: true,
    fixture: { bundle: { unit: 'TOKENS_TOTAL', amount: 100_000 }, balance: [zero] },
  });
  await mapAndVerify(page, t);
  await bundleQuota(page, t, built.accountName, 100_000, false);
  await termRateAndPool(page, built, workspace, false);

  // Nothing confirms a stop yet. The confirmation asks for the second factor again.
  const service = await openServiceTab(operator, t, built.accountId);
  await expect(service.getByTestId('overage-gaps')).toBeVisible();
  await query(
    `UPDATE sessions SET second_factor_at = now() - interval '20 minutes'
      WHERE user_id = (SELECT id FROM users WHERE email = $1)`,
    [email],
  );
  operator.provoked.push(/403/);
  await page.getByTestId('confirm-balance').click();
  const form = page.getByRole('dialog').last();
  // The field labels carry the line number as a Latin digit in both languages.
  const one = '1';
  const field = (key: string, values?: Record<string, string>) =>
    form.getByLabel(t(`supply-connections.overage.${key}`, values), { exact: true });
  await field('asOf').fill(localMinute(new Date()));
  await field('currency', { n: one }).fill('USD');
  await field('total', { n: one }).fill('0');
  await field('exposure').fill('0');
  await field('noAutoRecharge').check();
  await field('noCreditLine').check();
  await field('noOtherUse').check();
  await field('reason').fill('Browser test: the fixture balance is zero.');
  await page.getByTestId('confirm-balance-submit').click();
  await expect(page.getByTestId('step-up-code')).toBeVisible();
  await page.getByTestId('step-up-code').fill(codes[0]!);
  await page.getByTestId('step-up-submit').click();
  await expect(
    service.getByText(t('supply-connections.overage.assured'), { exact: true }),
  ).toBeVisible();

  await putInService(operator, built);
  try {
    await customerRequest(workspace, built);
    // The use is on the account, and the tab names neither the key nor the seller's address.
    await expect
      .poll(async () => {
        const quota = await call<{ windows: { consumed: string }[] }>(
          page,
          'GET',
          `${SUPPLY}/accounts/${built.accountId}/quota`,
        );
        return Number(quota.data.windows[0]?.consumed ?? '0');
      })
      .toBeGreaterThan(0);
    const after = await openServiceTab(operator, t, built.accountId);
    await expect(after.getByText(t('supply-connections.service.usage'))).toBeVisible();
    await expect(after.getByText(t('supply-connections.service.noQuota'))).toHaveCount(0);
    const shown = await page.content();
    expect(shown).not.toContain(built.apiKey);
    expect(shown).not.toContain(new URL(process.env.E2E_SUPPLIER_URL!).host);
    await fitsTheScreen(page);
    await operator.shot('supply-journey-bundle-service');
  } finally {
    await stopRouting(page, built.accountId);
  }
});

test('a hybrid connection holds the request that crosses its bundle against the cap', async ({
  newSession,
  t,
}, info) => {
  const operator = await newSession();
  const { page } = operator;
  await operator.signIn(USERS.operator, t);
  const workspace = workspaceOf(info, 6);
  const built = await connectionWithAccount(operator, t, info, {
    kind: 'hybrid',
    mode: 'HYBRID',
    reference: true,
    agreement: { overflowCap: '1' },
    fixture: {
      bundle: { unit: 'TOKENS_TOTAL', amount: 20 },
      overflow: { enabled: true, pricePerUnitNanoUsd: '1000' },
    },
  });
  await mapAndVerify(page, t);
  await bundleQuota(page, t, built.accountName, 20, true);
  await termRateAndPool(page, built, workspace, true);

  const service = await openServiceTab(operator, t, built.accountId);
  await page.getByTestId('cap-create').click();
  const form = page.getByRole('dialog').last();
  const field = (key: string) =>
    form.getByLabel(t(`supply-connections.overage.${key}`), { exact: true });
  await field('cap').fill('0.5');
  await field('validTo').fill(localMinute(new Date(Date.now() + DAY)));
  await field('reason').fill('Browser test of the overflow cap.');
  await page.getByTestId('cap-create-submit').click();
  await expect(page.getByTestId('cap-create-submit')).toHaveCount(0);
  await expect(service).toBeVisible();

  await putInService(operator, built);
  try {
    await customerRequest(workspace, built);
    interface Overflow {
      held: string | null;
      booked: string;
      openRequests: number;
    }
    const overflow = async () =>
      (
        await call<{ overflow: Overflow }>(
          page,
          'GET',
          `${SUPPLY}/accounts/${built.accountId}/exposure`,
        )
      ).data.overflow;
    const nothing = (amount: string | null) => amount !== null && /^0(\.0+)?$/.test(amount);
    await expect.poll(async () => nothing((await overflow()).held)).toBe(true);
    const first = await overflow();
    // Exactly one of the two: metered on the request, or waiting for its cost.
    const metered = !nothing(first.booked);
    const waiting = first.openRequests === 1;
    expect([metered, waiting].filter(Boolean), JSON.stringify(first)).toHaveLength(1);
    expect(first.openRequests).toBeLessThanOrEqual(1);

    const after = await openServiceTab(operator, t, built.accountId);
    await expect(
      after.getByText(t('supply-connections.exposure.booked'), { exact: true }),
    ).toBeVisible();
    await expect(
      after.getByText(t('supply-connections.exposure.openRequests'), { exact: true }),
    ).toBeVisible();
    // Once: reading again, later, finds the same figures.
    expect(await overflow()).toEqual(first);
    await fitsTheScreen(page);
    await operator.shot('supply-journey-hybrid-service');
  } finally {
    await stopRouting(page, built.accountId);
  }
});

test('a hybrid connection priced in the console: the unknown split is stated by the operator', async ({
  newSession,
  t,
}, info) => {
  const operator = await newSession();
  const { page } = operator;
  await operator.signIn(USERS.operator, t);
  const workspace = workspaceOf(info, 6);
  const built = await connectionWithAccount(operator, t, info, {
    kind: 'console-hybrid',
    mode: 'HYBRID',
    reference: true,
    agreement: { overflowCap: '1' },
    fixture: {
      bundle: { unit: 'TOKENS_TOTAL', amount: 20 },
      overflow: { enabled: true, pricePerUnitNanoUsd: '1000' },
    },
  });
  await mapAndVerify(page, t);
  await bundleQuota(page, t, built.accountName, 20, true);
  // The planning rate without an overflow rate: the account may serve nothing yet.
  await termRateAndPool(page, built, workspace, false);
  const missing = t('supply-connections.gap.NO_OVERFLOW_RATE');
  const before = await openServiceTab(operator, t, built.accountId);
  await expect(before.getByTestId('overage-gaps')).toContainText(missing);

  await operator.open(`/admin/supply/economics?account=${built.accountId}`);
  await page.getByTestId('set-rate').click();
  const rate = page.getByTestId('rate-form');
  // The form computes the planning rate as cost / (allowance x target): 1 USD over a billion
  // tokens keeps it under the customer price, so the margin guard lets the route serve.
  await rate.locator('#rate-allowance').fill('1000000000');
  await rate.locator('#rate-target').fill('80');
  await rate.getByLabel(t('supply-analytics.rate.hasOverflow'), { exact: true }).check();
  // Under the customer price of the model, or the margin guard rightly refuses the route.
  for (const key of ['input', 'cachedInput', 'cacheWrite', 'output']) {
    await rate.locator(`#overflowUnitCosts-${key}`).fill('0.01');
  }
  await page.getByTestId('rate-submit').click();
  await expect(rate).toHaveCount(0);

  const service = await openServiceTab(operator, t, built.accountId);
  await expect(service.getByText(missing)).toHaveCount(0);
  await page.getByTestId('cap-create').click();
  const form = page.getByRole('dialog').last();
  const field = (key: string) =>
    form.getByLabel(t(`supply-connections.overage.${key}`), { exact: true });
  await field('cap').fill('0.5');
  await field('validTo').fill(localMinute(new Date(Date.now() + DAY)));
  await field('reason').fill('Browser test of the overflow cap.');
  await page.getByTestId('cap-create-submit').click();
  await expect(page.getByTestId('cap-create-submit')).toHaveCount(0);

  await putInService(operator, built);
  try {
    // Two requests past a bundle of twenty. The first is still on its way while the second ends,
    // so the second cannot be told apart from the bundle.
    const accepted = async () =>
      (await supplier().contracted.state()).accounts.find((a) => a.id === built.fixtureId)!
        .accepted;
    await supplier().contracted.faults({ accountId: built.fixtureId, chunkDelayMs: 1_000 });
    const slow = send(workspace);
    await expect.poll(accepted).toBe(1);
    await supplier().contracted.faults({ accountId: built.fixtureId });
    const second = await send(workspace);
    expect(second.status, second.text).toBe(200);
    expect((await slow).status).toBe(200);
    expect(await accepted()).toBe(2);
    const unknown = () =>
      query<{ request_id: string }>(
        `SELECT r.request_id FROM usage_attempts a
           JOIN usage_records r ON r.id = a.usage_record_id
          WHERE a.supply_account_id = $1 AND a.overflow_split = 'UNKNOWN'
          ORDER BY r.created_at`,
        [built.accountId],
      );
    await expect.poll(async () => (await unknown()).length).toBeGreaterThan(0);
    const requestId = (await unknown())[0]!.request_id;

    await operator.open('/admin/reports');
    await page
      .getByRole('tab', { name: t('admin.reports.tabReconciliation'), exact: true })
      .click();
    await operator.settle();
    const listed = page.locator('tr, li').filter({ hasText: requestId }).filter({ visible: true });
    await expect(listed).toContainText(t('admin.reconciliation.reasonCodes.OVERAGE_SPLIT_UNKNOWN'));
    await listed
      .getByRole('button', { name: t('admin.reconciliation.stateCost'), exact: true })
      .click();
    const dialog = page.getByRole('dialog');
    // Within the worst case held on the cap; a figure above it is refused until confirmed.
    await dialog
      .getByLabel(t('admin.reconciliation.supplierCost'), { exact: true })
      .fill('0.0000002');
    await dialog
      .getByLabel(t('admin.reconciliation.reason'), { exact: true })
      .fill('Browser test: the cost the synthetic seller charged.');
    await dialog
      .getByRole('button', { name: t('admin.reconciliation.stateCost'), exact: true })
      .click();
    await expect(dialog).toHaveCount(0);
    await expect(listed).toHaveCount(0);
    const stored = await query<{ cost: string | null }>(
      `SELECT a.overflow_resolved_cost::text AS cost FROM usage_attempts a
         JOIN usage_records r ON r.id = a.usage_record_id
        WHERE r.request_id = $1 AND a.overflow_split = 'UNKNOWN'`,
      [requestId],
    );
    expect(stored.map((row) => row.cost)).toEqual(['200']);
    await operator.shot('supply-journey-hybrid-reconciled');
  } finally {
    await supplier().contracted.faults({ accountId: built.fixtureId });
    await stopRouting(page, built.accountId);
  }
});

/** One streamed request of the customer, read to its end. */
async function send(workspace: Workspace) {
  const response = await fetch(`${apiUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${workspace.apiKey.secret}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: 'user', content: 'Connection journey request.' }],
      max_tokens: 40,
      stream: true,
    }),
  });
  return { status: response.status, text: await response.text() };
}

test('without the seller account reference, routing is refused and says why', async ({
  newSession,
  t,
}, info) => {
  const operator = await newSession();
  const { page } = operator;
  await operator.signIn(USERS.operator, t);
  const built = await connectionWithAccount(operator, t, info, {
    kind: 'no-reference',
    mode: 'BUNDLE',
    reference: false,
    fixture: { bundle: { unit: 'TOKENS_TOTAL', amount: 1000 } },
  });
  await operator.open(`/admin/supply/connections/${built.connectionId}`);
  const account = page.getByRole('region', { name: built.accountName, exact: true });
  const note = account.getByTestId('reference-missing');
  await expect(note).toContainText(t('supply.accounts.referenceMissing'));
  await expect(note).toContainText(t('supply.accounts.supplierReferenceShared'));
  await expect(account).toContainText(t('supply.reasons.REFERENCE_MISSING'));
  await expect(
    account.getByRole('button', { name: t('supply.accounts.enable_routing'), exact: true }),
  ).toBeDisabled();

  operator.provoked.push(/409/);
  const refused = await call(page, 'POST', `${SUPPLY}/accounts/${built.accountId}/routing`, {
    enabled: true,
  });
  expect(refused.status, refused.text).toBe(409);
  expect(refused.text).toContain('REFERENCE_MISSING');
  await fitsTheScreen(page);
  await operator.shot('supply-journey-reference-missing');
});
