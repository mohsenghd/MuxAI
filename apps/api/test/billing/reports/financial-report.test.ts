// Operator reports add up to the summary, and the summary to the ledger.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  parseNanoUsd,
  type AdminPlanDto,
  type FinancialReportDto,
  type FinancialReportRow,
  type SubscriptionCheckoutDto,
} from '@muxai/contracts';
import {
  attempt,
  authorizeInput,
  call,
  cents,
  expectReconciled,
  fund,
  id,
  operator,
  pricedModel,
  providerUsage,
  session,
  spend,
  startHarness,
  usd,
  USD,
  type Harness,
} from '../harness.ts';

let h: Harness;
// Years away from the other suites, because the reports cover the whole platform.
const FROM = '2031-03-01T00:00:00.000Z';
const TO = '2031-03-04T06:00:00.000Z';
const from = new Date(FROM);
const to = new Date(TO);
const day = (n: number, hour = 12) => new Date(Date.UTC(2031, 2, n, hour));
const [wsA, wsB] = [id('ws'), id('ws')];
let modelA: string;
let modelB: string;

const report = async (groupBy: string, over = '') => {
  const result = await call<FinancialReportDto>(
    h,
    operator,
    'GET',
    `/api/admin/billing/report?groupBy=${groupBy}&from=${FROM}&to=${TO}${over}`,
  );
  expect(result.status, result.body).toBe(200);
  return result.data;
};
const sum = (rows: FinancialReportRow[], key: keyof FinancialReportRow) =>
  rows.reduce((total, row) => total + parseNanoUsd(row[key] as string), 0n);

beforeAll(async () => {
  h = await startHarness();
  h.fakes.now = day(1, 0);
  modelA = await pricedModel(h);
  modelB = await pricedModel(h);
  await fund(h, wsA, 10_000);
  await fund(h, wsB, 10_000);

  // Day 1: plain usage, and promotional credit that is spent before paid credit.
  await spend(h, wsA, modelA, 200);
  await call(h, operator, 'POST', '/api/admin/billing/grants', {
    workspaceId: wsB,
    kind: 'PROMO',
    amount: usd('1'),
    expiresAt: day(20).toISOString(),
    idempotencyKey: id('grant'),
  });
  const mixed = await spend(h, wsB, modelB, 300); // 1 promotional, 2 paid

  // Day 2: a failed attempt at another supplier, a write-off, an unknown cost, a paid term.
  h.fakes.now = day(2);
  const usage = providerUsage({ outputTokens: cents(100) });
  const wasted = providerUsage({ outputTokens: cents(20) });
  const failover = await h.billing.authorize(authorizeInput(wsA, modelB, cents(100)));
  await h.billing.settle({
    reservationId: failover.reservationId,
    usage,
    outcome: 'completed',
    attempts: [
      attempt({ providerId: 'provider_2', result: 'error', usage: wasted }),
      attempt({ usage }),
    ],
  });
  const tight = id('ws');
  await fund(h, tight, 100);
  const overrun = await h.billing.authorize(authorizeInput(tight, modelA, cents(100)));
  const long = providerUsage({ outputTokens: cents(150) });
  await h.billing.settle({
    reservationId: overrun.reservationId,
    usage: long,
    outcome: 'completed',
    attempts: [attempt({ usage: long, landedUnitCosts: null })],
  });
  const plan = await call<AdminPlanDto>(h, operator, 'POST', '/api/admin/plans', {
    name: 'Report plan',
    description: 'One seat',
    monthlyPrice: usd('31'),
    annualPrice: usd('310'),
    seatCount: 1,
    allowancePerSeat: usd('1'),
    allowedModels: [modelA],
    tools: [],
    rateLimits: [],
    renewalRule: 'MANUAL',
    apiCreditGrant: usd('0'),
  });
  expect(plan.status, plan.body).toBe(201);
  const checkout = await call<SubscriptionCheckoutDto>(
    h,
    session(wsA),
    'POST',
    '/api/subscriptions',
    { planId: plan.data.id, interval: 'MONTHLY' },
  );
  await h.payments.submit(session(wsA), checkout.data.payment.id, id('ref'));
  await h.payments.approve(operator, checkout.data.payment.id);

  // Day 3: a refund of day-1 usage.
  h.fakes.now = day(3);
  const refund = await call(
    h,
    operator,
    'POST',
    `/api/admin/billing/usage/${mixed.usageRecordId}/refund`,
    { amount: usd('3'), reason: 'bad answer', idempotencyKey: id('refund') },
  );
  expect(refund.status, refund.body).toBe(201);
  // At the exclusive end of the range: not in it.
  h.fakes.now = to;
  await spend(h, wsA, modelA, 999);
});
afterAll(async () => {
  h.fakes.now = null;
  await expectReconciled(h);
  await h.close();
});

