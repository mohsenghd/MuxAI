// Test 15 — business reporting. The economics of an account against figures computed here, straight
// from the ledger legs, credit lots, usage attempts and expense entries.
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  supplyAccountEconomicsSchema,
  type AdminPlanDto,
  type AvailabilityView,
  type NormalizedUsage,
  type SubscriptionCheckoutDto,
} from '@muxai/contracts';
import {
  call,
  cents,
  expectReconciled,
  fund,
  id,
  operator,
  pricedModel,
  providerUsage,
  session,
  usd,
} from '../../billing/harness.ts';
import {
  addAccount,
  BASE,
  DAY,
  economicsOf,
  fixed,
  line,
  recordTerm,
  serveOn,
  startSupplyHarness,
  termInput,
  uniform,
  type SupplyHarness,
} from './harness.ts';

const START = new Date('2028-02-01T00:00:00Z');
const at = (day: number) => new Date(START.getTime() + day * DAY);
let h: SupplyHarness;
beforeAll(async () => {
  h = await startSupplyHarness();
  h.fakes.now = START;
});
afterAll(async () => {
  expect(await h.procurement.findDifferences()).toEqual([]);
  await expectReconciled(h);
  await h.close();
});

const nano = (value: string) => BigInt(value.replace('.', ''));
const money = (value: bigint) => {
  const digits = (value < 0n ? -value : value).toString().padStart(10, '0');
  return `${value < 0n ? '-' : ''}${digits.slice(0, -9)}.${digits.slice(-9)}`;
};
/** Round half up on exact integers. */
const half = (n: bigint, d: bigint) => {
  const scaled = 2n * n + d;
  const q = scaled / (2n * d);
  return scaled % (2n * d) < 0n ? q - 1n : q;
};

async function seatFor(ws: string, model: string): Promise<void> {
  const plan = await call<AdminPlanDto>(h, operator, 'POST', '/api/admin/plans', {
    name: id('Plan'),
    description: 'One seat',
    monthlyPrice: usd('30'),
    annualPrice: usd('300'),
    seatCount: 1,
    allowancePerSeat: usd('20'),
    allowedModels: [model],
    tools: [],
    rateLimits: [],
    renewalRule: 'MANUAL',
    apiCreditGrant: usd('0'),
  });
  const admin = session(ws);
  const checkout = await call<SubscriptionCheckoutDto>(h, admin, 'POST', '/api/subscriptions', {
    planId: plan.data.id,
    interval: 'MONTHLY',
  });
  await h.payments.submit(admin, checkout.data.payment.id, id('ref'));
  await h.payments.approve(operator, checkout.data.payment.id);
  const active = await h.subscriptions.get(admin, checkout.data.subscription.id);
  await h.subscriptions.assignSeat(admin, active.id, active.seats[0]?.id ?? '', 'ann');
}

