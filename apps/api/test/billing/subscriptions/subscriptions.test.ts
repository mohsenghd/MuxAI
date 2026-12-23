// Acceptance test F, plus the subscription lifecycle, on real PostgreSQL.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  PLAN_TOOLS,
  type AdminPlanDto,
  type FinancialSummaryDto,
  type SubscriptionAllowanceDto,
  type SubscriptionCheckoutDto,
  type SubscriptionDto,
} from '@muxai/contracts';
import { BILLING_JOBS } from '../../../src/domains/billing/jobs/billing-jobs.ts';
import {
  attempt,
  authorizeInput,
  balance,
  call,
  cents,
  expectReconciled,
  fund,
  id,
  operator,
  pricedModel,
  providerUsage,
  session,
  startHarness,
  usd,
  USD,
  waitForBlockedBackends,
  type Harness,
} from '../harness.ts';

let h: Harness;
let modelId: string;
let otherModel: string;
/** The last day of a long month: the hardest anchor for monthly periods. */
const START = new Date('2027-01-31T10:00:00.000Z');

beforeAll(async () => {
  h = await startHarness();
  h.fakes.now = new Date('2027-01-01T00:00:00.000Z');
  modelId = await pricedModel(h);
  otherModel = await pricedModel(h);
});
beforeEach(() => {
  h.fakes.now = START;
});
afterAll(async () => {
  await expectReconciled(h);
  await h.close();
});

async function createPlan(over: object = {}): Promise<AdminPlanDto> {
  const result = await call<AdminPlanDto>(h, operator, 'POST', '/api/admin/plans', {
    name: 'Team',
    description: 'Two seats',
    monthlyPrice: usd('12'),
    annualPrice: usd('120'),
    seatCount: 2,
    allowancePerSeat: usd('1'),
    allowedModels: [modelId],
    tools: ['assistants', 'image'],
    rateLimits: [{ window: '1h', maxRequests: 100, maxTokens: null }],
    renewalRule: 'MANUAL',
    apiCreditGrant: usd('0'),
    ...over,
  });
  expect(result.status, result.body).toBe(201);
  return result.data;
}

async function checkout(ws: string, planId: string, interval: 'MONTHLY' | 'ANNUAL') {
  const result = await call<SubscriptionCheckoutDto>(h, session(ws), 'POST', '/api/subscriptions', {
    planId,
    interval,
  });
  expect(result.status, result.body).toBe(201);
  return result.data;
}

async function pay(ws: string, paymentId: string) {
  await h.payments.submit(session(ws), paymentId, id('ref'));
  await h.payments.approve(operator, paymentId);
}

async function subscribe(ws: string, planId: string, interval: 'MONTHLY' | 'ANNUAL' = 'ANNUAL') {
  const { subscription, payment } = await checkout(ws, planId, interval);
  await pay(ws, payment.id);
  return h.subscriptions.get(session(ws), subscription.id);
}

const seatId = (s: SubscriptionDto, i = 0) => s.seats[i]?.id ?? '';
const assign = (ws: string, s: SubscriptionDto, userId: string, i = 0) =>
  h.subscriptions.assignSeat(session(ws), s.id, seatId(s, i), userId);

const member = (ws: string, userId: string) => session(ws, { userId, role: 'MEMBER' });
const authorize = (ws: string, userId: string, usdCents: number, model = modelId) =>
  h.billing.authorize(
    authorizeInput(ws, model, cents(usdCents), {
      funding: 'subscription',
      principal: member(ws, userId),
    }),
  );
async function use(ws: string, userId: string, usdCents: number) {
  const { reservationId } = await authorize(ws, userId, usdCents);
  const usage = providerUsage({ outputTokens: cents(usdCents) });
  return h.billing.settle({
    reservationId,
    usage,
    outcome: 'completed',
    attempts: [attempt({ usage })],
  });
}
const allowance = async (ws: string, userId: string) =>
  (
    await call<SubscriptionAllowanceDto | null>(
      h,
      member(ws, userId),
      'GET',
      '/api/subscriptions/allowance',
    )
  ).data;
