// The vertical slice with nothing replaced: the operator's HTTP calls set up the supply, a customer
// streams through it, and the real inventory, capacity, economics and billing domains agree.
import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { SUPPLY_CAPACITY_PORT } from '@muxai/contracts';
import type {
  AccountDrainDto,
  DistributionPreviewDto,
  PoolSharesDto,
  RoutingDecisionDto,
  RoutingPreviewDto,
  SessionPrincipal,
  SupplyAccountDto,
  SupplyAccountEconomicsDto,
  SupplyCapacityPort,
  SupplySourceHealthDto,
  SupplyUsageDto,
} from '@muxai/contracts';
import { SYNTHETIC_MODELS } from '@muxai/gateway';
import {
  startSyntheticSupplier,
  syntheticControl,
  type AccountSpec,
  type SyntheticSupplier,
} from '../../../../../tests/fixtures/synthetic-supplier/src/index.ts';
import { REDIS } from '../../../src/common/tokens.ts';
import { ReconciliationService } from '../../../src/domains/billing/ledger/reconciliation.service.ts';
import { ReservationsService } from '../../../src/domains/billing/charging/reservations.service.ts';
import { PaymentsService } from '../../../src/domains/billing/payments/payments.service.ts';
import { PricingService } from '../../../src/domains/billing/pricing/pricing.service.ts';
import { InterruptedRequestsJob } from '../../../src/domains/gateway/jobs/interrupted-requests.job.ts';
import { RequestLogService } from '../../../src/domains/gateway/request-log.service.ts';
import { ApiKeyService } from '../../../src/domains/identity/api-keys/api-key.service.ts';
import { PoliciesService } from '../../../src/domains/supply/routing/policies.service.ts';
import { CapacityReservationsService } from '../../../src/domains/supply/capacity/capacity-reservations.service.ts';
// Points DATABASE_URL at the private test database.
import { sseFrames, waitFor } from '../../gateway/harness.ts';
import {
  createUser,
  createWorkspaceWith,
  login,
  startTestApp,
  type SessionClient,
  type TestApp,
} from '../../identity/helpers.ts';
import { startAlone } from './leftovers.ts';

const DAY = 86_400_000;
/** For one served request on supply capacity, every domain included. Lower it with every saving. */
const QUERY_BUDGET = 122;
const TOKEN = 'routing-slice-control-token';
const [LARGE] = SYNTHETIC_MODELS;
const MODEL = LARGE!.id;
let supplier: SyntheticSupplier;
let t: TestApp;
let operator: SessionClient;
let apiKey: string;
let workspaceId: string;
let providerId: string;
let brokenInvariants: () => Promise<string[]>;
const at = (days: number) => new Date(Date.now() + days * DAY).toISOString();
const control = () => syntheticControl(supplier.url, TOKEN);

