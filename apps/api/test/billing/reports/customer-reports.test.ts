// What a workspace and its members read about their own usage and credit.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  billingOverviewDtoSchema,
  parseNanoUsd,
  type AdminPlanDto,
  type BillingOverviewDto,
  type CreditAllocationsDto,
  type FinancialSummaryDto,
  type SessionPrincipal,
  type SubscriptionCheckoutDto,
  type SubscriptionUsageReportDto,
  type UsageReportDto,
} from '@muxai/contracts';
import {
  authorizeInput,
  balance,
  call,
  cents,
  expectReconciled,
  fund,
  id,
  operator,
  pricedModel,
  session,
  spend,
  startHarness,
  usd,
  USD,
  type Harness,
} from '../harness.ts';

let h: Harness;
let modelA: string;
let modelB: string;
let subscriptionId: string;
const ws = id('ws');
const other = id('ws');
const day = (n: number) => new Date(Date.UTC(2032, 3, n, 12)); // a 30-day month
const RANGE = 'from=2032-04-01T00:00:00.000Z&to=2032-04-16T12:00:00.000Z';
const admin = session(ws);
const ann = session(ws, { userId: 'ann', role: 'MEMBER' });
const bob = session(ws, { userId: 'bob', role: 'MEMBER' });
const annKey = {
  principal: { kind: 'api_key', apiKeyId: 'key_ann', workspaceId: ws, ownerUserId: 'ann' },
} as const;

const read = async <T>(principal: SessionPrincipal, path: string): Promise<T> => {
  const result = await call<T>(h, principal, 'GET', `/api/billing/${path}`);
  expect(result.status, result.body).toBe(200);
  return result.data;
};
const usageBy = (principal: SessionPrincipal, groupBy: string, range = RANGE) =>
  read<UsageReportDto>(principal, `reports/usage?groupBy=${groupBy}&${range}`);

beforeAll(async () => {
  h = await startHarness();
  h.fakes.now = day(1);
  modelA = await pricedModel(h);
  modelB = await pricedModel(h);
  await fund(h, ws, 1_000);
  await fund(h, other, 1_000);
  await spend(h, other, modelA, 700);
  const plan = await call<AdminPlanDto>(h, operator, 'POST', '/api/admin/plans', {
    name: 'Customer report plan',
    description: 'One seat',
    monthlyPrice: usd('30'),
    annualPrice: usd('300'),
    seatCount: 1,
    allowancePerSeat: usd('4'),
    allowedModels: [modelA],
    tools: [],
    rateLimits: [],
    renewalRule: 'MANUAL',
    apiCreditGrant: usd('0'),
  });
  expect(plan.status, plan.body).toBe(201);
  const checkout = await call<SubscriptionCheckoutDto>(h, admin, 'POST', '/api/subscriptions', {
    planId: plan.data.id,
    interval: 'MONTHLY',
  });
  await h.payments.submit(admin, checkout.data.payment.id, id('ref'));
  await h.payments.approve(operator, checkout.data.payment.id);
  subscriptionId = checkout.data.subscription.id;
  const active = await h.subscriptions.get(admin, subscriptionId);
  await h.subscriptions.assignSeat(admin, active.id, active.seats[0]?.id ?? '', 'ann');

  h.fakes.now = day(2);
  await spend(h, ws, modelA, 100, { principal: ann });
  await spend(h, ws, modelB, 50, annKey);
  const wrong = await spend(h, ws, modelA, 30, { principal: bob });
  await spend(h, ws, modelA, 20); // a workspace key without an owner
  const budget = { limit: usd('5'), period: 'NONE' };
  await call(h, admin, 'PUT', '/api/billing/budgets/members/ann', budget);
  await call(h, admin, 'PUT', '/api/billing/budgets/members/bob', budget);

  h.fakes.now = day(3);
  await spend(h, ws, modelA, 200, { principal: ann, funding: 'subscription' });
  const refund = await call(
    h,
    operator,
    'POST',
    `/api/admin/billing/usage/${wrong.usageRecordId}/refund`,
    { amount: usd('0.1'), reason: 'bad answer', idempotencyKey: id('refund') },
  );
  expect(refund.status, refund.body).toBeLessThan(300);
});
afterAll(async () => {
  await expectReconciled(h);
  await h.close();
});

