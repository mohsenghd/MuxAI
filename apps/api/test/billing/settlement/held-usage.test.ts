// Credit held for a request of unknown outcome is visible on that request until it is resolved.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  creditHoldsDtoSchema,
  emptyUsage,
  usageRecordDtoSchema,
  type AdminPlanDto,
  type BillingOverviewDto,
  type BudgetsDto,
  type CreditHoldsDto,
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
import { BILLING_JOBS } from '../../../src/domains/billing/jobs/billing-jobs.ts';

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
    expect((await usageOf(session(ws)))[0]).toMatchObject({
      charged: '2.000000000',
      hold: null,
      reviewed: false,
    });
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
      { requestId, charged: '0.000000000', hold: null, reviewed: true },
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
      { requestId, outcome: 'failed', charged: '2.000000000', hold: null, reviewed: true },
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
    const { data: list } = await call<CreditHoldsDto>(h, member(), 'GET', '/api/billing/holds');
    expect(list).toMatchObject({
      walletHeld: '0.000000000',
      allowanceHeld: '3.000000000',
      holds: [{ id: released.reservationId, funding: 'subscription' }],
    });
    await resolve(released.reservationId, { action: 'release' });
    expect(await allowance()).toMatchObject({ reserved: '0.000000000', consumed: '0.000000000' });

    const charged = await timeOut('subscription');
    await resolve(charged.reservationId, settle);
    expect((await usageOf(member()))[0]).toMatchObject({ charged: '2.000000000', hold: null });
    expect(await allowance()).toMatchObject({ reserved: '0.000000000', consumed: '2.000000000' });
    expect(await balance(h, ws)).toEqual({ available: 10n * USD, reserved: 0n });
  });
});

describe('GET /api/billing/holds', () => {
  const holdsOf = async (principal: SessionPrincipal) => {
    const { status, data, body } = await call<CreditHoldsDto>(
      h,
      principal,
      'GET',
      '/api/billing/holds',
    );
    expect(status, body).toBe(200);
    creditHoldsDtoSchema.strict().parse(data);
    expect(body).not.toMatch(/supplier|provider|route|reconcil|EXPIRED|UNKNOWN/);
    return data;
  };
  const start = (userId: string, usdCents: number) =>
    h.billing.authorize(
      authorizeInput(ws, modelId, cents(usdCents), { principal: member(userId) }),
    );
  /** The process died: the hold expires and the worker sets it aside. */
  const interrupt = async (userId: string, usdCents: number) => {
    const { reservationId } = await start(userId, usdCents);
    await h.prisma.reservation.update({
      where: { id: reservationId },
      data: { expiresAt: new Date(Date.now() - 1_000) },
    });
    await h.runJob(BILLING_JOBS.sweepReservations);
    return reservationId;
  };

  it('lists both kinds, to those who may see the request', async () => {
    const timedOut = await timeOut();
    const colleague = id('colleague');
    const lost = await interrupt(colleague, 100);
    const running = await start(user, 50);

    const [record] = await usageOf(member());
    const own = {
      id: timedOut.reservationId,
      requestId: timedOut.requestId,
      modelId,
      amount: '3.000000000',
      funding: 'wallet',
      reason: 'outcome_unknown',
      usageRecordId: record?.id,
      since: record?.hold?.since,
    };
    const all = await holdsOf(session(ws));
    expect(all.holds).toHaveLength(2);
    expect(all.holds.find((r) => r.id === timedOut.reservationId)).toEqual(own);
    expect(all.holds.find((r) => r.id === lost)).toMatchObject({
      amount: '1.000000000',
      reason: 'interrupted',
      usageRecordId: null,
    });
    expect(all).toMatchObject({
      walletHeld: '4.000000000',
      allowanceHeld: '0.000000000',
      truncated: false,
    });
    // The rest of the reserved balance is the request still running.
    expect(await balance(h, ws)).toMatchObject({ reserved: (45n * USD) / 10n });

    expect(await holdsOf(member())).toMatchObject({ walletHeld: '3.000000000', holds: [own] });
    expect((await holdsOf(member(colleague))).holds.map((r) => r.id)).toEqual([lost]);
    const stranger = id('ws');
    const nothing = {
      walletHeld: '0.000000000',
      allowanceHeld: '0.000000000',
      holds: [],
      truncated: false,
    };
    expect(await holdsOf(session(stranger))).toEqual(nothing);
    expect(await holdsOf(member(user, stranger))).toEqual(nothing);

    await h.billing.release(running.reservationId, 'test');
  });

  it('is for sessions, not for API keys', async () => {
    const response = await h.app.inject({
      method: 'GET',
      url: '/api/billing/holds',
      headers: { authorization: 'Bearer not-a-session' },
    });
    expect(response.statusCode).toBe(401);
  });

  it('loses a hold when it is resolved, and the reserved balance drops by its amount', async () => {
    const charged = await interrupt(user, 300);
    const released = await interrupt(user, 100);
    expect(await balance(h, ws)).toEqual({ available: 6n * USD, reserved: 4n * USD });
    expect((await resolve(charged, settle)).status).toBe(200);
    expect((await holdsOf(member())).holds.map((r) => r.id)).toEqual([released]);
    expect(await balance(h, ws)).toEqual({ available: 7n * USD, reserved: USD });
    // Now the request has a usage record, with its final charge.
    expect(await usageOf(member())).toMatchObject([{ charged: '2.000000000', hold: null }]);
    expect((await resolve(released, { action: 'release' })).status).toBe(200);
    expect(await holdsOf(session(ws))).toMatchObject({ walletHeld: '0.000000000', holds: [] });
    expect(await balance(h, ws)).toEqual({ available: 8n * USD, reserved: 0n });
    await expectReconciled(h);
  });

  it('caps the list but not the totals', async () => {
    const { reservationId } = await timeOut();
    const { estimate, ...row } = await h.prisma.reservation.findUniqueOrThrow({
      where: { id: reservationId },
    });
    const copies = { workspaceId: ws, requestId: { startsWith: 'copy_' } };
    // Written past the triggers and removed again: nothing is behind these holds.
    await h.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
      await tx.reservation.createMany({
        data: Array.from({ length: 200 }, () => ({
          ...row,
          estimate: estimate as object,
          id: id('copy'),
          requestId: id('copy'),
        })),
      });
    });
    try {
      const list = await holdsOf(session(ws));
      expect(list).toMatchObject({ truncated: true, walletHeld: '603.000000000' });
      expect(list.holds).toHaveLength(200);
    } finally {
      await h.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
        await tx.reservation.deleteMany({ where: copies });
      });
    }
  });
});