async function ok<R = { id: string; version: number }>(
  method: 'POST' | 'PUT' | 'PATCH' | 'GET',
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
  ({ providerId, brokenInvariants } = await startAlone(t));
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
afterEach(async () => {
  vi.restoreAllMocks();
  t.clock.reset();
  await control().faults({});
});

/** A new account that alone serves this workspace. */
async function onlySupply(
  atSupplier: Partial<AccountSpec> = {},
): Promise<{ account: string; agreementId: string; poolId: string }> {
  const active = await t.db.supplyAccount.findMany({
    where: { providerId, state: { in: ['ACTIVE', 'QUOTA_EXHAUSTED'] } },
  });
  for (const { id } of active)
    await ok('POST', `/accounts/${id}/transition`, { to: 'SUSPENDED', reason: 'not this test' });
  const { id: supplierId } = await ok('POST', '/suppliers', {
    name: `Slice ${randomUUID()}`,
    billingCurrency: 'USD',
  });
  const { id: poolId } = await ok('POST', '/pools', {
    name: `Slice ${randomUUID()}`,
    authorizedWorkspaceIds: [workspaceId],
  });
  const agreementId = await newAgreement(supplierId, true);
  const account = await newAccount(agreementId, poolId, atSupplier);
  await activate(account);
  return { account, agreementId, poolId };
}

const chat = (extra: object = {}, headers: Record<string, string> = {}) =>
  t.app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { authorization: `Bearer ${apiKey}`, ...headers },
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

async function newAccount(
  agreementId: string,
  poolId: string,
  atSupplier: Partial<AccountSpec> = {},
): Promise<string> {
  const { id } = await ok<SupplyAccountDto>('POST', '/accounts', {
    displayName: `Slice ${randomUUID()}`,
    agreementId,
    providerId,
    supplyType: 'SUBSCRIPTION_CAPACITY',
  });
  const [created] = await control().accounts({
    accounts: [{ ...atSupplier, id: id.replaceAll(/[^a-z0-9]/gi, '') }],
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
  expect(await brokenInvariants()).toEqual([]);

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
  expect(await brokenInvariants()).toEqual([]);
  expect(await t.app.get(ReconciliationService).findDifferences()).toEqual([]);
  // Nothing was delivered, so nothing was charged.
  const records = await t.db.usageRecord.findMany({ where: { requestId } });
  expect(records.every((record) => record.charged === 0n)).toBe(true);
});

it('routes by a policy, predicts it and explains it, with the real engine and prices', async () => {
  const { id: supplierId } = await ok('POST', '/suppliers', {
    name: `Slice ${randomUUID()}`,
    billingCurrency: 'USD',
  });
  const { id: poolId } = await ok('POST', '/pools', {
    name: `Slice ${randomUUID()}`,
    authorizedWorkspaceIds: [workspaceId],
  });
  const agreementId = await newAgreement(supplierId, true);
  const [used = '', fresh = ''] = [
    await newAccount(agreementId, poolId),
    await newAccount(agreementId, poolId),
  ];
  await activate(used);
  for (let i = 0; i < 3; i += 1) expect((await chat()).statusCode).toBe(200);
  await activate(fresh);

  const { id } = await ok('POST', '/routing/policies', {
    scope: 'POOL',
    scopeId: poolId,
    strategy: 'LEAST_UTILIZATION',
  });
  const reservations = () => t.db.supplyCapacityReservation.count();
  const before = await reservations();
  const request = { modelId: MODEL, workspaceId, inputTokens: 20, maxOutputTokens: 60 };
  const preview = await ok<RoutingPreviewDto>('POST', `/routing/policies/${id}/preview`, request);
  expect(preview.blockedBy).toBeNull();
  const mine = preview.proposed.candidates.filter((candidate) => candidate.poolId === poolId);
  expect(mine).toMatchObject([
    { accountId: fresh, eligible: true, skipped: null, utilizationBps: 0, remainingRequests: 100 },
    { accountId: used, eligible: true, skipped: null, utilizationBps: 300, remainingRequests: 97 },
  ]);
  expect(preview.proposed.marginGuard).toBe('applied');
  expect(await reservations()).toBe(before);

  await ok('POST', `/routing/policies/${id}/activate`);
  const served = await chat();
  expect(served.statusCode).toBe(200);
  const decision = await ok<RoutingDecisionDto>(
    'GET',
    `/routing/decisions/${String(served.headers['x-request-id'])}`,
  );
  expect(decision).toMatchObject({
    outcome: 'SERVED',
    chosen: { accountId: fresh, poolId },
    poolPolicies: expect.arrayContaining([
      expect.objectContaining({ poolId, policyId: id, strategy: 'LEAST_UTILIZATION' }),
    ]),
  });
  const health = await ok<SupplySourceHealthDto[]>('GET', `/health?poolId=${poolId}`);
  expect(health.map((source) => source.capacity?.admits)).toEqual([true, true]);
  expect(await brokenInvariants()).toEqual([]);

  // An operator suspends the account: the very next request does not reach it.
  await ok('POST', `/accounts/${fresh}/transition`, { to: 'SUSPENDED', reason: 'under review' });
  const next = await chat();
  const [attempt] = await t.db.gatewayAttempt.findMany({
    where: { requestId: String(next.headers['x-request-id']) },
  });
  expect(attempt?.supplyAccountId).toBe(used);
});

it('serves 20 duplicates of one Idempotency-Key once: one charge, one hold, one reservation', async () => {
  const { id: supplierId } = await ok('POST', '/suppliers', {
    name: `Slice ${randomUUID()}`,
    billingCurrency: 'USD',
  });
  const { id: poolId } = await ok('POST', '/pools', {
    name: `Slice ${randomUUID()}`,
    authorizedWorkspaceIds: [workspaceId],
  });
  await activate(await newAccount(await newAgreement(supplierId, true), poolId));
  const counts = async () => ({
    charges: await t.db.usageRecord.count({ where: { workspaceId } }),
    holds: await t.db.reservation.count({ where: { workspaceId } }),
    capacity: await t.db.supplyCapacityReservation.count(),
    accepted: (await control().state()).accounts.reduce((sum, a) => sum + a.accepted, 0),
  });
  const before = await counts();
  const headers = { 'idempotency-key': randomUUID() };
  const all = await Promise.all(Array.from({ length: 20 }, () => chat({}, headers)));
  all.push(await chat({}, headers));
  const served = all.filter(({ statusCode }) => statusCode === 200);
  expect(served).toHaveLength(1);
  expect(all.filter(({ statusCode }) => statusCode === 409)).toHaveLength(20);
  expect(await counts()).toEqual({
    charges: before.charges + 1,
    holds: before.holds + 1,
    capacity: before.capacity + 1,
    accepted: before.accepted + 1,
  });
  const requestId = String(served[0]?.headers['x-request-id']);
  const hold = await t.db.reservation.findUniqueOrThrow({ where: { requestId } });
  expect(hold.status).toBe('SETTLED');
  const reserved = await t.db.supplyCapacityReservation.findMany({ where: { requestId } });
  expect(reserved).toMatchObject([{ state: 'SETTLED' }]);
  const last = all.at(-1)!;
  expect(last.headers).toMatchObject({
    'x-request-id': requestId,
    'x-muxai-original-charge-nano-usd': String(hold.charged),
  });
  expect(await brokenInvariants()).toEqual([]);
  expect(await t.app.get(ReconciliationService).findDifferences()).toEqual([]);
});

it('keeps one usage figure for a request whose supplier reported none', async () => {
  let account = '';
  let consumed = 0;
  const serveFrom = async (atSupplier: Partial<AccountSpec>) => {
    ({ account } = await onlySupply(atSupplier));
    consumed = 0;
  };
  /** The attempt, the usage record and the engine's event of one request. */
  const tokensOf = async (requestId: string) => {
    const [attempt] = await t.db.gatewayAttempt.findMany({
      where: { requestId, supplyAccountId: account },
      orderBy: { sequence: 'asc' },
    });
    const [billed] = await t.db.usageAttempt.findMany({
      where: { usageRecord: { requestId }, supplyAccountId: account },
      orderBy: { position: 'asc' },
    });
    const usage = attempt?.usage as { inputTokens: number; outputTokens: number; source: string };
    expect(billed?.usage).toEqual(usage);
    const event = await t.db.supplyUsageEvent.findFirstOrThrow({
      where: { reservationId: attempt!.capacityReservationId!, kind: 'USAGE' },
    });
    expect(event).toMatchObject({
      usageSource: 'ESTIMATED',
      upperBound: false,
      inputTokens: BigInt(usage.inputTokens),
      outputTokens: BigInt(usage.outputTokens),
    });
    expect(usage.source).toBe('estimated');
    consumed += usage.inputTokens + usage.outputTokens;
    return { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens };
  };
  const expectBothReports = async () => {
    const { rows } = await ok<SupplyUsageDto>('GET', `/usage?groupBy=account&from=${at(-1)}`);
    const engine = rows.find((row) => row.key === account);
    expect(engine).toMatchObject({ usageSource: 'ESTIMATED', unknownUsageAttempts: '0' });
    expect(Number(engine!.inputTokens) + Number(engine!.outputTokens)).toBe(consumed);
    const { actual } = await ok<SupplyAccountEconomicsDto>('GET', `/accounts/${account}/economics`);
    expect(actual).toMatchObject({
      usageSource: 'ESTIMATED',
      unknownUsageAttempts: 0,
      consumedTokens: String(consumed),
    });
  };

  // An answer without usage, and a stream that ends without the usage frame.
  await serveFrom({ estimatedOnly: true });
  for (const stream of [false, true]) {
    const res = await chat({ stream });
    expect(res.statusCode, res.body).toBe(200);
    const requestId = String(res.headers['x-request-id']);
    const tokens = await tokensOf(requestId);
    expect(tokens.outputTokens).toBeGreaterThan(0);
    expect(await t.db.gatewayRequest.findUniqueOrThrow({ where: { id: requestId } })).toMatchObject(
      { ...tokens, usageSource: 'estimated' },
    );
    const record = await t.db.usageRecord.findFirstOrThrow({ where: { requestId } });
    expect(record).toMatchObject({
      inputTokens: BigInt(tokens.inputTokens),
      outputTokens: BigInt(tokens.outputTokens),
      usageSource: 'ESTIMATED',
    });
  }
  await expectBothReports();

  // Refused by the supplier: the request and the reserved input, and the customer pays nothing.
  await serveFrom({});
  await control().faults({ errorRate: 1 });
  try {
    const failed = await chat();
    expect(failed.statusCode).toBeGreaterThanOrEqual(500);
    const requestId = String(failed.headers['x-request-id']);
    const attempts = await t.db.gatewayAttempt.findMany({ where: { requestId } });
    const tokens = await tokensOf(requestId);
    expect(tokens.inputTokens).toBeGreaterThan(0);
    expect(tokens.outputTokens).toBe(0);
    consumed = tokens.inputTokens * attempts.length;
    expect(await t.db.reservation.findUniqueOrThrow({ where: { requestId } })).toMatchObject({
      charged: 0n,
    });
  } finally {
    await control().faults({});
  }
  await expectBothReports();
  expect(await brokenInvariants()).toEqual([]);
  expect(await t.app.get(ReconciliationService).findDifferences()).toEqual([]);
});

it('asks an exhausted account again right after its reset, and not before', async () => {
  const { account } = await onlySupply();
  await control().faults({ rateLimit: { scope: 'account', resetSeconds: 4 }, times: 1 });
  const resetAt = Date.now() + 4_000;
  expect((await chat()).statusCode).toBe(503);
  const state = async () => (await ok<SupplyAccountDto>('GET', `/accounts/${account}`)).state;
  expect(await state()).toBe('QUOTA_EXHAUSTED');

  const contacts = async () =>
    (await control().state()).accounts.reduce(
      (sum, a) => sum + a.accepted + a.rejectedQuota + a.rejectedConcurrency,
      0,
    );
  const before = await contacts();
  const refused = await chat();
  expect(refused.json()).toMatchObject({ error: { code: 'no_eligible_route' } });
  expect(await contacts()).toBe(before);
  const { candidates } = await ok<RoutingDecisionDto>(
    'GET',
    `/routing/decisions/${String(refused.headers['x-request-id'])}`,
  );
  expect(candidates.find(({ accountId }) => accountId === account)).toMatchObject({
    skipped: 'capacity',
  });

  // No sweep has run: the account still shows the state, and the engine lets the request pass.
  await new Promise((resolve) => setTimeout(resolve, resetAt + 1_000 - Date.now()));
  expect(await state()).toBe('QUOTA_EXHAUSTED');
  expect((await chat()).statusCode).toBe(200);
});

/** Holds the process at one call, as a suspended one would be, until `resume`. */
function stall<T extends object>(
  target: T,
  step: keyof T & string,
  when: 'before' | 'after',
  passes = 0,
) {
  const real = (target[step] as (...args: unknown[]) => Promise<unknown>).bind(target);
  let resume = () => {};
  const held = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let reached = false;
  let calls = 0;
  const wait = () => {
    reached = true;
    return held;
  };
  const spy = vi.spyOn(target as Record<string, (...args: unknown[]) => unknown>, step);
  spy.mockImplementation(async (...args) => {
    calls += 1;
    const here = calls === passes + 1;
    if (here && when === 'before') await wait();
    const result = await real(...args);
    if (here && when === 'after') await wait();
    return result;
  });
  return { reached: () => reached, resume, restore: () => spy.mockRestore() };
}

/** Everything that cleans up after a process that has been silent for hours. */
async function cleanUp(): Promise<void> {
  t.clock.advance(3 * 3_600_000);
  for (let i = 0; i < 2; i += 1) {
    await t.app.get(CapacityReservationsService).sweepExpired();
    await t.app.get(ReservationsService).sweepExpired();
    await t.app.get(InterruptedRequestsJob).run();
  }
  t.clock.reset();
}
const engine = () => t.app.get<SupplyCapacityPort>(SUPPLY_CAPACITY_PORT);
const acceptedBySupplier = async () =>
  (await control().state()).accounts.reduce((sum, a) => sum + a.accepted, 0);
const openRequest = () =>
  t.db.gatewayRequest.findFirstOrThrow({
    where: { workspaceId, status: 'PENDING' },
    orderBy: { createdAt: 'desc' },
  });
const recordOf = async (requestId: string) => ({
  request: await t.db.gatewayRequest.findUniqueOrThrow({ where: { id: requestId } }),
  hold: await t.db.reservation.findUniqueOrThrow({ where: { requestId } }),
  capacity: (
    await t.db.supplyCapacityReservation.findMany({
      where: { requestId },
      orderBy: { attempt: 'asc' },
    })
  ).map(({ state, stateReason }) => [state, stateReason]),
});
async function expectBooksInOrder(): Promise<void> {
  expect(await brokenInvariants()).toEqual([]);
  expect(await t.app.get(ReconciliationService).findDifferences()).toEqual([]);
}
const RELEASED = { status: 'RELEASED', charged: 0n };

it('marks the capacity, then the request, then sends', async () => {
  await onlySupply();
  const before = await acceptedBySupplier();
  const capacityMark = stall(engine(), 'markDispatched', 'after');
  const ownMark = stall(t.app.get(RequestLogService), 'dispatching', 'after');
  const answer = chat();
  await waitFor(capacityMark.reached);
  const { id } = await openRequest();
  const marks = async () => [
    (await t.db.supplyCapacityReservation.findFirstOrThrow({ where: { requestId: id } }))
      .dispatchedAt !== null,
    (await t.db.gatewayRequest.findUniqueOrThrow({ where: { id } })).dispatchedAt !== null,
    (await acceptedBySupplier()) > before,
  ];
  expect(await marks()).toEqual([true, false, false]);
  capacityMark.resume();
  await waitFor(ownMark.reached);
  expect(await marks()).toEqual([true, true, false]);
  ownMark.resume();
  expect((await answer).statusCode).toBe(200);
  expect(await marks()).toEqual([true, true, true]);
  capacityMark.restore();
  ownMark.restore();
});

it.each([
  ['before its capacity hold', 'reserve', 'before', []],
  ['before the capacity mark', 'markDispatched', 'before', ['RELEASED']],
  // The engine cannot know that nothing was sent, and stays on the safe side.
  ['between the two marks', 'markDispatched', 'after', ['RECONCILE']],
] as const)(
  'a process that stops %s has sent nothing, and never will',
  async (_name, step, when, capacity) => {
    await onlySupply();
    const before = await acceptedBySupplier();
    const at = stall(engine(), step, when);
    const headers = { 'idempotency-key': randomUUID() };
    const first = chat({}, headers);
    await waitFor(at.reached);
    const { id } = await openRequest();
    await cleanUp();
    const left = await recordOf(id);
    expect(left.request).toMatchObject({ status: 'FAILED', errorCode: 'abandoned' });
    expect(left.hold).toMatchObject({ ...RELEASED, statusReason: 'UNDISPATCHED' });
    expect(left.capacity.map(([state]) => state)).toEqual(capacity);

    // It was only suspended. The customer's hold is gone, so nothing may be sent any more.
    at.resume();
    expect((await first).statusCode).toBeGreaterThanOrEqual(500);
    at.restore();
    expect(await acceptedBySupplier()).toBe(before);
    const after = await recordOf(id);
    expect(after.request).toMatchObject({ status: 'FAILED', settlement: 'RELEASED' });
    expect(after.hold).toMatchObject(RELEASED);
    // Nothing was done and nothing is held, so the key may be used again.
    expect((await chat({}, headers)).statusCode).toBe(200);
    await expectBooksInOrder();
  },
);

it('a request claimed as undispatched stops before the call and frees its capacity', async () => {
  await onlySupply();
  const before = await acceptedBySupplier();
  const log = t.app.get(RequestLogService);
  const at = stall(log, 'dispatching', 'before');
  const answer = chat();
  await waitFor(at.reached);
  const { id } = await openRequest();
  expect([...(await log.claimUndispatched([id]))]).toEqual([id]);
  at.resume();
  expect((await answer).statusCode).toBeGreaterThanOrEqual(500);
  at.restore();
  expect(await acceptedBySupplier()).toBe(before);
  const after = await recordOf(id);
  expect(after.hold).toMatchObject(RELEASED);
  expect(after.capacity).toEqual([['RELEASED', 'NOT_REACHED']]);
  await expectBooksInOrder();
});

it('a process that stops after both marks keeps the hold, and may still finish', async () => {
  await onlySupply();
  const at = stall(t.app.get(RequestLogService), 'dispatching', 'after');
  const headers = { 'idempotency-key': randomUUID() };
  const first = chat({}, headers);
  await waitFor(at.reached);
  const { id } = await openRequest();
  await cleanUp();
  const left = await recordOf(id);
  expect(left.request).toMatchObject({ status: 'INTERRUPTED', settlement: 'UNKNOWN' });
  expect(left.hold.status).toBe('RECONCILE');
  expect(left.capacity.map(([state]) => state)).toEqual(['RECONCILE']);
  expect((await chat({}, headers)).statusCode).toBe(409);

  at.resume();
  expect((await first).statusCode).toBe(200);
  at.restore();
  const after = await recordOf(id);
  expect(after.request).toMatchObject({ status: 'COMPLETED', settlement: 'SETTLED' });
  expect(after.hold.status).toBe('SETTLED');
  await expectBooksInOrder();
});

it('a process that stops between two attempts does not make the second one', async () => {
  const { agreementId, poolId } = await onlySupply();
  await activate(await newAccount(agreementId, poolId));
  const before = await acceptedBySupplier();
  await control().faults({ serverError: 500, times: 1 });
  const at = stall(engine(), 'reserve', 'before', 1);
  const first = chat();
  await waitFor(at.reached);
  const { id } = await openRequest();
  await cleanUp();
  expect((await recordOf(id)).request.status).toBe('INTERRUPTED');
  at.resume();
  expect((await first).statusCode).toBeGreaterThanOrEqual(500);
  at.restore();
  expect(await acceptedBySupplier()).toBe(before);
  expect(await t.db.gatewayAttempt.count({ where: { requestId: id } })).toBe(1);
  await expectBooksInOrder();
});

/** More than the pool has connections: a holder of a lock that needs a second one would wait for ever. */
const CROWD = 30;

it('answers every one of many activations of the same draft at once', async () => {
  const { poolId } = await onlySupply();
  const { id } = await ok('POST', '/routing/policies', {
    scope: 'POOL',
    scopeId: poolId,
    strategy: 'PRIORITY',
  });
  const path = `/api/admin/supply/routing/policies/${id}/activate`;
  const answers = await Promise.all(
    Array.from({ length: CROWD }, () => operator.request('POST', path)),
  );
  const refused = answers.filter((res) => res.statusCode !== 200);
  expect(refused).toHaveLength(CROWD - 1);
  for (const res of refused)
    expect(res.json(), res.body).toMatchObject({
      error: { code: 'SUPPLY_ACTION_REFUSED', details: { reason: { code: 'POLICY_STATUS' } } },
    });
});

it('checks a draft again that was edited while it was being activated', async () => {
  const { poolId } = await onlySupply();
  const { id } = await ok('POST', '/routing/policies', {
    scope: 'POOL',
    scopeId: poolId,
    strategy: 'PRIORITY',
  });
  const service = t.app.get(PoliciesService);
  const at = stall(service, 'activationProblem', 'after');
  const activation = operator.request('POST', `/api/admin/supply/routing/policies/${id}/activate`);
  await waitFor(at.reached);
  await ok('PATCH', `/routing/policies/${id}`, { strategy: 'ROUND_ROBIN' });
  const checks = vi.mocked(service.activationProblem).mock.calls;
  at.resume();
  const res = await activation;
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json()).toMatchObject({ data: { status: 'ACTIVE', strategy: 'ROUND_ROBIN' } });
  expect(checks.map(([policy]) => policy.strategy)).toEqual(['PRIORITY', 'ROUND_ROBIN']);
});

it('answers every one of many moves of the same provider at once', async () => {
  const provider = await t.db.gatewayProvider.create({
    data: {
      kind: 'openai_compatible',
      name: `Moving ${randomUUID()}`,
      baseUrl: 'http://127.0.0.1:4110/v1',
    },
  });
  const path = `/api/admin/providers/${provider.id}`;
  const answers = await Promise.all(
    Array.from({ length: CROWD }, (_, i) =>
      operator.request('PATCH', path, { baseUrl: `http://127.0.0.1:${20_000 + i}/v1` }),
    ),
  );
  expect(answers.filter((res) => res.statusCode !== 200).map((res) => res.body)).toEqual([]);
});

it('serves from purchased capacity on a single database connection', async () => {
  const shared = { t, operator };
  t = await startTestApp({
    singleConnection: true,
    env: { SYNTHETIC_SUPPLIER_URL: supplier.url },
  });
  try {
    operator = await login(t, await createUser(t, { isPlatformOperator: true }));
    const { poolId } = await onlySupply();
    const { id } = await ok('POST', '/routing/policies', {
      scope: 'POOL',
      scopeId: poolId,
      strategy: 'PRIORITY',
    });
    await ok('POST', `/routing/policies/${id}/activate`);
    // An address that accounts have keys for: the check inside the transaction finds them.
    const move = await operator.request('PATCH', `/api/admin/providers/${providerId}`, {
      baseUrl: 'http://127.0.0.1:4110/v1',
    });
    expect(move.statusCode, move.body).toBe(409);
    for (const stream of [false, true]) {
      const key = { 'idempotency-key': randomUUID() };
      const answers = await Promise.all([1, 2, 3].map(() => chat({ stream }, key)));
      expect(answers.map((res) => res.statusCode).sort()).toEqual([200, 409, 409]);
    }
    await expectBooksInOrder();
  } finally {
    await t.app.close();
    ({ t, operator } = shared);
  }
});

it('tries a pool policy with the first model the pool serves, and names it', async () => {
  const { account, poolId } = await onlySupply();
  const { id } = await ok('POST', '/routing/policies', {
    scope: 'POOL',
    scopeId: poolId,
    strategy: 'PRIORITY',
  });
  const preview = (extra: object = {}) =>
    operator.request('POST', `/api/admin/supply/routing/policies/${id}/preview`, {
      workspaceId,
      ...extra,
    });
  const modelOf = async (extra?: object) => {
    const res = await preview(extra);
    expect(res.statusCode, res.body).toBe(200);
    return res.json<{ data: RoutingPreviewDto }>().data.modelId;
  };
  const ids = SYNTHETIC_MODELS.map((model) => model.id).sort();
  expect(await modelOf()).toBe(ids[0]);
  expect(await modelOf({ modelId: ids[1] })).toBe(ids[1]);
  const change = await operator.request('PATCH', `/api/admin/supply/accounts/${account}`, {
    supportedModelIds: [ids[1]],
  });
  expect(change.statusCode, change.body).toBe(200);
  expect(await modelOf()).toBe(ids[1]);

  await ok('POST', `/accounts/${account}/routing`, { enabled: false });
  const none = await preview();
  expect(none.statusCode).toBe(409);
  expect(none.json()).toMatchObject({
    error: {
      code: 'SUPPLY_ACTION_REFUSED',
      details: { action: 'preview', reason: { code: 'POOL_SERVES_NO_MODEL' } },
    },
  });
});

/** Every row of every table and every Redis key of this suite with its value. */
async function everything(): Promise<Record<string, unknown>> {
  const all: Record<string, unknown> = {};
  const tables = await t.db.$queryRaw<{ name: string }[]>`
    SELECT quote_ident(table_schema) || '.' || quote_ident(table_name) AS name
      FROM information_schema.tables
     WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')`;
  expect(tables.length).toBeGreaterThan(50);
  for (const { name } of tables) {
    // The heartbeat of the queue library: one row per running process, written by its own clock.
    if (name === 'pgboss.instance') continue;
    const [row] = await t.db.$queryRawUnsafe<{ rows: number; hash: string }[]>(
      `SELECT count(*)::int AS rows, md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS hash FROM ${name} x`,
    );
    all[name] = row;
  }
  const redis = t.app.get<Redis>(REDIS);
  const prefix = t.env.REDIS_KEY_PREFIX;
  for (const full of (await redis.keys(`${prefix}*`)).sort()) {
    const key = full.slice(prefix.length);
    const type = await redis.type(key);
    if (type === 'string') all[full] = await redis.get(key);
    else if (type === 'hash') all[full] = await redis.hgetall(key);
    else if (type === 'zset') all[full] = await redis.zrange(key, 0, -1, 'WITHSCORES');
    else if (type === 'set') all[full] = (await redis.smembers(key)).sort();
    else throw new Error(`a key of type ${type}: extend this test`);
  }
  return all;
}

it('predicts a hundred requests without a trace, then the pool shows what they did', async () => {
  const { account: a, agreementId, poolId } = await onlySupply();
  const [b, c] = [await newAccount(agreementId, poolId), await newAccount(agreementId, poolId)];
  for (const id of [b, c]) await activate(id);
  for (const [id, weight] of [
    [a, 50],
    [b, 30],
    [c, 20],
  ] as const)
    await ok('PUT', `/pools/${poolId}/members/${id}`, { weight });
  const { id: policyId } = await ok('POST', '/routing/policies', {
    scope: 'POOL',
    scopeId: poolId,
    strategy: 'WEIGHTED',
  });
  await ok('POST', `/routing/policies/${policyId}/activate`);
  for (let i = 0; i < 3; i += 1) expect((await chat()).statusCode).toBe(200);

  const accepted = async () =>
    (await control().state()).accounts.reduce((sum, account) => sum + account.accepted, 0);
  const [before, sent] = [await everything(), await accepted()];
  expect(Object.keys(before).some((key) => key.includes('gw:rr:'))).toBe(true);
  const plan = await ok<DistributionPreviewDto>('POST', '/routing/preview-distribution', {
    modelId: MODEL,
    workspaceId,
    requests: 20,
    inputTokens: 20,
    maxOutputTokens: 60,
  });
  expect(await everything()).toEqual(before);
  expect(await accepted()).toBe(sent);

  const predicted = new Map(
    plan.rows.filter((row) => row.poolId === poolId).map((row) => [row.accountId, row.requests]),
  );
  expect(Object.fromEntries(predicted)).toEqual({ [a]: 10, [b]: 6, [c]: 4 });
  // Accounts of the other suites and tests are listed too, each with its reason.
  expect(plan.rows.every((row) => row.requests > 0 || row.excluded !== null)).toBe(true);
  for (let i = 0; i < 17; i += 1) expect((await chat()).statusCode).toBe(200);

  // Two whole cycles of ten: exactly the weights. Tolerance 0 one after another.
  const shares = await ok<PoolSharesDto>('GET', `/routing/pools/${poolId}/shares?hours=24`);
  expect(shares).toMatchObject({
    observedRequests: 20,
    policy: { policyId, strategy: 'WEIGHTED' },
  });
  expect(shares.changedAt).not.toBeNull();
  expect(shares.rows).toMatchObject([
    { accountId: a, configuredShareBps: 5_000, observedShareBps: 5_000, deviationBps: 0 },
    { accountId: b, configuredShareBps: 3_000, observedShareBps: 3_000, deviationBps: 0 },
    { accountId: c, configuredShareBps: 2_000, observedShareBps: 2_000, deviationBps: 0 },
  ]);
  expect(shares.rows.every((row) => row.viaFailover === 0)).toBe(true);
  expect(
    (await operator.request('GET', '/api/admin/supply/routing/pools/none/shares')).statusCode,
  ).toBe(404);

  // Weight zero: no turn of its own, not switched off, and there when the others cannot.
  await ok('PUT', `/pools/${poolId}/members/${c}`, { weight: 0 });
  const servedByC = () =>
    t.db.gatewayAttempt.count({ where: { supplyAccountId: c, result: 'success' } });
  for (let i = 0; i < 10; i += 1) expect((await chat()).statusCode).toBe(200);
  expect(await servedByC()).toBe(4);
  const after = await ok<PoolSharesDto>('GET', `/routing/pools/${poolId}/shares?hours=24`);
  expect(after.rows.find((row) => row.accountId === c)).toMatchObject({
    receiving: true,
    weight: 0,
    configuredShareBps: 0,
  });
  for (const id of [a, b]) await ok('POST', `/accounts/${id}/routing`, { enabled: false });
  expect((await chat()).statusCode).toBe(200);
  expect(await servedByC()).toBe(5);
});

it('pauses an account at once and lets its request in flight finish and settle', async () => {
  const { account, agreementId, poolId } = await onlySupply();
  const drain = async () =>
    (await ok<AccountDrainDto[]>('GET', `/routing/drain?accountId=${account}`))[0];
  expect(await drain()).toMatchObject({ selectable: true, inFlight: 0, drained: false });

  await control().faults({ latencyMs: { min: 2_000, max: 2_000 } });
  const running = chat();
  await waitFor(async () => (await drain())?.inFlight === 1);
  await ok('POST', `/accounts/${account}/routing`, { enabled: false });
  expect(await drain()).toMatchObject({
    selectable: false,
    stoppedBy: ['ROUTING_DISABLED'],
    inFlight: 1,
    drained: false,
  });
  expect((await chat()).json()).toMatchObject({ error: { code: 'no_eligible_route' } });

  const finished = await running;
  expect(finished.statusCode).toBe(200);
  const requestId = String(finished.headers['x-request-id']);
  await waitFor(async () => (await drain())?.inFlight === 0);
  expect(await drain()).toMatchObject({ selectable: false, drained: true });
  expect(await t.db.supplyCapacityReservation.findMany({ where: { requestId } })).toMatchObject([
    { accountId: account, state: 'SETTLED' },
  ]);
  expect(await t.db.usageRecord.count({ where: { requestId } })).toBe(1);

  await control().faults({});
  await ok('POST', `/accounts/${account}/routing`, { enabled: true });
  expect(await drain()).toMatchObject({ selectable: true, stoppedBy: [] });
  expect((await chat()).statusCode).toBe(200);
  // An account that is only added serves nothing and is not a drained one of the pool's past.
  const added = await newAccount(agreementId, poolId);
  expect(await ok('GET', `/routing/drain?accountId=${added}`)).toMatchObject([
    { selectable: false, stoppedBy: expect.arrayContaining(['ROUTING_DISABLED']) },
  ]);
});

it.each([
  ['before its hold', 'reserve', 'before', { inFlight: 0, drained: true }],
  ['between its hold and its mark', 'markDispatched', 'before', { inFlight: 1, drained: false }],
] as const)(
  'a member switched off while a request is %s is not used, and the drain page is right',
  async (_name, step, when, during) => {
    const { account: a, agreementId, poolId } = await onlySupply();
    const drain = () => ok<AccountDrainDto[]>('GET', `/routing/drain?accountId=${a}`);
    for (const next of [false, true]) {
      if (next) {
        // Now with another account, which the request then goes to.
        await ok('PUT', `/pools/${poolId}/members/${a}`, { weight: 100, enabled: true });
        await activate(await newAccount(agreementId, poolId));
        const { id } = await ok('POST', '/routing/policies', {
          scope: 'POOL',
          scopeId: poolId,
          strategy: 'WEIGHTED',
        });
        await ok('POST', `/routing/policies/${id}/activate`);
      }
      const before = await acceptedBySupplier();
      const at = stall(engine(), step, when);
      const answer = chat();
      await waitFor(at.reached);
      const { id } = await openRequest();
      await ok('PUT', `/pools/${poolId}/members/${a}`, { enabled: false });
      expect(await drain()).toMatchObject([
        { selectable: false, stoppedBy: ['NO_ACTIVE_POOL'], ...during },
      ]);
      at.resume();
      const res = await answer;
      at.restore();

      expect(res.statusCode, res.body).toBe(next ? 200 : 503);
      if (!next) expect(res.json()).toMatchObject({ error: { code: 'no_eligible_route' } });
      expect((await acceptedBySupplier()) - before).toBe(next ? 1 : 0);
      const attempts = await t.db.gatewayAttempt.findMany({
        where: { requestId: id },
        orderBy: { sequence: 'asc' },
      });
      expect(attempts.filter(({ supplyAccountId }) => supplyAccountId === a)).toMatchObject([
        { reachedProvider: false },
      ]);
      expect(attempts.filter(({ reachedProvider }) => reachedProvider)).toHaveLength(next ? 1 : 0);
      const { hold, capacity } = await recordOf(id);
      if (next) expect(hold!.charged).toBeGreaterThan(0n);
      else expect(hold).toMatchObject(RELEASED);
      expect(capacity.map(([state]) => state)).toEqual(
        next ? ['RELEASED', 'SETTLED'] : ['RELEASED'],
      );
      expect(await t.db.usageRecord.count({ where: { requestId: id } })).toBe(next ? 1 : 0);
      const decision = JSON.stringify(
        await ok<RoutingDecisionDto>('GET', `/routing/decisions/${id}`),
      );
      expect(decision).toContain('pool_closed');
      expect(decision).not.toContain('reservation_expired');
      expect(await drain()).toMatchObject([{ inFlight: 0, drained: true }]);
    }
    await expectBooksInOrder();
  },
);

it('gives a second key of an account neither quota, nor a turn, nor another account', async () => {
  const { account, agreementId, poolId } = await onlySupply();
  for (let i = 0; i < 2; i += 1) expect((await chat()).statusCode).toBe(200);
  const used = async () =>
    (await t.app.get<SupplyCapacityPort>(SUPPLY_CAPACITY_PORT).availability([account])).get(account)
      ?.windows;
  expect(await used()).toMatchObject([{ consumed: 2n }]);
  // The supplier replaces the key: the same account, with what it has already used.
  const supplierId = account.replaceAll(/[^a-z0-9]/gi, '');
  const [again] = await control().accounts({ accounts: [{ id: supplierId }] });
  await ok('PUT', `/accounts/${account}/credential`, {
    credential: { kind: 'API_KEY', fields: { apiKey: again!.apiKey } },
  });
  expect(await used()).toMatchObject([{ consumed: 2n }]);

  // Entered as if it were another account, it gets no traffic of its own.
  const { id: twin } = await ok<SupplyAccountDto>('POST', '/accounts', {
    displayName: `Twin ${randomUUID()}`,
    agreementId,
    providerId,
    supplyType: 'SUBSCRIPTION_CAPACITY',
  });
  await operator.request('PUT', `/api/admin/supply/accounts/${twin}/credential`, {
    credential: { kind: 'API_KEY', fields: { apiKey: again!.apiKey } },
  });
  await operator.request('PUT', `/api/admin/supply/pools/${poolId}/members/${twin}`, { weight: 1 });
  const enabled = await operator.request('POST', `/api/admin/supply/accounts/${twin}/routing`, {
    enabled: true,
  });
  expect(enabled.statusCode).toBeGreaterThanOrEqual(400);
  for (let i = 0; i < 3; i += 1) await chat();
  expect(await t.db.gatewayAttempt.count({ where: { supplyAccountId: twin } })).toBe(0);
});

it('keeps the number of queries of a request within its budget, whatever the pool size', async () => {
  const { agreementId, poolId } = await onlySupply();
  let count = 0;
  const query = Client.prototype.query;
  const spy = vi.spyOn(Client.prototype, 'query').mockImplementation(function (
    this: Client,
    ...args: unknown[]
  ) {
    count += 1;
    return Reflect.apply(query, this, args) as never;
  });
  const queriesOfOne = async () => {
    expect((await chat()).statusCode).toBe(200); // warm: sessions, prices, the model
    await new Promise((resolve) => setTimeout(resolve, 200));
    count = 0;
    expect((await chat()).statusCode).toBe(200);
    return count;
  };
  const one = await queriesOfOne();
  spy.mockClear();
  for (let i = 0; i < 3; i += 1) await activate(await newAccount(agreementId, poolId));
  const four = await queriesOfOne();
  if (process.env.QUERY_BUDGET_PRINT) process.stdout.write(`queries: ${one} and ${four}\n`);
  expect(one).toBeLessThanOrEqual(QUERY_BUDGET);
  // Accounts are read, rated and checked together, not one by one.
  expect(four).toBeLessThanOrEqual(one + 2);
});
