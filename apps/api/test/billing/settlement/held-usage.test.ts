// Credit held for a request of unknown outcome is visible on that request until it is resolved.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  emptyUsage,
  usageRecordDtoSchema,
  type AdminPlanDto,
  type BillingOverviewDto,
  type BudgetsDto,
  type NormalizedUsage,
  type ReconciliationHoldDto,
  type ResolvedDto,
  type SessionPrincipal,
  type SubscriptionCheckoutDto,
  type UsageRecordDto,
} from '@muxai/contracts';
import {
  attempt,
  authorizeInput,
  balance,
  call,
  cents,
  expectReconciled,
  fund,
  id,
  legs,
  operator,
  pricedModel,
  providerUsage,
  session,
  startHarness,
  usd,
  USD,
  type Harness,
} from '../harness.ts';

let h: Harness;
let modelId: string;
let ws: string;
let user: string;
beforeAll(async () => {
  h = await startHarness();
  modelId = await pricedModel(h);
});
beforeEach(async () => {
  ws = id('ws');
  user = id('user');
  await fund(h, ws, 1_000);
});
afterAll(async () => {
  await expectReconciled(h);
  await h.close();
});

const member = (userId = user, workspaceId = ws) =>
  session(workspaceId, { userId, role: 'MEMBER' });

/** The request reached a provider, which then went silent. */
async function timeOut(funding: 'wallet' | 'subscription' = 'wallet') {
  const input = authorizeInput(ws, modelId, cents(300), { funding, principal: member() });
  const { reservationId } = await h.billing.authorize(input);
  const settlement = await h.billing.settle({
    reservationId,
    usage: emptyUsage('unknown'),
    outcome: 'failed',
    attempts: [attempt({ result: 'timeout', usage: null })],
  });
  expect(settlement.reconciliation).toBe('pending');
  return { reservationId, requestId: input.requestId };
}
const usageOf = async (principal: SessionPrincipal) => {
  const { data } = await call<UsageRecordDto[]>(h, principal, 'GET', '/api/billing/usage');
  for (const row of data) usageRecordDtoSchema.strict().parse(row);
  return data;
};
const csvOf = async () =>
  (await call(h, session(ws), 'GET', '/api/billing/exports/usage')).body
    .replace(/^\uFEFF/, '')
    .trim()
    .split(/\r?\n/)
    .map((line) => line.split(','));
const resolve = (reservationId: string, decision: object) =>
  call<ResolvedDto>(
    h,
    operator,
    'POST',
    `/api/admin/billing/reconciliation/holds/${reservationId}/resolve`,
    { reason: 'provider console', supplierCost: null, ...decision },
  );
const stated: NormalizedUsage = providerUsage({ outputTokens: cents(200) });
const settle = {
  action: 'settle',
  supplierCost: '1',
  usage: {
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: stated.outputTokens,
    images: 0,
    audioSeconds: 0,
    videoSeconds: 0,
    requests: 1,
  },
};

