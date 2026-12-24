// Capacity of a supplier profile from end to end against the local fixture: connection check, a
// customer's request, an empty bundle, and what the ordinary Providers section may not do with it.
// Set up through the operator's own routes alone.
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import dns from 'node:dns/promises';
import { syncBuiltinESMExports } from 'node:module';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { SUPPLY_CAPACITY_PORT } from '@muxai/contracts';
import type {
  AccountDrainDto,
  DistributionPreviewDto,
  RoutingDecisionDto,
  SessionPrincipal,
  SupplierBalanceReadDto,
  SupplyAccountDto,
  SupplyCapacityPort,
} from '@muxai/contracts';
import { resolveHost, SYNTHETIC_MODELS } from '@muxai/gateway';
import {
  startSyntheticSupplier,
  syntheticControl,
  type SyntheticSupplier,
} from '../../../../../tests/fixtures/synthetic-supplier/src/index.ts';
import { ReconciliationService } from '../../../src/domains/billing/ledger/reconciliation.service.ts';
import { PaymentsService } from '../../../src/domains/billing/payments/payments.service.ts';
import { PricingService } from '../../../src/domains/billing/pricing/pricing.service.ts';
import { ProviderHealthService } from '../../../src/domains/gateway/admin/provider-health.service.ts';
import { ApiKeyService } from '../../../src/domains/identity/api-keys/api-key.service.ts';
import {
  FAILURES_UNTIL_DEGRADED,
  HealthProbeService,
} from '../../../src/domains/supply/routing/health-probe.service.ts';
import { SupplyConnectionService } from '../../../src/domains/supply/routing/supply-connection.service.ts';
// Points DATABASE_URL at the private test database.
import { sseFrames } from '../../gateway/harness.ts';
import {
  createUser,
  createWorkspaceWith,
  login,
  startTestApp,
  type SessionClient,
  type TestApp,
} from '../../identity/helpers.ts';
import { closeOpenOverflows } from '../open-overflows.ts';
import { startAlone } from './leftovers.ts';

const DAY = 86_400_000;
const TOKEN = 'contracted-slice-control-token';
const [MODEL] = SYNTHETIC_MODELS;
const PROFILE = { profileId: 'synthetic-contracted-bundle', profileVersion: 1, region: 'local' };
/** Beyond a bundle, USD per million tokens, and the same per token in nano-USD. */
const METERED = '0.02';
const PER_TOKEN = 20n;
const at = (days: number) => new Date(Date.now() + days * DAY).toISOString();

let supplier: SyntheticSupplier;
let t: TestApp;
let operator: SessionClient;
let operatorPrincipal: SessionPrincipal;
let apiKey: string;
let workspaceId: string;
let providerId: string;
let routeId: string;
let account: string;
let supplyKey: string;
let sellerId: string;
const seller = () => syntheticControl(supplier.url, TOKEN).contracted;

async function ok<R = { id: string; version: number }>(
  method: 'POST' | 'PUT' | 'PATCH' | 'GET',
  path: string,
  body?: object,
): Promise<R> {
  const res = await operator.request(method, `/api/admin/supply${path}`, body);
  expect([200, 201], `${method} ${path}: ${res.body}`).toContain(res.statusCode);
  return res.json<{ data: R }>().data;
}
const providers = (method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: object) =>
  operator.request(method, `/api/admin${path}`, body);
const chat = (extra: object = {}) =>
  t.app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { authorization: `Bearer ${apiKey}` },
    payload: {
      model: MODEL!.id,
      max_tokens: 60,
      messages: [{ role: 'user', content: 'Hello' }],
      ...extra,
    },
  });
const accepted = async () => (await seller().state()).accounts[0]!.accepted;