it('Test 15: revenue, cost, margin and utilization match the rows', async () => {
  const account = addAccount(h);
  const other = addAccount(h);
  const term = termInput(
    account,
    [
      line('PURCHASE', '90', { currency: 'EUR', rateToUsd: '1.083' }),
      line('PROCUREMENT_TAX', '9.747', { currency: 'EUR', rateToUsd: '1.083' }),
      line('REFUND', '-3.333333333'),
    ],
    29,
    START,
  );
  await recordTerm(h, term);
  const invoice = await call(h, operator, 'POST', `${BASE}/expenses`, {
    kind: 'INCREMENTAL_USAGE',
    amount: '1.25',
    currency: 'USD',
    paidAt: at(0).toISOString(),
    accountId: account.id,
    termId: term.termId,
    recognition: 'IMMEDIATE',
    idempotencyKey: id('invoice'),
  });
  expect(invoice.status, invoice.body).toBe(201);
  const ALLOWANCE = 400_000_000n;
  const rate = await call(h, operator, 'POST', `${BASE}/cost-rates`, {
    accountId: account.id,
    termId: term.termId,
    allowance: ALLOWANCE.toString(),
    allowanceUnit: 'TOKENS_TOTAL',
    targetUtilizationBps: 7_000,
  });
  expect(rate.status, rate.body).toBe(201);

  const [chat, code] = [await pricedModel(h), await pricedModel(h, uniform(2_000_000_000n))];
  const [paying, promo, seat] = [id('ws'), id('ws'), id('ws')];
  await fund(h, paying, 20_000);
  await fund(h, promo, 5_000);
  await call(h, operator, 'POST', '/api/admin/billing/grants', {
    workspaceId: promo,
    kind: 'PROMO',
    amount: usd('4'),
    expiresAt: at(400).toISOString(),
    idempotencyKey: id('grant'),
  });
  await seatFor(seat, chat);

  const wasted: NormalizedUsage = providerUsage({ inputTokens: 700_000, outputTokens: 11 });
  const fee = { landedUnitCosts: uniform(30_000_000n) };
  const requests = [
    { ws: paying, model: chat, usdCents: 1_500, attempts: [fixed(account.id, fee)] },
    // Failed here with some usage, served by the other account: revenue there, usage and fee here.
    {
      ws: paying,
      model: code,
      usdCents: 900,
      attempts: [fixed(account.id, { ...fee, result: 'error', usage: wasted }), fixed(other.id)],
    },
    {
      ws: paying,
      model: code,
      usdCents: 2_100,
      attempts: [fixed(other.id, { result: 'error', usage: wasted }), fixed(account.id)],
    },
    { ws: promo, model: chat, usdCents: 1_000, attempts: [fixed(account.id)] },
    {
      ws: seat,
      model: chat,
      usdCents: 700,
      attempts: [fixed(account.id)],
      by: { funding: 'subscription' as const, principal: session(seat, { userId: 'ann' }) },
    },
  ];
  const records = [];
  for (const [index, request] of requests.entries()) {
    h.fakes.now = new Date(at(3 + index).getTime() + 7_200_000);
    records.push(await serveOn(h, request));
  }
  const refund = await call(
    h,
    operator,
    'POST',
    `/api/admin/billing/usage/${records[0]!.id}/refund`,
    { amount: '1.75', reason: 'bad answer', idempotencyKey: id('refund') },
  );
  expect(refund.status, refund.body).toBeLessThan(300);

  const NOW = at(10);
  h.fakes.now = NOW;
  const window = {
    definitionId: 'quota_1',
    scope: 'ACCOUNT',
    scopeId: account.id,
    unit: 'TOKENS_TOTAL',
    windowKind: 'FIXED',
    allowance: 50_000_000n,
    consumed: 12_500_000n,
    reserved: 500_000n,
    available: 37_000_000n,
    nextResetAt: at(11).toISOString(),
    usageSource: 'SUPPLIER_REPORTED',
    confidence: 'CONFIRMED',
    stale: false,
  };
  h.capacity.set(account.id, {
    accountId: account.id,
    admits: true,
    windows: [window],
    tightest: { definitionId: 'quota_1', remaining: 37_000_000n, utilizationBps: 2_500 },
    confidence: 'CONFIRMED',
    holds: [],
  } as unknown as AvailabilityView);

  // ---------------------------------------------------------------- the same from the rows
  const attempts = await h.prisma.usageAttempt.findMany({
    where: { supplyAccountId: account.id },
    include: { usageRecord: true },
  });
  expect(attempts).toHaveLength(5);
  const served = attempts.filter((a) => a.result === 'success').map((a) => a.usageRecord);
  let revenue = 0n;
  let promoUsage = 0n;
  let seatValue = 0n;
  for (const record of served) {
    const transactions = await h.prisma.ledgerTransaction.findMany({
      where: { relatedRequestId: record.requestId },
      include: { legs: true },
    });
    const legs = transactions.flatMap((t) => t.legs);
    const sum = (key: 'toAccountId' | 'fromAccountId') =>
      legs
        .filter((leg) => leg[key] === 'platform:REVENUE_USAGE')
        .reduce((total, leg) => total + leg.amount, 0n);
    const collected = sum('toAccountId') - sum('fromAccountId');
    if (record.funding === 'SUBSCRIPTION') {
      expect(collected).toBe(0n); // an allowance brings no usage revenue
      seatValue += record.charged;
    } else if (record.workspaceId === promo) {
      promoUsage += nano('4.000000000'); // the grant is spent first
      revenue += collected - nano('4.000000000');
    } else revenue += collected;
  }
  const quantities = attempts.map((a) => a.usage as unknown as NormalizedUsage);
  const tokens = quantities.reduce(
    (sum, u) =>
      sum + BigInt(u.inputTokens + u.cachedInputTokens + u.cacheWriteTokens + u.outputTokens),
    0n,
  );
  expect(tokens).toBe(BigInt(cents(1_500 + 1_000 + 700) + cents(2_100) + 700_011));
  const fees = attempts.reduce((sum, a) => sum + (a.supplierCost ?? 0n), 0n);
  const entries = await h.prisma.supplyExpense.findMany({ where: { accountId: account.id } });
  const amounts = (...kinds: string[]) =>
    entries.filter((e) => kinds.includes(e.kind)).reduce((sum, e) => sum + e.amount, 0n);
  const purchase = amounts('PURCHASE', 'RENEWAL');
  expect(purchase).toBe(nano('97.470000000'));
  const landed = purchase + amounts('PROCUREMENT_TAX', 'REFUND');
  const recognized = (landed * 10n) / 29n;
  const incremental = amounts('INCREMENTAL_USAGE') + fees;
  const profit = revenue - recognized - incremental;

  const report = supplyAccountEconomicsSchema
    .strict()
    .parse(await economicsOf(h, account.id, '?targetMarginBps=4000'));
  expect(report.actual).toEqual({
    purchaseCost: money(purchase),
    landedCost: money(landed),
    recognizedExpense: money(recognized),
    incrementalExpense: money(incremental),
    attributedNetRevenue: money(revenue),
    promoUsage: money(promoUsage),
    subscriptionUsageValue: money(seatValue),
    grossProfit: money(profit),
    grossMarginBps: Number(half(profit * 10_000n, revenue)),
    returnOnCostBps: Number(half(profit * 10_000n, landed)),
    pendingCostRecords: 0,
    consumedTokens: tokens.toString(),
    usageSource: 'MEASURED',
    confidence: 'HIGH',
    unknownUsageAttempts: 0,
    grossProfitBasis: 'FULL',
    costPerMillionTokens: money(half(recognized * 1_000_000n, tokens)),
    revenuePerMillionTokens: money(half(revenue * 1_000_000n, tokens)),
  });
  expect(revenue).toBe(nano('61.250000000')); // 15 - 1.75 + 42 (2,100 cents of tokens at $2) + 6
  expect(report.targets).toEqual({
    breakEvenRevenue: money(landed),
    targetMarginBps: 4_000,
    targetRevenue: money((landed * 10_000n + 5_999n) / 6_000n),
  });
  expect(report.utilization).toEqual({
    termId: term.termId,
    unit: 'TOKENS_TOTAL',
    allowance: ALLOWANCE.toString(),
    consumed: tokens.toString(),
    remaining: (ALLOWANCE - tokens).toString(),
    utilizationBps: Number(half(tokens * 10_000n, ALLOWANCE)),
    usageSource: 'MEASURED',
    confidence: 'HIGH',
  });
  expect(report.capacity).toEqual({
    admits: true,
    confidence: 'CONFIRMED',
    governing: {
      definitionId: 'quota_1',
      unit: 'TOKENS_TOTAL',
      allowance: '50000000',
      consumed: '12500000',
      reserved: '500000',
      remaining: '37000000',
      utilizationBps: 2_500,
      resetsAt: at(11).toISOString(),
      usageSource: 'SUPPLIER_REPORTED',
      confidence: 'CONFIRMED',
      stale: false,
    },
  });

  // Everything happened within the last seven days, so 7 days of pace go on for 19 more.
  const ahead = (value: bigint) => value + (value * 19n) / 7n;
  const endRevenue = ahead(revenue);
  const endProfit = endRevenue - landed - ahead(fees) - amounts('INCREMENTAL_USAGE');
  expect(report.forecastUnavailable).toBeNull();
  expect(report.forecast).toEqual({
    basis: 'TRAILING_DAILY_AVERAGE',
    termId: term.termId,
    termEndsAt: at(29).toISOString(),
    observedFrom: at(3).toISOString(),
    daysRemaining: 19,
    averageDailyTokens: half(tokens, 7n).toString(),
    estimatedUnusedUnits: (ALLOWANCE - ahead(tokens)).toString(),
    estimatedUnusedBps: Number(half((ALLOWANCE - ahead(tokens)) * 10_000n, ALLOWANCE)),
    projectedRevenue: money(endRevenue),
    projectedGrossProfit: money(endProfit),
    grossProfitBasis: 'FULL',
    projectedGrossMarginBps: Number(half(endProfit * 10_000n, endRevenue)),
  });
  expect(await economicsOf(h, account.id, `?termId=${term.termId}&targetMarginBps=4000`)).toEqual({
    ...report,
    termId: term.termId,
  });

  // The other account keeps what it earned; together they have every cent once.
  const rest = await economicsOf(h, other.id);
  expect(rest.actual.attributedNetRevenue).toBe('18.000000000');
  expect(rest).toMatchObject({
    utilization: null,
    capacity: null,
    forecast: null,
    forecastUnavailable: 'NO_CURRENT_TERM',
    actual: { recognizedExpense: '0.000000000', returnOnCostBps: null },
  });
});