describe('credit held for a request', () => {
  it('is shown on the request, to those who may see the request', async () => {
    const { reservationId, requestId } = await timeOut();
    const reservation = await h.prisma.reservation.findUniqueOrThrow({
      where: { id: reservationId },
    });
    const held = {
      requestId,
      outcome: 'failed',
      charged: '0.000000000',
      hold: {
        amount: '3.000000000',
        reason: 'outcome_unknown',
        since: reservation.createdAt.toISOString(),
      },
    };
    expect(await usageOf(session(ws))).toMatchObject([held]);
    expect(await usageOf(member())).toMatchObject([held]);
    expect(await balance(h, ws)).toEqual({ available: 7n * USD, reserved: 3n * USD });
    expect(await usageOf(member(id('colleague')))).toEqual([]);
    const stranger = id('ws');
    expect(await usageOf(member(user, stranger))).toEqual([]);
    expect(await usageOf(session(stranger))).toEqual([]);

    const [header = [], row = []] = await csvOf();
    expect(row[header.indexOf('held_usd')]).toBe('3.000000000');
    expect(row[header.indexOf('held_reason')]).toBe('outcome_unknown');

    // The operator sees the same request with the internal reason.
    const queue = await call<ReconciliationHoldDto[]>(
      h,
      operator,
      'GET',
      '/api/admin/billing/reconciliation/holds?limit=100',
    );
    expect(queue.data.find((r) => r.reservationId === reservationId)).toMatchObject({
      requestId,
      held: '3.000000000',
      reason: 'SUPPLIER_COST_UNKNOWN,PROVIDER_OUTCOME_UNKNOWN',
    });
  });

  it('names an answer without usage differently, and no normal request', async () => {
    const auth = await h.billing.authorize(authorizeInput(ws, modelId, cents(300)));
    await h.billing.settle({
      reservationId: auth.reservationId,
      usage: emptyUsage('unknown'),
      outcome: 'completed',
      attempts: [attempt({ usage: emptyUsage('unknown') })],
    });
    expect((await usageOf(session(ws)))[0]?.hold?.reason).toBe('usage_unknown');
    const normal = await h.billing.authorize(authorizeInput(ws, modelId, cents(200)));
    await h.billing.settle({
      reservationId: normal.reservationId,
      usage: stated,
      outcome: 'completed',
      attempts: [attempt({ usage: stated })],
    });
    expect((await usageOf(session(ws)))[0]).toMatchObject({ charged: '2.000000000', hold: null });
    const [header = [], row = []] = await csvOf();
    expect(row[header.indexOf('held_usd')]).toBe('');
  });

  it('disappears when an operator releases it, once', async () => {
    const { reservationId, requestId } = await timeOut();
    const twice = await Promise.all([
      resolve(reservationId, { action: 'release' }),
      resolve(reservationId, { action: 'release' }),
    ]);
    expect(twice.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await usageOf(member())).toMatchObject([
      { requestId, charged: '0.000000000', hold: null },
    ]);
    expect(await balance(h, ws)).toEqual({ available: 10n * USD, reserved: 0n });
    await expectReconciled(h);
  });

  it('becomes the final charge when an operator charges it, once', async () => {
    const { reservationId, requestId } = await timeOut();
    const twice = await Promise.all([
      resolve(reservationId, settle),
      resolve(reservationId, settle),
    ]);
    expect(twice.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await resolve(reservationId, { action: 'release' })).code).toBe('ALREADY_RESOLVED');
    expect(await usageOf(member())).toMatchObject([
      { requestId, charged: '2.000000000', hold: null },
    ]);
    expect(await balance(h, ws)).toEqual({ available: 8n * USD, reserved: 0n });
    const posted = await legs(h, { relatedRequestId: requestId });
    expect(posted.map((t) => t.type)).toEqual(['RESERVE', 'SETTLE']);
    await expectReconciled(h);
  });

  it('agrees with the reserved part of the budget', async () => {
    const put = await call<BudgetsDto>(
      h,
      session(ws),
      'PUT',
      `/api/billing/budgets/members/${user}`,
      { limit: '5', period: 'NONE' },
    );
    expect(put.status, put.body).toBe(200);
    const { reservationId } = await timeOut();
    const budget = async () =>
      (await call<BillingOverviewDto>(h, member(), 'GET', '/api/billing/overview')).data.budget;
    expect((await budget())?.reserved).toBe((await usageOf(member()))[0]?.hold?.amount);
    await resolve(reservationId, { action: 'release' });
    expect((await budget())?.reserved).toBe('0.000000000');
  });

  it('works the same on a seat allowance, without touching the wallet', async () => {
    const plan = await call<AdminPlanDto>(h, operator, 'POST', '/api/admin/plans', {
      name: 'Held plan',
      description: '',
      monthlyPrice: '12',
      annualPrice: null,
      seatCount: 1,
      allowancePerSeat: '5',
      allowedModels: [modelId],
      tools: [],
      rateLimits: [],
      renewalRule: 'MANUAL',
      apiCreditGrant: usd('0'),
    });
    const { data } = await call<SubscriptionCheckoutDto>(
      h,
      session(ws),
      'POST',
      '/api/subscriptions',
      { planId: plan.data.id, interval: 'MONTHLY' },
    );
    await h.payments.submit(session(ws), data.payment.id, id('ref'));
    await h.payments.approve(operator, data.payment.id);
    const active = await h.subscriptions.get(session(ws), data.subscription.id);
    await h.subscriptions.assignSeat(session(ws), active.id, active.seats[0]?.id ?? '', user);
    const allowance = async () =>
      (await call<BillingOverviewDto>(h, member(), 'GET', '/api/billing/overview')).data.allowance;

    const released = await timeOut('subscription');
    expect(await usageOf(member())).toMatchObject([
      { funding: 'subscription', hold: { amount: '3.000000000', reason: 'outcome_unknown' } },
    ]);
    expect(await allowance()).toMatchObject({ reserved: '3.000000000', consumed: '0.000000000' });
    await resolve(released.reservationId, { action: 'release' });
    expect(await allowance()).toMatchObject({ reserved: '0.000000000', consumed: '0.000000000' });

    const charged = await timeOut('subscription');
    await resolve(charged.reservationId, settle);
    expect((await usageOf(member()))[0]).toMatchObject({ charged: '2.000000000', hold: null });
    expect(await allowance()).toMatchObject({ reserved: '0.000000000', consumed: '2.000000000' });
    expect(await balance(h, ws)).toEqual({ available: 10n * USD, reserved: 0n });
  });
});