beforeAll(async () => {
  supplier = await startSyntheticSupplier({ port: 0, controlToken: TOKEN });
  t = await startTestApp({ env: { SYNTHETIC_SUPPLIER_URL: supplier.url } });
  operator = await login(t, await createUser(t, { isPlatformOperator: true }));
  await startAlone(t);
  await t.db.gatewayRateLimitRule.deleteMany();
  await t.app
    .get(PricingService)
    .publishPublicPrice(null, { modelId: MODEL!.id, prices: MODEL!.suggestedPrices });

  const user = await createUser(t);
  workspaceId = await createWorkspaceWith(t, user);
  const admin: SessionPrincipal = {
    kind: 'session',
    userId: user.userId,
    sessionId: 'test',
    workspaceId,
    role: 'ADMIN',
    isPlatformOperator: false,
    workspaceIsReseller: false,
  };
  const payments = t.app.get(PaymentsService);
  const payment = await payments.create(admin, { purpose: 'TOPUP', amountToman: '30000000' });
  await payments.submit(admin, payment.id, `ref-${randomUUID()}`);
  operatorPrincipal = { ...admin, isPlatformOperator: true };
  await payments.approve(operatorPrincipal, payment.id);
  apiKey = (await t.app.get(ApiKeyService).create(workspaceId, admin, { name: 'k' })).secret;

  ({ account, providerId, sellerId, supplyKey } = await capacityOf('BUNDLE', {
    bundle: { unit: 'TOKENS_TOTAL', amount: 5_000 },
    balance: [{ currency: 'CNY', total: '12.50', granted: '0', toppedUp: '12.50' }],
  }));
  ({ id: routeId } = await t.db.providerRoute.findFirstOrThrow({ where: { providerId } }));
});

type SellerAccount = Parameters<ReturnType<typeof seller>['accounts']>[0]['accounts'] extends
  (infer A)[] | undefined
  ? Omit<A, 'id'>
  : never;

/** What the operator reads on the seller's page about its own stop. */
const confirmStop = (accountId: string) =>
  ok('POST', `/accounts/${accountId}/overage/confirmations`, {
    kind: 'HARD_STOP_ENABLED',
    asOf: at(0),
    reason: 'set on the page of the seller',
  });

/** An account in service on a connection, an agreement and a pool of its own. */
async function capacityOf(commercialMode: 'BUNDLE' | 'HYBRID', atSeller: SellerAccount) {
  const hybrid = commercialMode === 'HYBRID';
  const { id: supplierId } = await ok('POST', '/suppliers', {
    name: `Contracted ${randomUUID()}`,
    billingCurrency: 'USD',
  });
  const { id: poolId } = await ok('POST', '/pools', {
    name: `Contracted ${randomUUID()}`,
    authorizedWorkspaceIds: [workspaceId],
  });
  const agreement = await ok('POST', '/agreements', {
    supplierId,
    name: `Contracted ${randomUUID()}`,
    validFrom: at(-1),
    validTo: at(90),
    apiDistributionAllowed: true,
    capacitySharing: 'UNRESTRICTED',
    customerScope: 'ANY',
    ...(hybrid ? { overflowCap: '0.01' } : {}),
  });
  await ok('POST', `/agreements/${agreement.id}/submit`);
  await ok('POST', `/agreements/${agreement.id}/approve`, {
    version: agreement.version,
    documentRef: 'DOC-1',
    attestation: 'I read the signed contract and it covers this use.',
  });

  const { id: connectionId } = await ok('POST', '/connections', {
    name: `Contracted ${randomUUID()}`,
    agreementId: agreement.id,
    ...PROFILE,
    commercialMode,
    accessMethod: 'PROGRAMMATIC_CREDENTIAL',
  });
  await ok('PUT', `/connections/${connectionId}/models`, {
    models: [{ modelId: MODEL!.id, upstreamModel: 'synthetic-bundle-chat', enabled: true }],
  });
  await ok('POST', `/connections/${connectionId}/enabled`, { enabled: true });

  const { id: accountId } = await ok<SupplyAccountDto>('POST', '/accounts', {
    displayName: `Contracted ${randomUUID()}`,
    agreementId: agreement.id,
    providerId: connectionId,
    supplyType: 'SUBSCRIPTION_CAPACITY',
    supplierAccountReference: randomUUID(),
  });
  const idAtSeller = accountId.replaceAll(/[^a-z0-9]/gi, '');
  const [created] = await seller().accounts({ accounts: [{ id: idAtSeller, ...atSeller }] });
  await ok('PUT', `/accounts/${accountId}/credential`, {
    credential: { kind: 'API_KEY', fields: { apiKey: created!.apiKey } },
  });
  const term = await ok('POST', `/accounts/${accountId}/terms`, {
    startsAt: at(-1),
    endsAt: at(29),
    purchasedAt: at(-1),
    currency: 'USD',
    price: '20',
  });
  await ok('POST', '/quota-definitions', {
    scope: 'ACCOUNT',
    scopeId: accountId,
    unit: 'TOKENS_TOTAL',
    window: { kind: 'FIXED', renews: false, anchorAt: at(-1), seconds: 86_400 * 365 },
    overflowMetered: hybrid,
    allowance: String(atSeller.bundle.amount),
    supplierKey: 'bundle',
  });
  if (!hybrid) await confirmStop(accountId);
  const metered = { input: METERED, cachedInput: METERED, cacheWrite: METERED, output: METERED };
  await ok('POST', '/cost-rates', {
    accountId,
    termId: term.id,
    allowance: '1000000000',
    allowanceUnit: 'TOKENS_TOTAL',
    targetUtilizationBps: 8_000,
    ...(hybrid ? { overflowUnitCosts: metered } : {}),
  });
  expect(await ok('POST', `/accounts/${accountId}/verify`)).toMatchObject({ ok: true });
  await ok('PUT', `/pools/${poolId}/members/${accountId}`, { weight: 1 });
  await ok('POST', `/accounts/${accountId}/transition`, { to: 'ACTIVE', reason: 'ready to serve' });
  await ok('POST', `/accounts/${accountId}/routing`, { enabled: true });
  return {
    account: accountId,
    providerId: connectionId,
    sellerId: idAtSeller,
    supplyKey: created!.apiKey,
  };
}