const summary = async (ws: string, to?: string) =>
  (
    await call<FinancialSummaryDto>(
      h,
      operator,
      'GET',
      `/api/admin/billing/summary?workspaceId=${ws}${to ? `&to=${to}` : ''}`,
    )
  ).data;

describe('acceptance F: annual subscription with a monthly allowance', () => {
  it('meters the seat, blocks at the limit, resets monthly and never touches the wallet', async () => {
    const ws = id('ws');
    await fund(h, ws, 1_000);
    const plan = await createPlan();
    const { subscription, payment } = await checkout(ws, plan.id, 'ANNUAL');
    expect(subscription).toMatchObject({ status: 'PENDING_PAYMENT', seats: [] });
    expect(payment).toMatchObject({
      purpose: 'SUBSCRIPTION',
      amountToman: '36000000',
      valueUsd: '120.000000000',
      creditUsd: '0.000000000',
    });
    await expect(authorize(ws, 'ann', 1)).rejects.toMatchObject({ code: 'NO_ACTIVE_SUBSCRIPTION' });

    await pay(ws, payment.id);
    await h.payments.approve(operator, payment.id); // repeated approval
    let active = await h.subscriptions.get(session(ws), subscription.id);
    expect(active).toMatchObject({
      status: 'ACTIVE',
      startsAt: '2027-01-31T10:00:00.000Z',
      endsAt: '2028-01-31T10:00:00.000Z',
    });
    expect(active.seats).toHaveLength(2);
    expect(await h.prisma.subscriptionTerm.count({ where: { subscriptionId: active.id } })).toBe(1);

    // An active subscription alone gives nobody access: a seat is needed.
    await expect(authorize(ws, 'ann', 1)).rejects.toMatchObject({ code: 'NO_ACTIVE_SUBSCRIPTION' });
    active = await assign(ws, active, 'ann');
    expect(active.seats[0]?.user?.id).toBe('ann');
    expect(await allowance(ws, 'ann')).toMatchObject({
      planName: 'Team',
      limit: '1.000000000',
      remaining: '1.000000000',
      resetAt: '2027-02-28T10:00:00.000Z',
      expiresAt: '2028-01-31T10:00:00.000Z',
      allowedModels: [modelId],
      tools: ['assistants', 'image'],
      rateLimits: [{ window: '1h', maxRequests: 100, maxTokens: null }],
    });

    const settled = await use(ws, 'ann', 60);
    expect(settled.charged).toBe((60n * USD) / 100n);
    await expect(authorize(ws, 'ann', 50)).rejects.toMatchObject({
      code: 'ALLOWANCE_EXHAUSTED',
      details: { resetAt: '2027-02-28T10:00:00.000Z', remaining: '0.400000000' },
    });
    await use(ws, 'ann', 40);
    await expect(authorize(ws, 'ann', 1)).rejects.toMatchObject({ code: 'ALLOWANCE_EXHAUSTED' });

    // The wallet has $10 and did not move; usage is recorded with cost and without revenue.
    expect(await balance(h, ws)).toEqual({ available: 10n * USD, reserved: 0n });
    const record = await h.prisma.usageRecord.findUniqueOrThrow({
      where: { id: settled.usageRecordId },
    });
    expect(record).toMatchObject({
      funding: 'SUBSCRIPTION',
      charged: (60n * USD) / 100n,
      chargedPaid: 0n,
      chargedPromo: 0n,
      grossProfit: null,
    });
    expect(record.supplierCost).toBe((30n * USD) / 100n);
    expect(
      await h.prisma.ledgerTransaction.count({ where: { relatedRequestId: record.requestId } }),
    ).toBe(0);

    // Monthly reset inside the annual term, at the anchor clamped to the shorter month.
    h.fakes.now = new Date('2027-02-28T09:59:59.999Z');
    await expect(authorize(ws, 'ann', 1)).rejects.toMatchObject({ code: 'ALLOWANCE_EXHAUSTED' });
    h.fakes.now = new Date('2027-02-28T10:00:00.000Z');
    expect(await allowance(ws, 'ann')).toMatchObject({
      remaining: '1.000000000',
      resetAt: '2027-03-31T10:00:00.000Z',
    });
    await use(ws, 'ann', 100);

    // Expiry blocks at once, before the job has run.
    h.fakes.now = new Date('2028-01-31T10:00:00.000Z');
    await expect(authorize(ws, 'ann', 1)).rejects.toMatchObject({ code: 'NO_ACTIVE_SUBSCRIPTION' });
    expect(await allowance(ws, 'ann')).toBeNull();
    await h.runJob(BILLING_JOBS.subscriptionLifecycle);
    await h.runJob(BILLING_JOBS.subscriptionLifecycle);
    expect(await h.subscriptions.get(session(ws), active.id)).toMatchObject({ status: 'EXPIRED' });
    expect(
      h.fakes.events.filter((e) => e.type === 'subscription.expired' && e.workspaceId === ws),
    ).toHaveLength(1);
    expect(await balance(h, ws)).toEqual({ available: 10n * USD, reserved: 0n });
  });

  it('keeps the consumption with the seat when it is reassigned', async () => {
    const ws = id('ws');
    let sub = await assign(ws, await subscribe(ws, (await createPlan()).id), 'ann');
    await use(ws, 'ann', 70);
    await expect(assign(ws, sub, 'bob')).rejects.toMatchObject({ code: 'SEAT_OCCUPIED' });
    await expect(assign(ws, sub, 'ann', 1)).rejects.toMatchObject({ code: 'USER_ALREADY_SEATED' });
    sub = await h.subscriptions.unassignSeat(session(ws), sub.id, seatId(sub));
    await expect(authorize(ws, 'ann', 1)).rejects.toMatchObject({ code: 'NO_ACTIVE_SUBSCRIPTION' });
    await assign(ws, sub, 'bob');
    expect(await allowance(ws, 'bob')).toMatchObject({
      consumed: '0.700000000',
      remaining: '0.300000000',
    });
    await expect(authorize(ws, 'bob', 31)).rejects.toMatchObject({ code: 'ALLOWANCE_EXHAUSTED' });
    // Moving to the other, unused seat gives that seat's allowance, not a fresh one per person.
    await assign(ws, sub, 'ann', 1);
    expect(await allowance(ws, 'ann')).toMatchObject({ remaining: '1.000000000' });
  });

  it('refuses API keys, models outside the plan, strangers and members managing seats', async () => {
    const ws = id('ws');
    const sub = await assign(ws, await subscribe(ws, (await createPlan()).id), 'ann');
    await expect(
      h.billing.authorize(authorizeInput(ws, modelId, 1, { funding: 'subscription' })),
    ).rejects.toMatchObject({ code: 'NO_ACTIVE_SUBSCRIPTION' });
    await expect(authorize(ws, 'ann', 1, otherModel)).rejects.toMatchObject({
      code: 'MODEL_NOT_IN_PLAN',
    });
    h.fakes.strangers.add(`${ws}:eve`);
    await expect(assign(ws, sub, 'eve', 1)).rejects.toMatchObject({ code: 'NOT_A_MEMBER' });
    const url = `/api/subscriptions/${sub.id}/seats/${seatId(sub, 1)}/assign`;
    expect((await call(h, member(ws, 'ann'), 'POST', url, { userId: 'ann' })).status).toBe(403);
    expect((await call(h, session(id('ws')), 'POST', url, { userId: 'ann' })).status).toBe(404);
    expect((await call(h, session(id('ws')), 'GET', `/api/subscriptions/${sub.id}`)).status).toBe(
      404,
    );
  });

  it('lets exactly one of two parallel requests use the last allowance', async () => {
    const ws = id('ws');
    await assign(ws, await subscribe(ws, (await createPlan()).id), 'ann');
    const results = await Promise.allSettled([authorize(ws, 'ann', 60), authorize(ws, 'ann', 60)]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await allowance(ws, 'ann')).toMatchObject({
      reserved: '0.600000000',
      remaining: '0.400000000',
    });
  });

  it('absorbs usage above the allowance instead of charging the wallet', async () => {
    const ws = id('ws');
    await fund(h, ws, 1_000);
    await assign(ws, await subscribe(ws, (await createPlan()).id), 'ann');
    const { reservationId } = await authorize(ws, 'ann', 90);
    const settled = await h.billing.settle({
      reservationId,
      usage: providerUsage({ outputTokens: cents(130) }),
      outcome: 'completed',
      attempts: [attempt()],
    });
    expect(settled).toMatchObject({ charged: USD, reconciliation: 'pending' });
    expect(await balance(h, ws)).toEqual({ available: 10n * USD, reserved: 0n });
  });
});

