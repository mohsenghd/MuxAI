// The vertical slice with nothing replaced: the operator's HTTP calls set up the supply, a customer
// streams through it, and the real inventory, capacity, economics and billing domains agree.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { SUPPLY_CAPACITY_PORT } from '@muxai/contracts';
import type { SessionPrincipal, SupplyAccountDto, SupplyCapacityPort } from '@muxai/contracts';
import { SYNTHETIC_MODELS } from '@muxai/gateway';
import {
  startSyntheticSupplier,
  syntheticControl,
  type SyntheticSupplier,
} from '../../../../../tests/fixtures/synthetic-supplier/src/index.ts';
import { ReconciliationService } from '../../../src/domains/billing/ledger/reconciliation.service.ts';
import { PaymentsService } from '../../../src/domains/billing/payments/payments.service.ts';
import { PricingService } from '../../../src/domains/billing/pricing/pricing.service.ts';
import { SyntheticCatalogService } from '../../../src/domains/gateway/synthetic-catalog.service.ts';
import { ApiKeyService } from '../../../src/domains/identity/api-keys/api-key.service.ts';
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

const DAY = 86_400_000;
const TOKEN = 'routing-slice-control-token';
const [LARGE] = SYNTHETIC_MODELS;
const MODEL = LARGE!.id;
let supplier: SyntheticSupplier;
let t: TestApp;
let operator: SessionClient;
let apiKey: string;
let workspaceId: string;
let providerId: string;
const at = (days: number) => new Date(Date.now() + days * DAY).toISOString();
const control = () => syntheticControl(supplier.url, TOKEN);

async function ok<R = { id: string; version: number }>(
  method: 'POST' | 'PUT' | 'GET',
  path: string,
  body?: object,
): Promise<R> {
  const res = await operator.request(method, `/api/admin/supply${path}`, body);
  expect([200, 201], `${method} ${path}: ${res.body}`).toContain(res.statusCode);
  return res.json<{ data: R }>().data;
}

beforeAll(async () => {
  supplier = await startSyntheticSupplier({ port: 0, controlToken: TOKEN });
  t = await startTestApp({ env: { SYNTHETIC_SUPPLIER_URL: supplier.url } });
  operator = await login(t, await createUser(t, { isPlatformOperator: true }));
  ({ providerId } = await t.app.get(SyntheticCatalogService).ensure());
  await t.db.gatewayRateLimitRule.deleteMany();
  await t.app
    .get(PricingService)
    .publishPublicPrice(null, { modelId: MODEL, prices: LARGE!.suggestedPrices });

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
  await payments.approve({ ...admin, isPlatformOperator: true }, payment.id);
  apiKey = (await t.app.get(ApiKeyService).create(workspaceId, admin, { name: 'k' })).secret;
});
afterAll(async () => {
  await t.app.close();
  await supplier.close();
});

const chat = (extra: object = {}) =>
  t.app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { authorization: `Bearer ${apiKey}` },
    payload: {
      model: MODEL,
      max_tokens: 60,
      messages: [{ role: 'user', content: 'Hello' }],
      ...extra,
    },
  });

async function newAgreement(supplierId: string, approve: boolean): Promise<string> {
  const { id, version } = await ok('POST', '/agreements', {
    supplierId,
    name: `Slice ${randomUUID()}`,
    validFrom: at(-1),
    validTo: at(90),
    apiDistributionAllowed: true,
    capacitySharing: 'UNRESTRICTED',
    customerScope: 'ANY',
  });
  await ok('POST', `/agreements/${id}/submit`);
  if (approve) {
    await ok('POST', `/agreements/${id}/approve`, {
      version,
      documentRef: 'DOC-1',
      attestation: 'I read the signed contract and it covers this use.',
    });
  }
  return id;
}

async function newAccount(agreementId: string, poolId: string): Promise<string> {
  const { id } = await ok<SupplyAccountDto>('POST', '/accounts', {
    displayName: `Slice ${randomUUID()}`,
    agreementId,
    providerId,
    supplyType: 'SUBSCRIPTION_CAPACITY',
  });
  const [created] = await control().accounts({
    accounts: [{ id: id.replaceAll(/[^a-z0-9]/gi, '') }],
  });
  await ok('PUT', `/accounts/${id}/credential`, {
    credential: { kind: 'API_KEY', fields: { apiKey: created!.apiKey } },
  });
  const term = await ok('POST', `/accounts/${id}/terms`, {
    startsAt: at(-1),
    endsAt: at(29),
    purchasedAt: at(-1),
    currency: 'USD',
    price: '20',
  });
  await ok('POST', '/quota-definitions', {
    scope: 'ACCOUNT',
    scopeId: id,
    unit: 'REQUESTS',
    window: { kind: 'FIXED', seconds: 86_400 },
    allowance: '100',
  });
  await ok('POST', '/cost-rates', {
    accountId: id,
    termId: term.id,
    // $0.025 per million tokens, below every price of the model including cached input.
    allowance: '1000000000',
    allowanceUnit: 'TOKENS_TOTAL',
    targetUtilizationBps: 8_000,
  });
  expect(await ok<{ ok: boolean }>('POST', `/accounts/${id}/verify`)).toMatchObject({ ok: true });
  await ok('PUT', `/pools/${poolId}/members/${id}`, { weight: 1 });
  return id;
}

async function activate(id: string): Promise<void> {
  await ok('POST', `/accounts/${id}/transition`, { to: 'ACTIVE', reason: 'ready to serve' });
  await ok('POST', `/accounts/${id}/routing`, { enabled: true });
}