afterAll(async () => {
  try {
    // The requests at the edge of the bundle and with a cut stream; no later file can decide them.
    if (operatorPrincipal) await closeOpenOverflows(t.app, operatorPrincipal);
  } finally {
    await t?.app.close();
    await supplier?.close();
  }
});
beforeEach(() => seller().faults({}));

it('reads the check, the bundle and the balance of the seller for free', async () => {
  const connection = t.app.get(SupplyConnectionService);
  expect(await connection.checkConnection(account)).toMatchObject({ ok: true, status: 'VERIFIED' });
  expect(await connection.fetchQuota(account)).toMatchObject({
    supported: true,
    value: { windows: [{ key: 'bundle', allowance: 5_000n, resetsAt: null }] },
  });
  expect(await connection.fetchBalance(account)).toMatchObject({
    supported: true,
    value: { balances: [{ currency: 'CNY', total: '12.50' }] },
  });
  expect(await accepted()).toBe(0);
});

it('serves a customer from the bundle, charges once and agrees with the seller', async () => {
  const expenses = await t.db.supplyExpense.count();
  const res = await chat({ stream: true });
  expect(res.statusCode, res.body).toBe(200);
  expect(sseFrames(res.payload).at(-1)).toBe('[DONE]');
  expect(res.payload).not.toContain('"error"');
  for (const secret of [supplyKey, account, providerId, 'contracted'])
    expect(res.payload + JSON.stringify(res.headers)).not.toContain(secret);

  const requestId = String(res.headers['x-request-id']);
  const attempts = await t.db.gatewayAttempt.findMany({ where: { requestId } });
  expect(attempts).toMatchObject([
    { result: 'success', supplyAccountId: account, costBasis: 'FIXED_CAPACITY', overage: null },
  ]);
  const usage = attempts[0]!.usage as { inputTokens: number; outputTokens: number };
  const [atSeller] = (await seller().state()).accounts;
  expect(Number(atSeller!.bundle.used)).toBe(usage.inputTokens + usage.outputTokens);
  const charges = await t.db.usageRecord.findMany({ where: { requestId } });
  expect(charges).toMatchObject([{ supplierCost: 0n }]);
  expect(charges[0]!.charged).toBeGreaterThan(0n);
  expect(await t.db.supplyExpense.count()).toBe(expenses);
  expect(await t.app.get(ReconciliationService).findDifferences()).toEqual([]);
});