describe('Studio features of a plan', () => {
  const edit = async (plan: AdminPlanDto, over: object) => {
    const result = await call<AdminPlanDto>(h, operator, 'PUT', `/api/admin/plans/${plan.id}`, {
      ...plan,
      ...over,
    });
    expect(result.status, result.body).toBe(200);
    return result.data;
  };

  it('come from the vocabulary, each once', async () => {
    const plan = await createPlan({ tools: [...PLAN_TOOLS] });
    expect(plan.tools).toEqual([...PLAN_TOOLS]);
    expect((await createPlan({ tools: [] })).tools).toEqual([]);
    for (const tools of [['web_search'], ['image', 'image'], ['Image'], 'image', undefined]) {
      const url = `/api/admin/plans/${plan.id}`;
      const refused = await call(h, operator, 'PUT', url, { ...plan, tools });
      expect(refused.status, JSON.stringify(tools)).toBe(400);
    }
    const versions = await h.prisma.planVersion.count({ where: { planId: plan.id } });
    expect(versions).toBe(1);
  });

  it('stay as sold until the renewal, like the allowed models', async () => {
    const ws = id('ws');
    const plan = await createPlan();
    const sub = await assign(ws, await subscribe(ws, plan.id, 'MONTHLY'), 'ann');
    const changed = await edit(plan, { tools: ['knowledge'], allowedModels: [otherModel] });
    expect(changed).toMatchObject({ version: 2, tools: ['knowledge'] });
    expect(changed.versionId).not.toBe(plan.versionId);
    const sold = { tools: ['assistants', 'image'], allowedModels: [modelId] };
    const renewed = { tools: ['knowledge'], allowedModels: [otherModel] };

    const entitled = () => h.entitlements.getAllowance(member(ws, 'ann'));
    expect(await entitled()).toMatchObject(sold);
    expect(await allowance(ws, 'ann')).toMatchObject(sold);
    const renewal = await h.subscriptions.renew(session(ws), ws, sub.id, undefined);
    await pay(ws, renewal.payment.id);
    // Paid early: the running term keeps what it was sold with.
    expect(await entitled()).toMatchObject(sold);
    h.fakes.now = new Date('2027-02-28T10:00:00.000Z');
    expect(await entitled()).toMatchObject(renewed);
    expect(await allowance(ws, 'ann')).toMatchObject(renewed);

    const other = id('ws');
    await assign(other, await subscribe(other, plan.id), 'bob');
    expect(await h.entitlements.getAllowance(member(other, 'bob'))).toMatchObject(renewed);
  });

  it('are there for every seat, also before its first request, and drop unknown stored names', async () => {
    const ws = id('ws');
    const plan = await createPlan();
    // A row from before the vocabulary. Written past the trigger: versions cannot be edited.
    await h.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
      await tx.planVersion.update({
        where: { id: plan.versionId },
        data: { tools: ['web_search', 'video', 'assistants'] },
      });
    });
    let sub = await assign(ws, await subscribe(ws, plan.id), 'ann');
    sub = await assign(ws, sub, 'bob', 1);
    for (const user of ['ann', 'bob']) {
      const info = await h.entitlements.getAllowance(member(ws, user));
      expect(info?.tools).toEqual(['assistants', 'video']);
      expect((await allowance(ws, user))?.tools).toEqual(['assistants', 'video']);
    }
    expect(sub.plan.tools).toEqual(['assistants', 'video']);
    const plans = await call<AdminPlanDto[]>(h, operator, 'GET', '/api/admin/plans');
    const read = plans.data.find((p) => p.id === plan.id);
    expect(read?.tools).toEqual(['assistants', 'video']);
    // So the operator can save a plan from before without a refusal.
    expect((await edit(read as AdminPlanDto, { name: 'Renamed' })).tools).toEqual([
      'assistants',
      'video',
    ]);
  });
});