describe('overview', () => {
  it('shows an admin the wallet and a member only what is theirs', async () => {
    expect(await read<BillingOverviewDto>(admin, 'overview')).toMatchObject({
      wallet: { available: '8.100000000', reserved: '0.000000000' },
      spend30d: '2.000000000',
      requests30d: 4,
      budget: null,
      allowance: null,
    });
    const own = await read<BillingOverviewDto>(ann, 'overview');
    billingOverviewDtoSchema.strict().parse(own);
    expect(own).toMatchObject({
      wallet: null,
      spend30d: '1.500000000',
      requests30d: 2,
      budget: { scopeId: 'ann', limit: '5.000000000' },
      allowance: { planName: 'Customer report plan', remaining: '2.000000000' },
    });
    expect(await read<BillingOverviewDto>(bob, 'overview')).toMatchObject({
      wallet: null,
      spend30d: '0.300000000',
      budget: { scopeId: 'bob' },
      allowance: null,
    });
  });

  it('keeps the wallet endpoint and the figures of a workspace cap from members', async () => {
    expect((await call(h, ann, 'GET', '/api/billing/wallet')).status).toBe(403);
    expect((await call(h, admin, 'GET', '/api/billing/wallet')).status).toBe(200);
    const capped = id('ws');
    await fund(h, capped, 1_000);
    await call(h, session(capped), 'PUT', '/api/billing/budgets/workspace', {
      limit: usd('1'),
      period: 'NONE',
    });
    const refused: unknown = await h.billing
      .authorize(
        authorizeInput(capped, modelA, cents(200), {
          principal: session(capped, { userId: 'eve', role: 'MEMBER' }),
        }),
      )
      .catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: 'BUDGET_EXCEEDED', details: { scope: 'workspace' } });
    expect(refused).not.toHaveProperty('details.limit');
    expect(refused).not.toHaveProperty('details.remaining');
  });
});

describe('usage report', () => {
  it('groups by member, key, model and day', async () => {
    const pick = (report: UsageReportDto) =>
      report.rows.map((r) => [r.key, r.requests, r.walletCharged, r.allowanceUsed]);
    expect(pick(await usageBy(admin, 'member'))).toEqual([
      ['ann', 3, '1.500000000', '2.000000000'],
      ['bob', 1, '0.300000000', '0.000000000'],
      ['', 1, '0.200000000', '0.000000000'],
    ]);
    const keys = await usageBy(admin, 'api_key');
    expect(pick(keys)).toEqual([
      ['', 3, '1.300000000', '2.000000000'],
      ['key_ann', 1, '0.500000000', '0.000000000'],
      [`key_${ws}`, 1, '0.200000000', '0.000000000'],
    ]);
    expect(keys.rows[1]?.label).toBe('Key key_ann');
    expect(pick(await usageBy(admin, 'model'))).toEqual([
      [modelA, 4, '1.500000000', '2.000000000'],
      [modelB, 1, '0.500000000', '0.000000000'],
    ]);
    expect(pick(await usageBy(admin, 'day'))).toEqual([
      ['2032-04-02', 4, '2.000000000', '0.000000000'],
      ['2032-04-03', 1, '0.000000000', '2.000000000'],
    ]);
  });

  it('honours the range and refuses a bad one', async () => {
    const third = 'from=2032-04-03T00:00:00.000Z&to=2032-04-04T00:00:00.000Z';
    expect((await usageBy(admin, 'member', third)).totals).toMatchObject({
      requests: 1,
      walletCharged: '0.000000000',
      allowanceUsed: '2.000000000',
      outputTokens: cents(200),
    });
    for (const query of [
      'groupBy=secret',
      'groupBy=day&from=2032-04-04T00:00:00.000Z&to=2032-04-03T00:00:00.000Z',
      'groupBy=day&from=2030-04-04T00:00:00.000Z&to=2032-04-03T00:00:00.000Z',
    ]) {
      const { status } = await call(h, admin, 'GET', `/api/billing/reports/usage?${query}`);
      expect(status, query).toBe(400);
    }
    expect(await read<unknown[]>(admin, `usage?${third}`)).toHaveLength(1);
    expect(await read<unknown[]>(admin, `transactions?${third}`)).toHaveLength(1); // the refund
    expect(await read<unknown[]>(admin, `payments?${third}`)).toHaveLength(0);
  });

  it('equals the settled wallet legs of the ledger, for every grouping', async () => {
    const [row] = await h.observer.$queryRaw<{ charged: string; refunded: string }[]>`
      SELECT COALESCE(SUM(g.amount) FILTER (WHERE g.to_account_id = 'platform:REVENUE_USAGE'), 0)::text AS charged,
             COALESCE(SUM(g.amount) FILTER (WHERE g.from_account_id = 'platform:REVENUE_USAGE'), 0)::text AS refunded
      FROM ledger_legs g JOIN ledger_transactions t ON t.id = g.transaction_id
      WHERE t.workspace_id = ${ws}
        AND (g.from_account_id LIKE 'wallet:%' OR g.to_account_id LIKE 'wallet:%')`;
    expect(row).toEqual({ charged: '2000000000', refunded: '100000000' });
    for (const groupBy of ['day', 'member', 'api_key', 'model']) {
      const { rows, totals } = await usageBy(admin, groupBy);
      const sum = (key: 'walletCharged' | 'refunded' | 'allowanceUsed') =>
        rows.reduce((total, r) => total + parseNanoUsd(r[key]), 0n);
      expect(sum('walletCharged')).toBe(BigInt(row?.charged ?? '-1'));
      expect(sum('refunded')).toBe(BigInt(row?.refunded ?? '-1'));
      expect(parseNanoUsd(totals.walletCharged)).toBe(sum('walletCharged'));
      expect(parseNanoUsd(totals.allowanceUsed)).toBe(sum('allowanceUsed'));
    }
  });

  it('gives a member their own rows only, whatever they group by', async () => {
    for (const groupBy of ['day', 'member', 'api_key', 'model']) {
      const report = await usageBy(ann, groupBy);
      expect(report.totals).toMatchObject({
        requests: 3,
        walletCharged: '1.500000000',
        allowanceUsed: '2.000000000',
      });
    }
    expect((await usageBy(ann, 'member')).rows.map((r) => r.key)).toEqual(['ann']);
    expect((await usageBy(ann, 'api_key')).rows.map((r) => r.key)).toEqual(['', 'key_ann']);
    expect((await usageBy(session(id('ws')), 'member')).rows).toEqual([]);
  });
});