it.each([
  [
    'CONNECTION_DISABLED',
    (on: boolean) => ok('POST', `/connections/${providerId}/enabled`, { enabled: on }),
  ],
  [
    'NO_ACTIVE_MODEL',
    (on: boolean) =>
      ok('PUT', `/connections/${providerId}/models`, {
        models: on
          ? [{ modelId: MODEL!.id, upstreamModel: 'synthetic-bundle-chat', enabled: true }]
          : [],
      }),
  ],
] as const)('drains an account that was stopped by %s', async (cause, turn) => {
  const drain = async () =>
    (await ok<AccountDrainDto[]>('GET', `/routing/drain?accountId=${account}`))[0];
  expect(await drain()).toMatchObject({ selectable: true, stoppedBy: [], drained: false });
  const before = await accepted();
  const engine = t.app.get<SupplyCapacityPort>(SUPPLY_CAPACITY_PORT);
  const mark = engine.markDispatched.bind(engine);
  let during: AccountDrainDto | undefined;
  // The operator stops it while a request holds capacity and has not been sent.
  const spy = vi.spyOn(engine, 'markDispatched').mockImplementationOnce(async (id) => {
    await turn(false);
    during = await drain();
    return mark(id);
  });
  try {
    expect((await chat()).json()).toMatchObject({ error: { code: 'no_eligible_route' } });
  } finally {
    spy.mockRestore();
  }
  const stopped = { selectable: false, stoppedBy: [cause] };
  expect(during).toMatchObject({ ...stopped, inFlight: 1, drained: false });
  expect(await drain()).toMatchObject({ ...stopped, inFlight: 0, drained: true });
  expect(await accepted()).toBe(before);
  await turn(true);
  expect(await drain()).toMatchObject({ selectable: true, stoppedBy: [], drained: false });
});

it('sends nothing to an address or a profile that the connection may not use', async () => {
  const before = await accepted();
  for (const data of [
    { options: { ...PROFILE, profileId: 'zai-coding-plan', region: 'international' } },
    { options: { ...PROFILE, profileVersion: 99 } },
    { baseUrl: `${supplier.url}/v1` },
  ]) {
    const { baseUrl, options } = await t.db.gatewayProvider.findUniqueOrThrow({
      where: { id: providerId },
    });
    await t.db.gatewayProvider.update({ where: { id: providerId }, data });
    try {
      expect((await chat()).json()).toMatchObject({ error: { code: 'no_eligible_route' } });
      expect(await t.app.get(SupplyConnectionService).checkConnection(account)).toMatchObject({
        ok: false,
        status: 'NOT_CONFIGURED',
      });
    } finally {
      await t.db.gatewayProvider.update({
        where: { id: providerId },
        data: { baseUrl, options: options as object },
      });
    }
  }
  expect(t.logs()).toContain(`${account}=agreement_scope`);
  expect(await accepted()).toBe(before);
});

it('never calls a real seller in demo mode, and an unchecked account is not a failed one', async () => {
  const { baseUrl, options } = await t.db.gatewayProvider.findUniqueOrThrow({
    where: { id: providerId },
  });
  // The gateway asks this for the address of every new connection: no name can be reached here.
  const lookup = vi.spyOn(dns, 'lookup').mockRejectedValue(new Error('blocked by the test'));
  syncBuiltinESMExports();
  await expect(resolveHost('api.z.ai')).rejects.toThrow('blocked by the test');
  lookup.mockClear();
  await t.db.supplySourceCheck.deleteMany({ where: { accountId: account } });
  const provider = await t.db.gatewayProvider.update({
    where: { id: providerId },
    data: {
      baseUrl: 'https://api.z.ai/api/paas/v4',
      options: { profileId: 'zai-api-bundle', profileVersion: 1, region: 'international' },
    },
  });
  try {
    const res = await chat();
    expect(res.json()).toMatchObject({ error: { code: 'no_eligible_route' } });
    const requestId = String(res.headers['x-request-id']);
    expect(await t.db.gatewayAttempt.count({ where: { requestId } })).toBe(0);

    expect(await t.app.get(SupplyConnectionService).checkConnection(account)).toMatchObject({
      ok: false,
      status: 'VERIFICATION_PENDING',
    });
    // More rounds than it takes to degrade an account whose check fails.
    for (let round = 0; round <= FAILURES_UNTIL_DEGRADED; round++)
      await t.app.get(HealthProbeService).run();
    expect(await t.app.get(ProviderHealthService).check(provider)).toBeNull();
    expect(await t.db.supplyAccount.findUniqueOrThrow({ where: { id: account } })).toMatchObject({
      state: 'ACTIVE',
    });
    expect(await t.db.supplySourceCheck.count({ where: { accountId: account } })).toBe(0);
    expect(await t.db.supplyIncident.count({ where: { accountId: account } })).toBe(0);
    expect(await t.db.providerHealthCheck.count({ where: { providerId } })).toBe(0);
    expect(lookup).not.toHaveBeenCalled();
  } finally {
    lookup.mockRestore();
    syncBuiltinESMExports();
    await t.db.gatewayProvider.update({
      where: { id: providerId },
      data: { baseUrl, options: options as object },
    });
  }
  expect((await chat()).statusCode).toBe(200);
});