describe('allowance alerts', () => {
  const run = async (ws: string) => {
    await h.runJob(BILLING_JOBS.deliverAlerts);
    return h.fakes.notifications
      .filter((n) => n.workspaceId === ws && n.kind === 'allowance.threshold')
      .map((n) => [n.userId, n.params?.thresholdPercent]);
  };

  it('tell the holder of the seat once per threshold and period', async () => {
    const ws = id('ws');
    const sub = await assign(ws, await subscribe(ws, (await createPlan()).id), 'ann');
    await use(ws, 'ann', 69);
    const { reservationId } = await authorize(ws, 'ann', 31);
    expect(await run(ws)).toEqual([]); // a hold is not consumption
    await h.entitlements.release(reservationId, 'test');
    await use(ws, 'ann', 1);
    expect(await run(ws)).toEqual([['ann', 70]]);
    expect(await run(ws)).toEqual([['ann', 70]]);
    expect(h.fakes.notifications.at(-1)?.params).toEqual({
      thresholdPercent: 70,
      totalUsd: '1.000000000',
      usedUsd: '0.700000000',
      remainingUsd: '0.300000000',
      resetAt: '2027-02-28T10:00:00.000Z',
    });
    await use(ws, 'ann', 30); // past 90 and 100 at once
    expect(await run(ws)).toEqual([
      ['ann', 70],
      ['ann', 100],
    ]);

    // The consumption stays with the seat, so its next holder is told as well.
    await h.subscriptions.unassignSeat(session(ws), sub.id, seatId(sub));
    expect(await run(ws)).toHaveLength(2);
    await assign(ws, sub, 'bob');
    expect((await run(ws)).slice(2)).toEqual([['bob', 100]]);

    h.fakes.now = new Date('2027-02-28T10:00:00.000Z');
    expect(await run(ws)).toHaveLength(3);
    await use(ws, 'bob', 90);
    expect((await run(ws)).slice(3)).toEqual([['bob', 90]]);
  });

  it('are tried again when the delivery failed, and not sent after the service ended', async () => {
    const ws = id('ws');
    const sub = await assign(ws, await subscribe(ws, (await createPlan()).id), 'ann');
    await use(ws, 'ann', 70);
    h.fakes.notificationFails = true;
    expect(await run(ws)).toEqual([]);
    h.fakes.notificationFails = false;
    expect(await run(ws)).toEqual([['ann', 70]]);
    await use(ws, 'ann', 20);
    await call(h, operator, 'POST', `/api/admin/subscriptions/${sub.id}/cancel`, {
      reason: 'test',
    });
    expect(await run(ws)).toHaveLength(1);
  });
});