describe('financial report', () => {
  it.each(['day', 'model', 'provider', 'workspace'])('by %s adds up to the totals', async (by) => {
    const { rows, totals, volume, unallocatedSubscriptionRevenue } = await report(by);
    expect(sum(rows, 'usageRevenue')).toBe(4n * USD); // 2 + 2 + 1 + 1 - 2 refunded
    expect(sum(rows, 'promoUsage')).toBe(parseNanoUsd(totals.promoUsage));
    expect(sum(rows, 'writtenOff')).toBe(parseNanoUsd(totals.writtenOff));
    expect(sum(rows, 'supplierCost')).toBe(parseNanoUsd(totals.supplierCost));
    const unallocated = parseNanoUsd(unallocatedSubscriptionRevenue);
    const subscriptions = sum(rows, 'subscriptionRevenue') + unallocated;
    expect(subscriptions).toBe(parseNanoUsd(totals.subscriptionRevenue));
    expect(sum(rows, 'usageRevenue') + subscriptions).toBe(parseNanoUsd(totals.netServiceRevenue));
    expect(sum(rows, 'grossProfit') + unallocated).toBe(parseNanoUsd(totals.grossProfit));
    expect(rows.reduce((n, r) => n + r.requests, 0)).toBe(4);
    expect(volume).toMatchObject({ requests: 4, activeWorkspaces: 3, outputTokens: cents(750) });
    expect(rows.reduce((n, r) => n + r.outputTokens, 0)).toBe(volume.outputTokens);
    expect(rows.reduce((n, r) => n + r.pendingCostRecords, 0)).toBe(totals.pendingCostRecords);
  });

  it('agrees with the ledger legs', async () => {
    const [row] = await h.observer.$queryRaw<
      { usage: string; wallets: string; deferred: string }[]
    >`
      SELECT
        COALESCE(SUM(CASE WHEN g.to_account_id = 'platform:REVENUE_USAGE' THEN g.amount
                          WHEN g.from_account_id = 'platform:REVENUE_USAGE' THEN -g.amount END)
          FILTER (WHERE t.created_at >= ${from}), 0)::text AS usage,
        COALESCE(SUM((g.to_account_id LIKE 'wallet:%')::int * g.amount
                   - (g.from_account_id LIKE 'wallet:%')::int * g.amount), 0)::text AS wallets,
        COALESCE(SUM(CASE WHEN g.to_account_id = 'platform:SUBSCRIPTION_DEFERRED' THEN g.amount
                          WHEN g.from_account_id = 'platform:SUBSCRIPTION_DEFERRED' THEN -g.amount END)
          FILTER (WHERE t.created_at >= ${from}), 0)::text AS deferred
      FROM ledger_legs g JOIN ledger_transactions t ON t.id = g.transaction_id
      WHERE t.created_at < ${to}`;
    const { totals } = await report('day');
    // The account also carries write-offs, against WRITE_OFF; the report keeps them out of revenue.
    const collected = parseNanoUsd(totals.meteredUsage) - parseNanoUsd(totals.usageRefunds);
    expect(collected + parseNanoUsd(totals.writtenOff)).toBe(BigInt(row?.usage ?? '-1'));
    expect(totals.walletLiability).not.toBe('0.000000000');
    expect(parseNanoUsd(totals.walletLiability)).toBe(BigInt(row?.wallets ?? '-1'));
    // What the term cost is either earned or still owed.
    const own = (await report('day', `&workspaceId=${wsA}`)).totals;
    expect(own.subscriptionPayments).toBe('31.000000000');
    expect(BigInt(row?.deferred ?? '-1')).toBe(31n * USD);
    expect(parseNanoUsd(own.subscriptionRevenue) + parseNanoUsd(own.deferredRevenue)).toBe(
      31n * USD,
    );
  });

  it('shows each figure on the right row', async () => {
    const days = (await report('day')).rows;
    expect(days.map((r) => [r.key, r.usageRevenue, r.subscriptionRevenue])).toEqual([
      ['2031-03-01', '4.000000000', '0.000000000'],
      ['2031-03-02', '2.000000000', '0.500000000'],
      ['2031-03-03', '-2.000000000', '1.000000000'],
      ['2031-03-04', '0.000000000', '0.250000000'],
    ]);
    expect(days[1]).toMatchObject({ writtenOff: '0.500000000', pendingCostRecords: 1 });
    const rowsBy = async (by: string) =>
      new Map((await report(by)).rows.map((row) => [row.key, row]));
    const providers = await rowsBy('provider');
    expect(providers.get('provider_2')).toMatchObject({
      requests: 0,
      usageRevenue: '0.000000000',
      supplierCost: '0.100000000',
      grossMarginBps: null,
    });
    expect(providers.get('provider_1')?.supplierCost).toBe('3.000000000'); // 1 + 1.5 + 0.5
    const models = await rowsBy('model');
    expect(models.get(modelA)).toMatchObject({ requests: 2, usageRevenue: '3.000000000' });
    expect(models.get(modelB)).toMatchObject({ usageRevenue: '1.000000000' });
    const workspaces = await rowsBy('workspace');
    expect(workspaces.get(wsB)).toMatchObject({
      label: `Workspace ${wsB}`,
      usageRevenue: '0.000000000',
      promoUsage: '1.000000000',
    });
    // Owed at the end of the range: 100 - 3 of credit and 31 - 1.75 of service.
    expect(workspaces.get(wsA)).toMatchObject({
      subscriptionRevenue: '1.750000000',
      walletLiability: '97.000000000',
      deferredRevenue: '29.250000000',
    });
    const { rows, totals } = await report('workspace');
    const owed = (key: 'walletLiability' | 'deferredRevenue') =>
      rows.reduce((total, row) => total + parseNanoUsd(row[key] ?? '-1'), 0n);
    expect(owed('walletLiability')).toBe(parseNanoUsd(totals.walletLiability));
    expect(owed('deferredRevenue')).toBe(parseNanoUsd(totals.deferredRevenue));
    expect(days[0]).toMatchObject({ walletLiability: null, deferredRevenue: null });
  });

  it('is for operators, over at most a year', async () => {
    const url = '/api/admin/billing/report?groupBy=day';
    expect((await call(h, session(wsA), 'GET', url)).status).toBe(403);
    const file = '/api/admin/billing/report/export?groupBy=model';
    expect((await call(h, session(wsA), 'GET', file)).status).toBe(403);
    const csv = await call(h, operator, 'GET', `${file}&from=${FROM}&to=${TO}`);
    expect(csv.body).toContain(`${modelB},${modelB},2,`);
    const long = await call(h, operator, 'GET', `${url}&from=2029-01-01T00:00:00.000Z&to=${TO}`);
    expect(long.status).toBe(400);
  });
});