it('is not offered or changed under Providers', async () => {
  const kinds = await operator.request('GET', '/api/admin/provider-kinds');
  expect(kinds.body).toContain('"zai"');
  expect(kinds.body).toContain('"moonshot"');
  expect(kinds.body).not.toContain('contracted_supplier');
  const created = await providers('POST', '/providers', {
    kind: 'contracted_supplier',
    name: `No ${randomUUID()}`,
    baseUrl: 'https://capacity.seller.test',
  });
  expect(created.statusCode).toBe(400);

  const before = await t.db.gatewayProvider.findUniqueOrThrow({ where: { id: providerId } });
  const credentials = { credentials: { apiKey: 'fake-key-not-a-secret' } };
  const cost = { supplierPrices: { input: '1', cachedInput: '1', cacheWrite: '1', output: '1' } };
  for (const [method, path, body] of [
    ['PATCH', `/providers/${providerId}`, { enabled: true }],
    ['PATCH', `/providers/${providerId}`, { name: 'Other' }],
    ['PATCH', `/providers/${providerId}`, { options: {} }],
    ['PUT', `/providers/${providerId}/credentials`, credentials],
    ['DELETE', `/providers/${providerId}/credentials`, undefined],
    ['POST', `/providers/${providerId}/confirmed-balances`, { amount: '1' }],
    ['POST', '/routes', { modelId: MODEL!.id, providerId, upstreamModel: 'other' }],
    ['PATCH', `/routes/${routeId}`, { priority: 5 }],
    ['POST', `/routes/${routeId}/costs`, { ...cost, procurementFeeBps: 0, source: 'test' }],
  ] as const) {
    const res = await providers(method, path, body);
    expect(res.json(), `${method} ${path}`).toMatchObject({
      error: { code: 'MANAGED_UNDER_SUPPLY' },
    });
  }
  expect(await t.db.gatewayProvider.findUniqueOrThrow({ where: { id: providerId } })).toEqual(
    before,
  );
});

it('does not let a supply key or a key of an interactive plan in as an ordinary key', async () => {
  const { id } = await t.db.gatewayProvider.create({
    data: {
      kind: 'moonshot',
      name: `Metered ${randomUUID()}`,
      baseUrl: 'https://api.moonshot.test/v1',
      enabled: false,
    },
  });
  const store = (key: string) =>
    providers('PUT', `/providers/${id}/credentials`, { credentials: { apiKey: key } });
  const refused = await store(supplyKey);
  expect(refused.statusCode).toBe(409);
  expect(refused.json()).toMatchObject({ error: { code: 'CREDENTIAL_BELONGS_TO_SUPPLY' } });
  expect(refused.body).not.toContain(account);
  expect(refused.body).not.toContain(supplyKey);
  expect((await store('sk-kimi-fake')).json()).toMatchObject({
    error: { code: 'INTERACTIVE_PLAN_KEY' },
  });
  const row = await t.db.gatewayProvider.findUniqueOrThrow({ where: { id } });
  expect(row.encryptedCredentials).toBeNull();
  expect((await store('an-ordinary-key')).statusCode).toBe(200);
});