describe('subscription usage and credit allocations', () => {
  it('lists allowance use per seat, period and person, equal to the meter', async () => {
    const seats = (who: SessionPrincipal) =>
      read<SubscriptionUsageReportDto>(who, `reports/subscriptions?${RANGE}`);
    const report = await seats(admin);
    expect(report).toMatchObject({
      totalUsed: '2.000000000',
      rows: [
        {
          subscriptionId,
          planName: 'Customer report plan',
          seatPosition: 1,
          periodStart: day(1).toISOString(),
          limit: '4.000000000',
          userId: 'ann',
          userName: 'ann',
          requests: 1,
          used: '2.000000000',
        },
      ],
    });
    const meter = await h.prisma.allowanceMeter.findFirstOrThrow({
      where: { seat: { subscriptionId } },
    });
    expect(parseNanoUsd(report.totalUsed)).toBe(meter.consumed);
    expect((await seats(ann)).rows).toHaveLength(1);
    expect((await seats(bob)).rows).toEqual([]);
  });

  it('explains the wallet from opening to closing balance', async () => {
    const path = 'reports/credit-allocations';
    const all = await read<CreditAllocationsDto>(admin, `${path}?${RANGE}`);
    expect(all.wallet).toEqual({
      opening: '0.000000000',
      closing: '8.100000000',
      movements: [
        { type: 'PAYMENT', amount: '10.000000000', transactions: 1 },
        { type: 'REFUND', amount: '0.100000000', transactions: 1 },
        { type: 'SETTLE', amount: '-2.000000000', transactions: 4 },
      ],
    });
    expect((await balance(h, ws)).available).toBe((81n * USD) / 10n);
    expect(all.members.map((m) => m.scopeId).toSorted()).toEqual(['ann', 'bob']);
    const later = await read<CreditAllocationsDto>(
      admin,
      `${path}?from=2032-04-03T00:00:00.000Z&to=2032-04-04T00:00:00.000Z`,
    );
    expect(later.wallet).toMatchObject({ opening: '8.000000000', closing: '8.100000000' });
    const own = await read<CreditAllocationsDto>(ann, `${path}?${RANGE}`);
    expect(own.wallet).toBeNull();
    expect(own.members.map((m) => m.scopeId)).toEqual(['ann']);
  });

  it('exports the reports for admins only', async () => {
    const url = '/api/billing/reports';
    const usage = await call(h, admin, 'GET', `${url}/usage/export?groupBy=member&${RANGE}`);
    expect(usage.status, usage.body).toBe(200);
    expect(usage.body.split('\r\n')[1]).toBe(
      `ann,ann,3,0,0,0,${String(cents(350))},1.500000000,0.000000000,2.000000000`,
    );
    const seats = await call(h, admin, 'GET', `${url}/subscriptions/export?${RANGE}`);
    expect(seats.body).toContain('Customer report plan');
    for (const path of ['usage/export?groupBy=member', 'subscriptions/export']) {
      expect((await call(h, ann, 'GET', `${url}/${path}`)).status).toBe(403);
    }
  });
});

describe('subscription revenue', () => {
  it('is earned over the service period, and included usage adds cost but no revenue', async () => {
    // Exactly half of the 30-day term has passed at the end of the range.
    const { data } = await call<FinancialSummaryDto>(
      h,
      operator,
      'GET',
      `/api/admin/billing/summary?workspaceId=${ws}&${RANGE}`,
    );
    expect(data).toMatchObject({
      deposits: '10.000000000',
      subscriptionPayments: '30.000000000',
      subscriptionRevenue: '15.000000000',
      deferredRevenue: '15.000000000',
      meteredUsage: '2.000000000', // without the 2.00 used from the allowance
      usageRefunds: '0.100000000',
      netServiceRevenue: '16.900000000',
      supplierCost: '2.000000000', // 1.00 for wallet usage, 1.00 for included usage
      walletLiability: '8.100000000',
    });
    const included = await h.prisma.usageRecord.findFirstOrThrow({
      where: { workspaceId: ws, funding: 'SUBSCRIPTION' },
    });
    expect(
      await h.prisma.ledgerTransaction.count({ where: { relatedRequestId: included.requestId } }),
    ).toBe(0);
  });
});