it('serves a customer from purchased capacity, and stops when the approval does', async () => {
  const { id: supplierId } = await ok('POST', '/suppliers', {
    name: `Slice ${randomUUID()}`,
    billingCurrency: 'USD',
  });
  // Only this workspace: other suites leave accounts of the same provider behind.
  const { id: poolId } = await ok('POST', '/pools', {
    name: `Slice ${randomUUID()}`,
    authorizedWorkspaceIds: [workspaceId],
  });
  const approved = await newAgreement(supplierId, true);
  const accounts = [await newAccount(approved, poolId), await newAccount(approved, poolId)];
  for (const id of accounts) await activate(id);
  const expensesBefore = await t.db.supplyExpense.count();

  const requestIds: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    const res = await chat({ stream: true });
    expect(res.statusCode, res.body).toBe(200);
    expect(sseFrames(res.payload).at(-1)).toBe('[DONE]');
    expect(res.payload).not.toContain('"error"');
    requestIds.push(String(res.headers['x-request-id']));
  }
  const attempts = await t.db.gatewayAttempt.findMany({ where: { requestId: { in: requestIds } } });
  expect(attempts).toHaveLength(4);
  for (const id of accounts)
    expect(attempts.filter((attempt) => attempt.supplyAccountId === id)).toHaveLength(2);

  // One capacity reservation per attempt, settled from the supplier's own usage.
  const reservations = await t.db.supplyCapacityReservation.findMany({
    where: { requestId: { in: requestIds } },
  });
  expect(reservations.map((r) => r.id).sort()).toEqual(
    attempts.map((a) => a.capacityReservationId).sort(),
  );
  expect(reservations.every((r) => r.state === 'SETTLED')).toBe(true);
  const capacity = t.app.get<SupplyCapacityPort>(SUPPLY_CAPACITY_PORT);
  const views = await capacity.availability(accounts);
  for (const id of accounts)
    expect(views.get(id)?.windows).toMatchObject([{ consumed: 2n, reserved: 0n }]);
  expect(await capacity.invariants()).toEqual([]);

  // One charge per request; the fixed price of the terms is not booked again.
  const charges = await t.db.usageRecord.findMany({ where: { requestId: { in: requestIds } } });
  expect(charges).toHaveLength(4);
  expect(charges.every((record) => record.charged > 0n && record.supplierCost === 0n)).toBe(true);
  expect(await t.db.supplyExpense.count()).toBe(expensesBefore);
  expect(await t.app.get(ReconciliationService).findDifferences()).toEqual([]);

  const held = async () => {
    const [res, account] = [await chat({ stream: true }), await control().state()];
    expect(res.json()).toMatchObject({ error: { code: 'no_eligible_route' } });
    for (const secret of [supplierId, poolId, approved, ...accounts])
      expect(res.payload).not.toContain(secret);
    return account.accounts.reduce((sum, a) => sum + a.accepted, 0);
  };
  await ok('POST', `/agreements/${approved}/suspend`, { reason: 'under review' });
  expect(await held()).toBe(4);
  // A verified account under an agreement nobody approved does not help either.
  const pending = await newAccount(await newAgreement(supplierId, false), poolId);
  expect(await held()).toBe(4);
  expect(t.logs()).toContain(`${pending}=agreement_inactive`);
  expect(t.logs()).toContain(`${accounts[0]}=agreement_inactive`);
  expect(await t.db.usageRecord.count({ where: { workspaceId } })).toBe(4);
});

it('stops the whole agreement after a restriction, until an operator has looked at it', async () => {
  const { id: supplierId } = await ok('POST', '/suppliers', {
    name: `Slice ${randomUUID()}`,
    billingCurrency: 'USD',
  });
  const { id: poolId } = await ok('POST', '/pools', {
    name: `Slice ${randomUUID()}`,
    authorizedWorkspaceIds: [workspaceId],
  });
  const agreementId = await newAgreement(supplierId, true);
  const accounts = [await newAccount(agreementId, poolId), await newAccount(agreementId, poolId)];
  for (const id of accounts) await activate(id);

  await control().faults({ policyRestriction: true });
  const restricted = await chat();
  expect(restricted.statusCode).toBeGreaterThanOrEqual(500);
  const requestId = String(restricted.headers['x-request-id']);
  const attempts = await t.db.gatewayAttempt.findMany({ where: { requestId } });
  expect(attempts).toMatchObject([{ failureClass: 'POLICY_RESTRICTION' }]);
  const failed = attempts[0]!.supplyAccountId!;

  // The supplier would answer the other account now; it is not asked.
  await control().faults({});
  expect((await chat()).json()).toMatchObject({ error: { code: 'no_eligible_route' } });
  expect((await control().state()).accounts.reduce((sum, a) => sum + a.accepted, 0)).toBe(4);

  expect(await ok('GET', `/accounts/${failed}`)).toMatchObject({ state: 'SUSPENDED' });
  const incidents = await t.db.supplyIncident.findMany({ where: { agreementId } });
  expect(incidents).toMatchObject([{ accountId: failed, code: 'policy_restriction' }]);
  const holds = await t.db.supplyEnforcementHold.findMany({
    where: { scopeId: { in: [failed, agreementId] } },
  });
  expect(holds.map((hold) => hold.scope).sort()).toEqual(['ACCOUNT', 'AGREEMENT']);
  expect(await t.app.get<SupplyCapacityPort>(SUPPLY_CAPACITY_PORT).invariants()).toEqual([]);
  expect(await t.app.get(ReconciliationService).findDifferences()).toEqual([]);
  // Nothing was delivered, so nothing was charged.
  const records = await t.db.usageRecord.findMany({ where: { requestId } });
  expect(records.every((record) => record.charged === 0n)).toBe(true);
});