it('reads the balance of a metered provider from its seller, in demo mode only from here', async () => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.setHeader('content-type', 'application/json').end(
      JSON.stringify({
        is_available: true,
        balance_infos: [
          {
            currency: 'CNY',
            total_balance: '9.10',
            granted_balance: '0',
            topped_up_balance: '9.10',
          },
        ],
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { id } = await t.db.gatewayProvider.create({
      data: { kind: 'deepseek', name: `Balance ${randomUUID()}`, baseUrl: local, enabled: false },
    });
    const read = async (at = id): Promise<SupplierBalanceReadDto> => {
      const res = await providers('POST', `/providers/${at}/supplier-balance`);
      expect([200, 201], res.body).toContain(res.statusCode);
      expect(res.body).not.toContain('an-ordinary-balance-key');
      return res.json<{ data: SupplierBalanceReadDto }>().data;
    };
    expect(await read()).toMatchObject({ report: null, reason: 'NOT_CONFIGURED' });
    await providers('PUT', `/providers/${id}/credentials`, {
      credentials: { apiKey: 'an-ordinary-balance-key' },
    });
    const before = await t.db.gatewayProvider.findUniqueOrThrow({ where: { id } });
    expect(await read()).toMatchObject({
      reason: null,
      report: { balances: [{ currency: 'CNY', total: '9.10' }] },
    });
    expect(seen).toEqual(['GET /user/balance']);
    // What was read is shown, not booked.
    expect(await t.db.gatewayProvider.findUniqueOrThrow({ where: { id } })).toEqual(before);

    await t.db.gatewayProvider.update({
      where: { id },
      data: { baseUrl: 'https://api.deepseek.com' },
    });
    expect(await read()).toMatchObject({ report: null, reason: 'NOT_CALLED_IN_DEMO_MODE' });
    expect(await read(providerId)).toMatchObject({ report: null, reason: 'NOT_DOCUMENTED' });
    expect(seen).toHaveLength(1);
  } finally {
    server.close();
  }
});

it('serves nothing from an account whose keys share a quota and that does not say whose it is', async () => {
  const path = `/accounts/${account}`;
  const { supplierAccountReference } = await ok<SupplyAccountDto>('GET', path);
  await ok('POST', `${path}/routing`, { enabled: false });
  await ok('PATCH', path, { supplierAccountReference: null });
  const refused = await operator.request('POST', `/api/admin/supply${path}/routing`, {
    enabled: true,
  });
  expect(refused.statusCode).toBe(409);
  expect(refused.json()).toMatchObject({
    error: { code: 'SUPPLY_ACTION_REFUSED', details: { reason: { code: 'REFERENCE_MISSING' } } },
  });
  expect((await chat()).json()).toMatchObject({ error: { code: 'no_eligible_route' } });
  await ok('PATCH', path, { supplierAccountReference });
  await ok('POST', `${path}/routing`, { enabled: true });
  expect((await chat()).statusCode).toBe(200);
});

it('stops when the seller says that the bundle is used up', async () => {
  await seller().accounts({
    accounts: [{ id: sellerId, bundle: { unit: 'TOKENS_TOTAL', amount: 0 } }],
  });
  const res = await chat();
  expect(res.json()).toMatchObject({ error: { code: 'no_eligible_route' } });
  const requestId = String(res.headers['x-request-id']);
  expect(await t.db.gatewayAttempt.findMany({ where: { requestId } })).toMatchObject([
    { failureClass: 'QUOTA_EXHAUSTED', reachedProvider: true },
  ]);
  const records = await t.db.usageRecord.findMany({ where: { requestId } });
  expect(records.every(({ charged }) => charged === 0n)).toBe(true);
  // The second request does not even ask.
  const before = (await seller().state()).accounts[0]!.refusals.bundleExhausted;
  expect((await chat()).json()).toMatchObject({ error: { code: 'no_eligible_route' } });
  expect((await seller().state()).accounts[0]!.refusals.bundleExhausted).toBe(before);
});

it('uses a bundle of a seller that bills on by itself only while its stop is confirmed', async () => {
  await seller().accounts({
    accounts: [{ id: sellerId, bundle: { unit: 'TOKENS_TOTAL', amount: 5_000 } }],
  });
  await ok('POST', `/accounts/${account}/routing`, { enabled: false });
  const { account: own, sellerId: ownAtSeller } = await capacityOf('BUNDLE', {
    bundle: { unit: 'TOKENS_TOTAL', amount: 5_000 },
    overflow: { enabled: true, pricePerUnitNanoUsd: String(PER_TOKEN) },
  });
  expect((await chat()).statusCode).toBe(200);
  await ok('POST', `/accounts/${own}/overage/withdraw`, {
    kind: 'HARD_STOP_ENABLED',
    reason: 'it is switched off at the seller',
  });
  const refused = await chat();
  expect(refused.json()).toMatchObject({ error: { code: 'no_eligible_route' } });
  const decision = await ok<RoutingDecisionDto>(
    'GET',
    `/routing/decisions/${String(refused.headers['x-request-id'])}`,
  );
  expect(decision.candidates.find(({ accountId }) => accountId === own)).toMatchObject({
    skipped: 'overage_uncontrolled',
  });
  const atSeller = (await seller().state()).accounts.find(({ id }) => id === ownAtSeller);
  expect(atSeller).toMatchObject({ accepted: 1, overflow: { units: 0, costNanoUsd: '0' } });
  await ok('POST', `/accounts/${own}/routing`, { enabled: false });
});

it('goes beyond a hybrid bundle at the metered rate, and every book has the same amount', async () => {
  const hybrid = await capacityOf('HYBRID', {
    bundle: { unit: 'TOKENS_TOTAL', amount: 20 },
    overflow: { enabled: true, pricePerUnitNanoUsd: String(PER_TOKEN) },
  });
  const witness = async () =>
    (await seller().state()).accounts.find(({ id }) => id === hybrid.sellerId)!;
  const booksOf = async (res: Awaited<ReturnType<typeof chat>>) => {
    const requestId = String(res.headers['x-request-id']);
    const attempts = await t.db.gatewayAttempt.findMany({ where: { requestId } });
    expect(attempts).toMatchObject([{ supplyAccountId: hybrid.account }]);
    const reservationId = attempts[0]!.capacityReservationId!;
    const usage = await t.db.supplyOverflowUsage.findUniqueOrThrow({ where: { reservationId } });
    const records = await t.db.usageRecord.findMany({ where: { requestId } });
    return { overage: attempts[0]!.overage, usage, records };
  };

  // The first request starts in the bundle and ends beyond it. Which tokens were metered only the
  // seller's bill can say, so it stays an exposure that covers what the seller really took.
  const crossing = await chat();
  expect(crossing.statusCode, crossing.body).toBe(200);
  const atBoundary = await booksOf(crossing);
  let before = BigInt((await witness()).overflow.costNanoUsd);
  expect(before).toBeGreaterThan(0n);
  expect(atBoundary.usage).toMatchObject({ split: 'UNKNOWN', cost: null });
  expect(atBoundary.usage.openCost).toBeGreaterThanOrEqual(before);
  expect(atBoundary.usage.openCost).toBeLessThanOrEqual(atBoundary.usage.heldCost);
  expect(atBoundary.overage).toMatchObject({
    split: 'UNKNOWN',
    heldCost: String(atBoundary.usage.heldCost),
  });

  // With the bundle gone the preview places every request beyond it, from the engine's own figures.
  const plan = await ok<DistributionPreviewDto>('POST', '/routing/preview-distribution', {
    modelId: MODEL!.id,
    workspaceId,
    requests: 10,
    inputTokens: 20,
    maxOutputTokens: 60,
  });
  expect(plan.rows.find(({ accountId }) => accountId === hybrid.account)).toMatchObject({
    requests: 10,
    beyondBundle: 10,
    excluded: null,
  });

  // The others lie beyond it altogether.
  for (const stream of [false, true]) {
    const res = await chat({ stream });
    expect(res.statusCode, res.body).toBe(200);
    const { overflow, bundle } = await witness();
    expect(bundle.used).toBe(20);
    const cost = BigInt(overflow.costNanoUsd) - before;
    before += cost;
    expect(cost).toBeGreaterThan(0n);
    const { overage, usage, records } = await booksOf(res);
    const beyond = (overage as { usage: { inputTokens: number; outputTokens: number } }).usage;
    expect(BigInt(beyond.inputTokens + beyond.outputTokens) * PER_TOKEN).toBe(cost);
    expect(overage).toMatchObject({
      split: 'KNOWN',
      unitCosts: { input: String(PER_TOKEN * 1_000_000n) },
    });
    expect(usage).toMatchObject({ split: 'KNOWN', cost });
    expect(usage.heldCost).toBeGreaterThanOrEqual(cost);
    expect(records).toMatchObject([{ supplierCost: cost }]);
    expect(records[0]!.charged).toBeGreaterThan(0n);
  }
  expect(await t.app.get(ReconciliationService).findDifferences()).toEqual([]);

  // The seller breaks off without a word about usage: what was held is the exposure.
  await seller().faults({ accountId: hybrid.sellerId, streamCut: { afterTokens: 3 }, times: 1 });
  const cut = await booksOf(await chat({ stream: true }));
  expect(cut.usage).toMatchObject({ split: 'UNKNOWN', cost: null });
  expect(cut.usage.heldCost).toBeGreaterThan(0n);
  expect(cut.overage).toMatchObject({
    split: 'UNKNOWN',
    heldCost: String(cut.usage.heldCost),
  });

  // An operating limit below the worst case of one request: nothing is sent.
  const { accepted: sent } = await witness();
  await ok('POST', '/overflow-caps', {
    scope: 'ACCOUNT',
    scopeId: hybrid.account,
    cap: '0.000000001',
    validTo: at(1),
    reason: 'operating limit',
  });
  expect((await chat()).json()).toMatchObject({ error: { code: 'no_eligible_route' } });
  expect((await witness()).accepted).toBe(sent);
});