it('says nothing it cannot know: no usage, no history, no answer of the engine', async () => {
  h.fakes.now = at(10);
  const account = addAccount(h);
  const input = termInput(account, [line('PURCHASE', '20')], 20, at(10));
  await recordTerm(h, input);
  const first = await economicsOf(h, account.id);
  expect(first).toMatchObject({
    actual: {
      consumedTokens: '0',
      costPerMillionTokens: null,
      revenuePerMillionTokens: null,
      grossMarginBps: null,
    },
    targets: { targetMarginBps: (await h.settings.get()).defaultTargetMarginBps },
    utilization: null,
    capacity: null,
    forecast: null,
    forecastUnavailable: 'NOT_ENOUGH_DATA',
  });
  // Two idle days later the pace is known to be zero, and the ratio still has no denominator.
  h.fakes.now = at(12);
  expect((await economicsOf(h, account.id)).forecast).toMatchObject({
    averageDailyTokens: '0',
    estimatedUnusedUnits: null,
    projectedRevenue: '0.000000000',
    projectedGrossProfit: '-20.000000000',
    projectedGrossMarginBps: null,
  });
  // An attempt without usage is counted as unknown, not as zero consumption.
  const ws = id('ws');
  await fund(h, ws, 1_000);
  const served = fixed(account.id);
  const model = await pricedModel(h);
  await serveOn(h, { ws, model, usdCents: 100, attempts: [served], known: false });
  expect((await economicsOf(h, account.id)).actual).toMatchObject({
    consumedTokens: '0',
    unknownUsageAttempts: 1,
    usageSource: 'MEASURED',
    confidence: 'LOW',
  });
});