describe('revenue, renewal, cancellation and refunds', () => {
  it('recognizes subscription revenue over the term, not at payment', async () => {
    const ws = id('ws');
    await subscribe(ws, (await createPlan()).id);
    expect(await summary(ws)).toMatchObject({
      subscriptionPayments: '120.000000000',
      subscriptionRevenue: expect.stringMatching(/^0\.0000/),
      deposits: '0.000000000',
    });
    h.fakes.now = new Date('2027-08-02T00:00:00.000Z');
    const middle = await summary(ws);
    expect(middle.subscriptionRevenue).toMatch(/^(59|60|61)\./);
    h.fakes.now = new Date('2029-01-01T00:00:00.000Z');
    expect(await summary(ws)).toMatchObject({
      subscriptionRevenue: '120.000000000',
      netServiceRevenue: '120.000000000',
      creditLiability: '0.000000000',
    });
  });

  it('renews without a gap on the plan version of that day and issues invoices when due', async () => {
    const ws = id('ws');
    const plan = await createPlan({ renewalRule: 'INVOICE' });
    const sub = await assign(ws, await subscribe(ws, plan.id, 'MONTHLY'), 'ann');
    await call(h, operator, 'PUT', `/api/admin/plans/${plan.id}`, {
      ...plan,
      allowancePerSeat: usd('3'),
      monthlyPrice: usd('20'),
    });
    expect(await allowance(ws, 'ann')).toMatchObject({ limit: '1.000000000' });

    h.fakes.now = new Date('2027-02-22T10:00:00.000Z');
    await h.runJob(BILLING_JOBS.subscriptionLifecycle);
    await h.runJob(BILLING_JOBS.subscriptionLifecycle);
    const payments = await h.prisma.payment.findMany({
      where: { subscriptionId: sub.id, status: 'REQUESTED' },
    });
    expect(payments).toHaveLength(1);
    expect(payments[0]?.creditAmount).toBe(20n * USD);
    await expect(h.subscriptions.renew(session(ws), ws, sub.id, undefined)).rejects.toMatchObject({
      code: 'RENEWAL_ALREADY_REQUESTED',
    });
    await pay(ws, payments[0]?.id ?? '');

    expect(await h.subscriptions.get(session(ws), sub.id)).toMatchObject({
      status: 'ACTIVE',
      endsAt: '2027-03-31T10:00:00.000Z',
    });
    expect(await allowance(ws, 'ann')).toMatchObject({ limit: '1.000000000' });
    h.fakes.now = new Date('2027-02-28T10:00:00.000Z');
    expect(await allowance(ws, 'ann')).toMatchObject({ limit: '3.000000000' });
  });

  it('cancels at the end of the paid term, and unpaid requests at once', async () => {
    const ws = id('ws');
    const plan = await createPlan();
    const sub = await assign(ws, await subscribe(ws, plan.id, 'MONTHLY'), 'ann');
    expect(await h.subscriptions.cancel(session(ws), sub.id)).toMatchObject({
      status: 'ACTIVE',
      cancelAtPeriodEnd: true,
    });
    await use(ws, 'ann', 1);
    h.fakes.now = new Date('2027-03-01T00:00:00.000Z');
    await h.runJob(BILLING_JOBS.subscriptionLifecycle);
    expect(await h.subscriptions.get(session(ws), sub.id)).toMatchObject({ status: 'CANCELLED' });

    const pending = await checkout(ws, plan.id, 'MONTHLY');
    await h.subscriptions.cancel(session(ws), pending.subscription.id);
    await expect(
      h.payments.submit(session(ws), pending.payment.id, id('ref')),
    ).rejects.toMatchObject({ code: 'SUBSCRIPTION_CANCELLED' });
    // The refused submission left nothing behind.
    expect((await h.payments.get(session(ws), pending.payment.id)).status).toBe('REQUESTED');
  });

  it('refunds only the unused time after an operator ended the service', async () => {
    const ws = id('ws');
    const { subscription, payment } = await checkout(ws, (await createPlan()).id, 'ANNUAL');
    await pay(ws, payment.id);
    const refund = (amount: string, key: string) =>
      call<{ id: string }>(h, operator, 'POST', `/api/admin/payments/${payment.id}/refund`, {
        amount: usd(amount),
        reason: 'service ended',
        idempotencyKey: key,
      });
    const key = id('refund-key');
    expect((await refund('1', key)).code).toBe('NOT_REFUNDABLE');
    h.fakes.now = new Date('2027-08-01T22:00:00.000Z'); // 182.5 of 365 days
    await call(h, operator, 'POST', `/api/admin/subscriptions/${subscription.id}/cancel`, {
      reason: 'requested by the customer',
    });
    expect((await refund('60.000000001', key)).code).toBe('NOT_REFUNDABLE');
    const done = await refund('60', key);
    expect(done.status, done.body).toBe(200);
    expect((await refund('60', key)).data.id).toBe(done.data.id);
    expect((await refund('0.01', id('refund-key'))).code).toBe('NOT_REFUNDABLE');
    h.fakes.now = new Date('2029-01-01T00:00:00.000Z');
    expect(await summary(ws)).toMatchObject({
      subscriptionRefunds: '60.000000000',
      subscriptionRevenue: '60.000000000',
      creditLiability: '0.000000000',
    });
  });

  it('grants API credit only when the plan says so, as promotional credit', async () => {
    const ws = id('ws');
    const { payment } = await checkout(
      ws,
      (await createPlan({ apiCreditGrant: usd('5') })).id,
      'MONTHLY',
    );
    expect(payment.creditUsd).toBe('5.000000000');
    await pay(ws, payment.id);
    expect(await balance(h, ws)).toEqual({ available: 5n * USD, reserved: 0n });
    expect(await h.prisma.creditLot.findMany({ where: { workspaceId: ws } })).toMatchObject([
      { kind: 'PROMO', expiresAt: new Date('2027-02-28T10:00:00.000Z') },
    ]);
    expect(await summary(ws)).toMatchObject({ creditGranted: '5.000000000' });
  });

  it('answers repeats when every connection of the pool waits for the allowance', async () => {
    const ws = id('ws');
    await assign(ws, await subscribe(ws, (await createPlan()).id), 'ann');
    const input = authorizeInput(ws, modelId, cents(10), {
      funding: 'subscription',
      principal: member(ws, 'ann'),
    });
    const { reservationId } = await h.billing.authorize(input);
    const { allowanceMeterId } = await h.prisma.reservation.findUniqueOrThrow({
      where: { id: reservationId },
    });
    let repeats: Promise<string[]> | undefined;
    await h.observer.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM allowance_meters WHERE id = ${allowanceMeterId} FOR UPDATE`;
        repeats = Promise.all(
          Array.from({ length: 40 }, async () => (await h.billing.authorize(input)).reservationId),
        );
        repeats.catch(() => undefined); // reported by the await below
        await waitForBlockedBackends(h, 20); // the pool of the API is full
      },
      { timeout: 15_000 },
    );
    expect(new Set(await repeats)).toEqual(new Set([reservationId]));
    await h.billing.release(reservationId, 'DONE');
  });

  it('ends the request when its first payment is rejected and frees the seat of leavers', async () => {
    const ws = id('ws');
    const plan = await createPlan();
    const { subscription, payment } = await checkout(ws, plan.id, 'MONTHLY');
    await h.payments.submit(session(ws), payment.id, id('ref'));
    await h.payments.reject(operator, payment.id, 'not received');
    expect((await h.subscriptions.get(session(ws), subscription.id)).status).toBe('CANCELLED');

    const sub = await assign(ws, await subscribe(ws, plan.id), 'ann');
    await h.fakes.subscribers.get('member.removed')?.({ workspaceId: ws, userId: 'ann' } as never);
    expect((await h.subscriptions.get(session(ws), sub.id)).seats[0]?.user).toBeNull();
  });
});
