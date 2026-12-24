// Phase 3: bundles, capped overflow, balances of sellers, what an account can still cost, and the
// comparison of journal, customer charges and the seller's evidence. All of it in 2033.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  emptyUsage,
  type NormalizedUsage,
  type ReconciliationHoldDto,
  type ReconciliationUsageDto,
  type RouteAttempt,
  type SupplierBalanceReport,
  type SupplyAccountSummary,
  type SupplyCostExposureDto,
  type SupplyCostRateDto,
  type SupplyMarginBreachesDto,
  type SupplyPeriodAllocationDto,
  type SupplyProcurementPlanDto,
  type SupplyReconciliationDto,
  type SupplyThreeWayDto,
  type UnitPrices,
} from '@muxai/contracts';
import { marginUnitCosts, type RouteCandidate } from '@muxai/gateway';
import { AllocationsService } from '../../../src/domains/supply/economics/allocations.service.ts';
import {
  SUPPLY_BALANCE_PORT,
  type SupplyBalancePort,
} from '../../../src/domains/supply/economics/balance-port.ts';
import { TermRatesService } from '../../../src/domains/supply/economics/term-rates.service.ts';
import {
  attempt,
  call,
  expectReconciled,
  operator,
  pricedModel,
  providerUsage,
  USD,
} from '../../billing/harness.ts';
import { closeOpenOverflows } from '../open-overflows.ts';
import {
  addAccount,
  BASE,
  DAY,
  economicsOf,
  fixed,
  fundedWorkspace,
  line,
  read,
  recordTerm,
  serveOn,
  startSupplyHarness,
  termInput,
  uniform,
  type SupplyHarness,
} from './harness.ts';

let h: SupplyHarness;
let model: string;
let balances: SupplyBalancePort;
const ADMIN = '/api/admin/billing';
const START = new Date('2033-04-01T00:00:00.000Z');
const at = (days: number, ms = 0) => new Date(START.getTime() + days * DAY + ms);
/** $3 per 1M tokens beyond the prepaid amount. */
const METERED: UnitPrices = uniform(3n * USD);

beforeAll(async () => {
  h = await startSupplyHarness();
  h.fakes.now = START;
  model = await pricedModel(h, uniform(USD));
  balances = h.app.get<SupplyBalancePort>(SUPPLY_BALANCE_PORT);
});
afterAll(async () => {
  await closeOpenOverflows(h.app, operator);
  await h.close();
});

/** Nothing but the $120 of April, bought on its first day. */
async function april(mode: 'BUNDLE' | 'FIXED' | 'HYBRID', price = '120') {
  h.fakes.now = START;
  const account = addAccount(h, { commercialMode: mode });
  const input = termInput(account, [line('PURCHASE', price)], 30, START);
  await recordTerm(h, input);
  return { account, input };
}

const overage = (over: Partial<NonNullable<RouteAttempt['overage']>>) => ({
  overage: {
    split: 'KNOWN' as const,
    usage: null,
    heldCost: 90_000_000n,
    unitCosts: METERED,
    ...over,
  },
});
const beyond = (tokens: number): NormalizedUsage => ({
  ...emptyUsage('provider'),
  outputTokens: tokens,
});

describe('A8: a term of $120 with $230 of attributed net revenue', () => {
  it('gives $110 and 47.83 %, however often the month is closed and reported', async () => {
    const { account, input } = await april('FIXED');
    const ws = await fundedWorkspace(h, 23_000);
    h.fakes.now = at(10);
    for (const usdCents of [10_000, 13_000])
      await serveOn(h, { ws, model, usdCents, attempts: [fixed(account.id)] });

    h.fakes.now = at(30, 7_200_000);
    await recordTerm(h, input); // the same purchase arrives again
    const allocations = h.app.get(AllocationsService);
    expect(await allocations.close(account.id, START)).toBe(true);
    expect(await allocations.close(account.id, START)).toBe(false);
    const both = await Promise.all([
      allocations.close(account.id, START),
      allocations.close(account.id, START),
    ]);
    expect(both).toEqual([false, false]);

    const period = `?from=${START.toISOString()}&to=${at(30).toISOString()}`;
    for (let time = 0; time < 2; time += 1) {
      const { actual } = await economicsOf(h, account.id);
      expect(actual).toMatchObject({
        landedCost: '120.000000000',
        recognizedExpense: '120.000000000',
        incrementalExpense: '0.000000000',
        attributedNetRevenue: '230.000000000',
        grossProfit: '110.000000000',
        grossMarginBps: 4_783,
      });
      const month = await read<SupplyPeriodAllocationDto>(
        h,
        `/accounts/${account.id}/allocations?period=2033-04`,
      );
      expect(month).toMatchObject({ state: 'CLOSED', recognizedExpense: '120.000000000' });
      const sides = await read<SupplyThreeWayDto>(
        h,
        `/accounts/${account.id}/reconciliation${period}`,
      );
      expect(sides.revenue).toMatchObject({
        journal: '230.000000000',
        charges: '230.000000000',
        difference: '0.000000000',
        paid: '230.000000000',
        requests: 2,
        differingCount: 0,
      });
      expect(sides.cost).toMatchObject({
        recognizedFixed: '120.000000000',
        invoicedUsage: '0.000000000',
        bookedUsage: '0.000000000',
      });
    }
    // From the rows themselves: one expense, and the closed month carries it once.
    const [row] = await h.prisma.$queryRaw<{ expenses: bigint; nano: string; month: string }[]>`
      SELECT COUNT(*) AS expenses, SUM(amount)::text AS nano,
             (SELECT SUM(allocated_cost)::text FROM supply_revenue_allocations
               WHERE account_id = ${account.id}) AS month
      FROM supply_expenses WHERE account_id = ${account.id}`;
    expect(row).toEqual({ expenses: 1n, nano: '120000000000', month: '120000000000' });
  });
});

describe('a bundle', () => {
  it('is booked once, recognized by time, and never by a request', async () => {
    const { account } = await april('BUNDLE');
    const ws = await fundedWorkspace(h, 1_000);
    h.fakes.now = at(10);
    for (let n = 0; n < 5; n += 1)
      await serveOn(h, { ws, model, usdCents: 100, attempts: [fixed(account.id)] });
    expect((await economicsOf(h, account.id)).actual).toMatchObject({
      landedCost: '120.000000000',
      recognizedExpense: '40.000000000',
      incrementalExpense: '0.000000000',
    });
    expect(await h.prisma.supplyExpense.count({ where: { accountId: account.id } })).toBe(1);
  });

  it('is planned as something to buy, never as a renewal', async () => {
    const plan = { commercialMode: 'BUNDLE', planId: 'plan_2033' } as const;
    h.fakes.now = START;
    const [bundle, subscription] = [
      addAccount(h, plan),
      addAccount(h, { ...plan, commercialMode: 'FIXED' }),
    ];
    for (const account of [bundle, subscription]) {
      const term = termInput(account, [line('PURCHASE', '120')], 90, START);
      await recordTerm(h, term);
      const published = await call(h, operator, 'POST', `${BASE}/cost-rates`, {
        accountId: account.id,
        termId: term.termId,
        allowance: '9000000',
        allowanceUnit: 'TOKENS_TOTAL',
        targetUtilizationBps: 10_000,
      });
      expect(published.status, published.body).toBe(201);
    }
    const ws = await fundedWorkspace(h, 1_000);
    h.fakes.now = at(9);
    for (const { id } of [bundle, subscription])
      await serveOn(h, { ws, model, usdCents: 90, attempts: [fixed(id)] });
    h.fakes.now = at(10);
    const { renewals, groups } = await read<SupplyProcurementPlanDto>(
      h,
      '/procurement/plan?horizonDays=90',
    );
    expect(renewals.items.map((item) => item.accountId)).toContain(subscription.id);
    expect(renewals.items.map((item) => item.accountId)).not.toContain(bundle.id);
    const of = (id: string) => groups.find((group) => group.accountIds.includes(id))!;
    expect(of(bundle.id)).toMatchObject({ bundle: true, accountIds: [bundle.id] });
    expect(of(subscription.id).accountIds).toEqual([subscription.id]);
    expect(of(subscription.id)).not.toHaveProperty('bundle');
    // 9M less 0.9M is there at once; the subscription gives its rest over the 80 days left.
    expect(of(bundle.id).forecast.availableUnits).toBe('8100000');
    expect(of(bundle.id).recommendation.inputs.unitsPerSubscription).toBe('9000000');
  });
});

describe('the metered rate beyond the prepaid amount', () => {
  it('is published with the card, answered to the router and kept by the next term', async () => {
    const { account, input } = await april('HYBRID');
    const body = {
      accountId: account.id,
      termId: input.termId,
      allowance: '100000000',
      allowanceUnit: 'TOKENS_TOTAL',
      targetUtilizationBps: 6_000,
    };
    const at0 = () => h.costs.effectiveUnitCosts(account.id, model, h.fakes.now!);
    await call(h, operator, 'POST', `${BASE}/cost-rates`, body);
    expect(await at0()).not.toHaveProperty('overflowUnitCosts');

    h.fakes.now = at(0, 1_000);
    const { status, data } = await call<SupplyCostRateDto[]>(
      h,
      operator,
      'POST',
      `${BASE}/cost-rates`,
      {
        ...body,
        overflowUnitCosts: { input: '0.6', cachedInput: '0.11', cacheWrite: '0', output: '2.2' },
      },
    );
    expect(status).toBe(201);
    const rate = {
      input: 600_000_000n,
      cachedInput: 110_000_000n,
      cacheWrite: 0n,
      output: 2_200_000_000n,
    };
    expect(data[0]?.overflowUnitCosts).toMatchObject({ input: '0.600000000' });
    expect((await at0())?.overflowUnitCosts).toEqual(rate);

    // The next term costs more: a new planning rate, the seller's metered rate stays.
    await recordTerm(h, termInput(account, [line('RENEWAL', '240')], 30, at(30)));
    h.fakes.now = at(30, 1);
    const next = await at0();
    expect(next?.unitCosts.input).toBe(4n * USD);
    expect(next?.overflowUnitCosts).toEqual(rate);
  });
});

describe('a request that goes beyond the bundle', () => {
  it('pays the metered rate for the part beyond it, once, and only for that part', async () => {
    const { account } = await april('HYBRID');
    const ws = await fundedWorkspace(h, 1_000);
    h.fakes.now = at(10);
    // 1M tokens, 250,000 of them beyond: $0.75. The rest is planned at $0.40 per 1M: $0.30.
    const record = await serveOn(h, {
      ws,
      model,
      usdCents: 100,
      attempts: [fixed(account.id, overage({ usage: beyond(250_000) }))],
    });
    expect(record).toMatchObject({
      supplierCost: 750_000_000n,
      knownSupplierCost: 750_000_000n,
      grossProfit: 250_000_000n,
      reconciliation: 'NONE',
    });
    expect(record.attempts[0]).toMatchObject({
      overflowSplit: 'KNOWN',
      overflowCost: 750_000_000n,
      supplierCost: 750_000_000n,
      allocatedCost: 300_000_000n,
      overflowExposure: null,
    });
    // The settlement arrives again, now with another split: the first one stands.
    await h.billing.settle({
      reservationId: record.reservationId,
      usage: providerUsage({ outputTokens: 1_000_000 }),
      outcome: 'completed',
      attempts: [fixed(account.id, overage({ usage: beyond(900_000) }))],
    });
    expect(
      await h.prisma.usageAttempt.findMany({ where: { usageRecordId: record.id } }),
    ).toMatchObject([{ overflowCost: 750_000_000n }]);
    expect(await h.prisma.supplyExpense.count({ where: { accountId: account.id } })).toBe(1);

    const { actual, planning } = await economicsOf(h, account.id);
    expect(actual).toMatchObject({
      recognizedExpense: '40.000000000',
      incrementalExpense: '0.750000000',
      attributedNetRevenue: '1.000000000',
      consumedTokens: '1000000',
      pendingCostRecords: 0,
    });
    expect(planning.allocatedCost).toBe('0.300000000');
  });

  it('adds the usual fees to the prepaid part only', async () => {
    const { account } = await april('HYBRID');
    const ws = await fundedWorkspace(h, 1_000);
    const { attempts } = await serveOn(h, {
      ws,
      model,
      usdCents: 100,
      attempts: [
        fixed(account.id, {
          landedUnitCosts: uniform(100_000_000n),
          ...overage({ usage: beyond(250_000) }),
        }),
      ],
    });
    // $0.75 metered and $0.10 per 1M on the other 750,000.
    expect(attempts[0]).toMatchObject({
      supplierCost: 825_000_000n,
      overflowCost: 750_000_000n,
    });
  });

  it('is prepaid in full with split NONE or without a word about it', async () => {
    const { account } = await april('HYBRID');
    const ws = await fundedWorkspace(h, 1_000);
    for (const [over, overflowSplit] of [
      [overage({ split: 'NONE' }), 'NONE'],
      [{}, null],
    ] as const) {
      const { attempts } = await serveOn(h, {
        ws,
        model,
        usdCents: 100,
        attempts: [fixed(account.id, over)],
      });
      expect(attempts[0]).toMatchObject({
        overflowSplit,
        supplierCost: 0n,
        allocatedCost: 400_000_000n,
        overflowCost: null,
      });
    }
  });

  it.each([
    ['nobody knows the split', { split: 'UNKNOWN' as const }],
    ['the part is larger than the whole', { usage: beyond(1_000_001) }],
    ['the part is missing', { usage: null }],
  ])('books nothing and shows the worst case when %s', async (_name, over) => {
    const { account } = await april('HYBRID');
    const ws = await fundedWorkspace(h, 1_000);
    h.fakes.now = at(10);
    const record = await serveOn(h, {
      ws,
      model,
      usdCents: 100,
      attempts: [fixed(account.id, overage(over))],
    });
    expect(record).toMatchObject({
      charged: USD, // the customer pays the price, whatever the seller does
      supplierCost: null,
      knownSupplierCost: 0n,
      reconciliation: 'PENDING',
    });
    expect(record.reconciliationReasons).toContain('OVERAGE_SPLIT_UNKNOWN');
    // At most all of the 1M tokens were metered.
    expect(record.attempts[0]).toMatchObject({
      overflowSplit: 'UNKNOWN',
      overflowExposure: 3n * USD,
      allocatedCost: null,
    });
    const exposure = await read<SupplyCostExposureDto>(h, `/accounts/${account.id}/exposure`);
    expect(exposure.overflow).toMatchObject({
      booked: '0.000000000',
      openRequests: 1,
      openExposure: '3.000000000',
    });
    expect((await economicsOf(h, account.id)).actual).toMatchObject({
      incrementalExpense: '0.000000000',
      pendingCostRecords: 1,
      grossMarginBps: null,
    });

    // The seller's bill says $1.20: that is the cost, and nothing is open any more.
    const decided = await call(
      h,
      operator,
      'POST',
      `/api/admin/billing/reconciliation/usage/${record.id}/resolve`,
      { supplierCost: '1.2', collectUncharged: false, reason: 'per invoice' },
    );
    expect(decided.status, decided.body).toBeLessThan(300);
    const after = await read<SupplyCostExposureDto>(h, `/accounts/${account.id}/exposure`);
    expect(after.overflow).toMatchObject({ openRequests: 0, openExposure: '0.000000000' });
    expect((await economicsOf(h, account.id)).actual).toMatchObject({
      incrementalExpense: '1.200000000',
      pendingCostRecords: 0,
    });
  });

  it("takes the hold as the worst case when the usage is not the seller's", async () => {
    const { account } = await april('HYBRID');
    const ws = await fundedWorkspace(h, 1_000);
    const { attempts } = await serveOn(h, {
      ws,
      model,
      usdCents: 100,
      known: false,
      attempts: [fixed(account.id, overage({ split: 'UNKNOWN', heldCost: 7n * USD }))],
    });
    expect(attempts[0]).toMatchObject({ overflowExposure: 7n * USD, supplierCost: null });
  });

  it('costs nothing when it never left or was refused', async () => {
    const { account } = await april('HYBRID');
    const ws = await fundedWorkspace(h, 1_000);
    const never = { result: 'error' as const, reachedProvider: false, usage: null };
    const refused = { result: 'rate_limited' as const, usage: null };
    const { attempts, supplierCost } = await serveOn(h, {
      ws,
      model,
      usdCents: 100,
      attempts: [
        fixed(account.id, { ...never, ...overage({ split: 'UNKNOWN' }) }),
        fixed(account.id, { ...refused, ...overage({ split: 'NONE' }) }),
        attempt({ landedUnitCosts: uniform(100_000_000n) }),
      ],
    });
    expect(attempts.map((a) => a.supplierCost)).toEqual([0n, 0n, 100_000_000n]);
    expect(supplierCost).toBe(100_000_000n);
  });

  it('is not storable as booked and open at once', async () => {
    const { account } = await april('HYBRID');
    const ws = await fundedWorkspace(h, 1_000);
    const { attempts } = await serveOn(h, {
      ws,
      model,
      usdCents: 100,
      attempts: [fixed(account.id, overage({ split: 'UNKNOWN' }))],
    });
    const { id } = attempts[0]!;
    await expect(
      h.prisma.usageAttempt.update({ where: { id }, data: { supplierCost: 1n } }),
    ).rejects.toThrow();
    await expect(
      h.prisma.usageAttempt.update({ where: { id }, data: { overflowCost: 1n } }),
    ).rejects.toThrow();
  });
});

describe('balances a seller reports', () => {
  const report = (reportedAt: Date, ...lines: [string, string][]): SupplierBalanceReport => ({
    source: 'supplier',
    reportedAt: reportedAt.toISOString(),
    available: true,
    balances: lines.map(([currency, total]) => ({
      currency,
      total,
      granted: null,
      toppedUp: total,
    })),
  });

  it('keeps every currency exactly as it was sent, once per report', async () => {
    const { account } = await april('HYBRID');
    const sent = report(START, ['CNY', '110.00'], ['USD', '-0.10']);
    expect(await balances.record(account.id, sent)).toEqual({ recorded: true });
    expect(await balances.record(account.id, sent)).toEqual({ recorded: false });
    expect((await balances.latest([account.id])).get(account.id)).toEqual(sent);
    const { balance } = await read<SupplyCostExposureDto>(h, `/accounts/${account.id}/exposure`);
    expect(balance).toEqual(sent);
    // An older report that arrives late is kept and is not the newest.
    await balances.record(account.id, report(at(-1), ['CNY', '200.00']));
    expect((await balances.latest([account.id])).get(account.id)).toEqual(sent);
  });

  it('is read inside a transaction through its handle', async () => {
    const { account } = await april('HYBRID');
    const sent = report(START, ['USD', '4.20']);
    await expect(
      h.prisma.$transaction(async (transaction) => {
        await balances.record(account.id, sent, { transaction });
        const inside = await balances.latest([account.id], { transaction });
        expect(inside.get(account.id)).toEqual(sent);
        expect((await balances.latest([account.id])).size).toBe(0); // not committed
        throw new Error('undone');
      }),
    ).rejects.toThrow('undone');
    expect((await balances.latest([account.id])).size).toBe(0);
  });

  it('refuses what is no decimal or names a currency twice, and stores nothing of it', async () => {
    const { account } = await april('HYBRID');
    for (const bad of [
      report(START, ['CNY', '1e2']),
      report(START, ['CNY', '1'], ['CNY', '2']),
      report(START, ['yuan', '1']),
      { ...report(START, ['CNY', '1']), reportedAt: 'yesterday' },
    ])
      await expect(balances.record(account.id, bad)).rejects.toMatchObject({
        code: 'INVALID_BALANCE_REPORT',
      });
    expect(await h.prisma.supplyBalanceSnapshot.count({ where: { accountId: account.id } })).toBe(
      0,
    );
  });

  it('cannot be changed or deleted', async () => {
    const { account } = await april('HYBRID');
    await balances.record(account.id, report(START, ['USD', '5']));
    const where = { accountId: account.id };
    await expect(
      h.prisma.supplyBalanceSnapshot.updateMany({ where, data: { available: false } }),
    ).rejects.toThrow();
    await expect(
      h.prisma.supplyBalanceLine.updateMany({ where: { snapshot: where }, data: { total: '6' } }),
    ).rejects.toThrow();
  });

  it('is compared in USD only, and not across a top-up', async () => {
    const { account } = await april('HYBRID');
    const ws = await fundedWorkspace(h, 1_000);
    await balances.record(account.id, report(at(1), ['USD', '20.00'], ['CNY', '100']));
    h.fakes.now = at(2);
    await serveOn(h, {
      ws,
      model,
      usdCents: 100,
      attempts: [fixed(account.id, overage({ usage: beyond(250_000) }))],
    });
    await balances.record(account.id, report(at(3), ['USD', '19.25'], ['CNY', '90']));
    h.fakes.now = at(4);
    const sides = () => read<SupplyThreeWayDto>(h, `/accounts/${account.id}/reconciliation`);
    expect((await sides()).balance).toEqual([
      expect.objectContaining({
        currency: 'CNY',
        decrease: '10',
        status: 'OTHER_CURRENCY',
        difference: null,
      }),
      expect.objectContaining({
        currency: 'USD',
        opening: '20',
        closing: '19.25',
        decrease: '0.75',
        booked: '0.750000000',
        status: 'COMPARED',
        difference: '0.000000000',
      }),
    ]);
    // Fifty cents nobody booked.
    await balances.record(account.id, report(at(3, 1), ['USD', '18.75']));
    const found = await sides();
    expect(found.balance[1]).toMatchObject({ status: 'COMPARED', difference: '0.500000000' });
    expect(found.state).toBe('DIFFERENCES');
    await balances.record(account.id, report(at(3, 2), ['USD', '68.75']));
    expect((await sides()).balance[1]).toMatchObject({
      status: 'TOPPED_UP',
      increase: '50',
      difference: null,
    });
  });
});

describe('a stated cost above the worst case', () => {
  type Row = ReconciliationUsageDto & ReconciliationHoldDto;
  const listed = async (kind: 'usage' | 'holds', requestId: string) => {
    const { data } = await call<Row[]>(
      h,
      operator,
      'GET',
      `${ADMIN}/reconciliation/${kind}?limit=100`,
    );
    return data.find((row) => row.requestId === requestId);
  };
  const resolve = (path: string, body: object) =>
    call(h, operator, 'POST', `${ADMIN}/reconciliation/${path}/resolve`, {
      reason: 'invoice',
      ...body,
    });

  it('is refused until the operator confirms it, and the bound stands in the list', async () => {
    const { account } = await april('HYBRID');
    const ws = await fundedWorkspace(h, 1_000);
    const open = overage({ split: 'UNKNOWN' });
    const { id: record, requestId } = await serveOn(h, {
      ws,
      model,
      usdCents: 100,
      attempts: [
        attempt({
          result: 'error',
          landedUnitCosts: uniform(USD),
          usage: providerUsage({ outputTokens: 100_000 }),
        }),
        fixed(account.id, open),
      ],
    });
    // $3.00 for 1M tokens at the metered rate, and the $0.10 of the attempt before.
    expect(await listed('usage', requestId)).toMatchObject({
      overflowExposure: '3.000000000',
      supplierCostBound: '3.100000000',
    });
    const state = () =>
      h.prisma.usageRecord.findUniqueOrThrow({
        where: { id: record },
        include: { attempts: true },
      });
    const before = await state();
    const refused = await resolve(`usage/${record}`, { supplierCost: '3.100000001' });
    expect(refused.status).toBe(409);
    expect(JSON.parse(refused.body)).toMatchObject({
      error: {
        code: 'SUPPLIER_COST_ABOVE_BOUND',
        details: { supplierCostBound: '3.100000000' },
      },
    });
    expect(await state()).toEqual(before);

    const confirmed = await resolve(`usage/${record}`, {
      supplierCost: '3.100000001',
      confirmAboveBound: true,
    });
    expect(confirmed.status, confirmed.body).toBe(200);
    expect(await state()).toMatchObject({ supplierCost: 3_100_000_001n });
    expect(h.fakes.audits.at(-1)).toMatchObject({ metadata: { aboveBound: true } });
  });

  it('is booked without a question up to the bound itself', async () => {
    const { account } = await april('HYBRID');
    const ws = await fundedWorkspace(h, 1_000);
    const attempts = [fixed(account.id, overage({ split: 'UNKNOWN' }))];
    const { id: record } = await serveOn(h, { ws, model, usdCents: 100, attempts });
    expect((await resolve(`usage/${record}`, { supplierCost: '3' })).status).toBe(200);
    expect(h.fakes.audits.at(-1)?.metadata).not.toHaveProperty('aboveBound');
  });

  it('counts for a parked hold as well', async () => {
    const { account } = await april('HYBRID');
    const ws = await fundedWorkspace(h, 1_000);
    const attempts = [fixed(account.id, overage({ split: 'UNKNOWN', heldCost: 7n * USD }))];
    const { requestId, reservationId } = await serveOn(h, {
      ws,
      model,
      usdCents: 100,
      known: false,
      attempts,
    });
    expect(await listed('holds', requestId)).toMatchObject({
      overflowExposure: '7.000000000',
      supplierCostBound: '7.000000000',
    });
    const release = { action: 'release', supplierCost: '8' };
    const path = `holds/${reservationId}`;
    expect((await resolve(path, release)).status).toBe(409);
    expect((await listed('holds', requestId))?.reservationId).toBe(reservationId);
    expect((await resolve(path, { ...release, confirmAboveBound: true })).status).toBe(200);
  });

  it('has no bound while another attempt is open too, or when no overflow is', async () => {
    const { account } = await april('HYBRID');
    const ws = await fundedWorkspace(h, 1_000);
    const unpriced = attempt({
      result: 'error',
      landedUnitCosts: null,
      usage: providerUsage({ outputTokens: 1 }),
    });
    const both = [unpriced, fixed(account.id, overage({ split: 'UNKNOWN' }))];
    const first = await serveOn(h, { ws, model, usdCents: 100, attempts: both });
    expect(await listed('usage', first.requestId)).toMatchObject({
      overflowExposure: '3.000000000',
      supplierCostBound: null,
    });
    expect((await resolve(`usage/${first.id}`, { supplierCost: '50' })).status).toBe(200);
    const second = await serveOn(h, {
      ws,
      model,
      usdCents: 100,
      attempts: [attempt({ landedUnitCosts: null })],
    });
    expect(await listed('usage', second.requestId)).toMatchObject({
      overflowExposure: null,
      supplierCostBound: null,
    });
    expect((await resolve(`usage/${second.id}`, { supplierCost: '50' })).status).toBe(200);
  });
});

describe('the margin of an account that may go beyond its bundle', () => {
  it('is judged at the metered rate where that is dearer, only while overflow is authorized', async () => {
    const { account, input } = await april('HYBRID');
    const modelId = await pricedModel(h, uniform(2n * USD)); // at 40 % it may cost $1.20
    h.fakes.routeCosts.push({ routeId: `cap_${modelId}`, modelId, landedUnitCosts: null });
    const publish = (overflowUnitCosts?: object) =>
      call(h, operator, 'POST', `${BASE}/cost-rates`, {
        accountId: account.id,
        termId: input.termId,
        allowance: '200000000',
        allowanceUnit: 'TOKENS_TOTAL',
        targetUtilizationBps: 6_000,
        ...(overflowUnitCosts ? { overflowUnitCosts } : {}),
      });
    const breaches = async () =>
      (
        await read<SupplyMarginBreachesDto>(
          h,
          `/margin/breaches?accountId=${account.id}&modelId=${modelId}`,
        )
      ).breaches;
    const announced = () =>
      h.fakes.events.filter((e) => e.type === 'supply.margin_breach' && e.modelId === modelId);
    // The bundle costs $1.00 per 1M. Beyond it input is cheaper and output dearer.
    const metered = { input: '0.6', cachedInput: '0.1', cacheWrite: '0', output: '2.2' };
    await publish(metered);
    expect([await breaches(), announced()]).toEqual([[], []]); // no cap: nothing overflows

    h.agreements.set(account.agreementId, { overflowCap: 10n * USD });
    const [found, ...more] = await breaches();
    expect(more).toEqual([]);
    expect(found).toMatchObject({ overflowRate: true, prices: [{ scope: 'PUBLIC' }] });
    expect(found?.prices[0]?.dimensions).toEqual([
      { dimension: 'output', unitCost: '2.200000000', maximumUnitCost: '1.200000000' },
    ]);
    // What the router compares.
    const rate = await h.costs.effectiveUnitCosts(account.id, modelId, h.fakes.now!);
    const guarded = marginUnitCosts({
      source: { costBasis: 'FIXED_CAPACITY' },
      planningUnitCosts: rate!.unitCosts,
      landedUnitCosts: rate!.incrementalUnitCosts,
      overflow: { unitCosts: rate!.overflowUnitCosts!, costRateId: rate!.costRateId },
    } as unknown as RouteCandidate);
    expect(guarded).toMatchObject({ input: USD, cachedInput: USD, output: 2_200_000_000n });

    h.fakes.now = at(0, 1_000);
    await publish(); // without a metered rate nothing may overflow
    expect(await breaches()).toEqual([]);
    h.fakes.now = at(0, 2_000);
    await publish(metered);
    expect(announced()).toHaveLength(1);
  });
});

describe('another bundle', () => {
  /** The connection of an account is read from the inventory itself. */
  async function connected(mode: 'BUNDLE' | 'FIXED' | 'HYBRID', bounded = false) {
    const { account, input } = await april(mode);
    const { id: accountId, agreementId } = account;
    const [supplierId, providerId] = [`sup_${accountId}`, `prov_${accountId}`];
    await h.prisma.supplier.create({
      data: { id: supplierId, name: supplierId, billingCurrency: 'USD' },
    });
    await h.prisma.supplierAgreement.create({
      data: { id: agreementId, supplierId, name: 'Synthetic' },
    });
    await h.prisma.supplyConnection.create({
      data: {
        providerId,
        agreementId,
        supplierId,
        commercialMode: mode,
        accessMethod: 'PROGRAMMATIC_CREDENTIAL',
        createdByUserId: 'operator',
      },
    });
    await h.prisma.supplyAccount.create({
      data: {
        id: accountId,
        displayName: 'Synthetic',
        supplierId,
        agreementId,
        providerId,
        supplyType: 'SUBSCRIPTION_CAPACITY',
        stateChangedAt: START,
      },
    });
    if (bounded)
      await h.prisma.supplyQuotaDefinition.create({
        data: {
          scope: 'ACCOUNT',
          scopeId: accountId,
          unit: 'TOKENS_TOTAL',
          windowKind: 'FIXED',
          windowSeconds: 30 * 86_400,
          anchorAt: START,
          renews: false,
          allowance: 200_000_000n,
          createdAt: START,
          updatedAt: START,
        },
      });
    const publish = (over: object = {}) =>
      call(h, operator, 'POST', `${BASE}/cost-rates`, {
        accountId,
        termId: input.termId,
        allowance: '200000000',
        allowanceUnit: 'TOKENS_TOTAL',
        targetUtilizationBps: 10_000,
        ...over,
      });
    const outcomes = async () => {
      await h.app.get(TermRatesService).announced();
      return h.fakes.events.flatMap((e) =>
        e.type === 'supply.rates_after_term' && e.accountId === accountId ? [e.outcome] : [],
      );
    };
    return { account, publish, outcomes };
  }

  it.each([
    ['a BUNDLE connection', 'BUNDLE', false],
    ['a HYBRID connection whose quota does not renew', 'HYBRID', true],
  ] as const)('at the same price is announced for review: %s', async (_name, mode, bounded) => {
    const { account, publish, outcomes } = await connected(mode, bounded);
    expect((await publish()).status).toBe(201);
    // Half the tokens for the same money. Nothing in the purchase says so.
    const second = termInput(account, [line('PURCHASE', '120')], 30, at(30));
    await recordTerm(h, second);
    expect(await outcomes()).toEqual(['REPUBLISHED']);
    await recordTerm(h, second); // arrives again
    expect(await outcomes()).toEqual(['REPUBLISHED']);

    h.fakes.now = at(31);
    const { prepaid } = await read<SupplyCostExposureDto>(h, `/accounts/${account.id}/exposure`);
    expect(prepaid).toMatchObject({ termId: second.termId, allowance: '200000000' });
    // The operator corrects it for that term.
    expect((await publish({ termId: second.termId, allowance: '100000000' })).status).toBe(201);
    h.fakes.now = at(31, 1);
    const rate = await h.costs.effectiveUnitCosts(account.id, model, h.fakes.now);
    expect(rate?.unitCosts.output).toBe(1_200_000_000n);
  });

  it('says that a stated rate was kept, and says nothing for a subscription', async () => {
    const stated = { input: '1', cachedInput: '1', cacheWrite: '1', output: '1' };
    const bundle = await connected('BUNDLE');
    await bundle.publish({ allModels: false, models: [{ modelId: model, unitCosts: stated }] });
    const subscription = await connected('FIXED');
    await subscription.publish();
    for (const { account } of [bundle, subscription])
      await recordTerm(h, termInput(account, [line('PURCHASE', '120')], 30, at(30)));
    expect(await bundle.outcomes()).toEqual(['STATED_KEPT']);
    expect(await subscription.outcomes()).toEqual([]);
  });
});

describe('what an account can still cost', () => {
  it('keeps the paid, the authorized, the held and the open figures apart', async () => {
    const { account, input } = await april('HYBRID');
    await call(h, operator, 'POST', `${BASE}/cost-rates`, {
      accountId: account.id,
      termId: input.termId,
      allowance: '100000000',
      allowanceUnit: 'TOKENS_TOTAL',
      targetUtilizationBps: 6_000,
    });
    const ws = await fundedWorkspace(h, 10_000);
    h.fakes.now = at(10);
    // 70M tokens, 10M of them beyond the bundle: 40M are left, $80 at $2.00 per 1M.
    await serveOn(h, {
      ws,
      model,
      usdCents: 7_000,
      attempts: [fixed(account.id, overage({ usage: beyond(10_000_000) }))],
    });
    h.overflow.set(account.id, {
      authorized: true,
      capCost: 50n * USD,
      spentCost: 30n * USD,
      heldCost: 4n * USD,
      openCost: USD,
      periodStart: START.toISOString(),
      periodEnd: null,
    });
    const read1 = () => read<SupplyCostExposureDto>(h, `/accounts/${account.id}/exposure`);
    expect(await read1()).toMatchObject({
      bundle: false,
      prepaid: {
        termId: input.termId,
        unit: 'TOKENS_TOTAL',
        allowance: '100000000',
        remaining: '40000000',
        remainingSource: 'METERING',
        planningValue: '80.000000000',
        unrecognizedCost: '80.000000000',
      },
      overflow: {
        status: 'AUTHORIZED',
        cap: '50.000000000',
        spent: '30.000000000',
        held: '4.000000000',
        open: '1.000000000',
        unused: '15.000000000',
        booked: '30.000000000',
      },
      balance: null,
    });
    h.overflow.delete(account.id);
    expect((await read1()).overflow).toMatchObject({ status: 'NOT_AUTHORIZED', cap: null });
  });

  it('is for operators only', async () => {
    const { account } = await april('BUNDLE');
    for (const path of ['exposure', 'reconciliation']) {
      const url = `${BASE}/accounts/${account.id}/${path}`;
      const answer = await call(h, { ...operator, isPlatformOperator: false }, 'GET', url);
      expect(answer.status).toBe(403);
      expect((await call(h, operator, 'GET', `${BASE}/accounts/none/${path}`)).status).toBe(404);
    }
  });
});

describe('journal, charges and the seller side by side', () => {
  /** A quota of the account with one running window. */
  async function quota(accountId: string) {
    const common = { createdAt: START, updatedAt: START };
    const definition = await h.prisma.supplyQuotaDefinition.create({
      data: {
        scope: 'ACCOUNT',
        scopeId: accountId,
        unit: 'TOKENS_TOTAL',
        windowKind: 'FIXED',
        windowSeconds: 2_592_000,
        anchorAt: START,
        allowance: 100_000_000n,
        ...common,
      },
    });
    const window = await h.prisma.supplyQuotaWindow.create({
      data: { definitionId: definition.id, startsAt: START, endsAt: at(30), createdAt: START },
    });
    const say = (consumed: bigint, reportedAt: Date, manual = false) =>
      h.prisma.supplyQuotaSnapshot.create({
        data: {
          accountId,
          definitionId: definition.id,
          windowId: window.id,
          unit: 'TOKENS_TOTAL',
          usageSource: manual ? 'MANUALLY_CONFIRMED' : 'SUPPLIER_REPORTED',
          consumed,
          reportedAt,
          receivedAt: reportedAt,
          outcome: 'ADOPTED',
          ...(manual ? { operatorUserId: 'operator', reason: 'read in the portal' } : {}),
        },
      });
    return { definition, say };
  }

  it('says so when the seller gave no evidence, agrees with it, and lists what differs', async () => {
    const { account } = await april('BUNDLE');
    const { definition, say } = await quota(account.id);
    const ws = await fundedWorkspace(h, 1_000);
    h.fakes.now = at(5);
    await serveOn(h, { ws, model, usdCents: 100, attempts: [fixed(account.id)] });
    h.fakes.now = at(8);
    const sides = () => read<SupplyThreeWayDto>(h, `/accounts/${account.id}/reconciliation`);
    expect(await sides()).toMatchObject({
      state: 'INCOMPLETE',
      missing: ['NO_USAGE_EVIDENCE'],
      usage: [
        {
          definitionId: definition.id,
          evidence: 'NONE',
          counted: '1000000',
          reported: null,
          difference: null,
        },
      ],
    });
    await say(1_000_000n, at(6));
    expect(await sides()).toMatchObject({
      state: 'AGREED',
      missing: [],
      usage: [{ evidence: 'SUPPLIER_REPORTED', reported: '1000000', difference: '0' }],
    });
    // Used after the report: not held against it.
    await serveOn(h, { ws, model, usdCents: 100, attempts: [fixed(account.id)] });
    expect(await sides()).toMatchObject({ state: 'AGREED', usage: [{ counted: '1000000' }] });
    // An operator reads 2,000,300 in the portal: 300 more than MuxAI counted.
    await say(2_000_300n, at(8), true);
    h.fakes.now = at(9);
    expect(await sides()).toMatchObject({
      state: 'DIFFERENCES',
      revenue: { difference: '0.000000000' },
      usage: [
        {
          evidence: 'MANUALLY_CONFIRMED',
          counted: '2000000',
          reported: '2000300',
          difference: '300',
        },
      ],
    });
  });

  it('counts only the prepaid part against the bundle', async () => {
    const { account } = await april('HYBRID');
    const { say } = await quota(account.id);
    const ws = await fundedWorkspace(h, 1_000);
    h.fakes.now = at(5);
    await serveOn(h, {
      ws,
      model,
      usdCents: 100,
      attempts: [fixed(account.id, overage({ usage: beyond(250_000) }))],
    });
    await say(750_000n, at(6));
    h.fakes.now = at(7);
    expect(
      (await read<SupplyThreeWayDto>(h, `/accounts/${account.id}/reconciliation`)).usage,
    ).toMatchObject([{ counted: '750000', difference: '0' }]);
  });

  it('shows two mistakes that cancel out in the sum', async () => {
    const { account } = await april('BUNDLE');
    const ws = await fundedWorkspace(h, 1_000);
    h.fakes.now = at(5);
    const serve = () => serveOn(h, { ws, model, usdCents: 100, attempts: [fixed(account.id)] });
    const records = [await serve(), await serve()];
    const change = (by: bigint) =>
      Promise.all(
        records.map(({ id, charged, chargedPaid }, index) => {
          const shift = index === 0 ? by : -by;
          return h.prisma.usageRecord.update({
            where: { id },
            data: {
              charged: charged + shift,
              chargedPaid: chargedPaid + shift,
              computedCharge: charged + shift,
            },
          });
        }),
      );
    await change(1n);
    try {
      const { revenue, state } = await read<SupplyThreeWayDto>(
        h,
        `/accounts/${account.id}/reconciliation`,
      );
      expect(state).toBe('DIFFERENCES');
      expect(revenue).toMatchObject({ difference: '0.000000000', differingCount: 2 });
      expect(revenue.differing).toHaveLength(2);
      const { differences } = await read<SupplyReconciliationDto>(h, '/economics/reconciliation');
      expect(differences.filter((d) => d.check === 'request_revenue')).toHaveLength(2);
    } finally {
      await change(0n);
    }
  });

  it('finds a metered part that is not its quantities at its rate', async () => {
    const { account } = await april('HYBRID');
    const ws = await fundedWorkspace(h, 1_000);
    const { attempts, id: recordId } = await serveOn(h, {
      ws,
      model,
      usdCents: 100,
      attempts: [fixed(account.id, overage({ usage: beyond(333_333) }))],
    });
    const { id } = attempts[0]!;
    const set = (cost: bigint) =>
      h.prisma.usageAttempt.update({ where: { id }, data: { overflowCost: cost } });
    await set(1n);
    try {
      expect(await h.procurement.findDifferences()).toContainEqual({
        check: 'overflow_cost',
        subject: id,
        expected: '999999000',
        actual: '1',
      });
    } finally {
      await set(999_999_000n);
    }
    expect(recordId).toBeTruthy();
  });

  /** The capacity engine's own row about the same attempt. */
  async function counted(
    requestId: string,
    { id: accountId, agreementId, providerId }: SupplyAccountSummary,
    row: {
      split: 'NONE' | 'KNOWN' | 'UNKNOWN';
      cost: bigint | null;
      tokens?: number;
      attempt?: number;
    },
  ): Promise<string> {
    const { id } = await h.prisma.supplyCapacityReservation.create({
      data: {
        requestId,
        attempt: row.attempt ?? 1,
        accountId,
        agreementId,
        providerId,
        routeId: 'route_1',
        modelId: model,
        workspaceId: 'ws',
        estimate: {},
        state: 'SETTLED',
        usageSource: 'MEASURED',
        createdAt: START,
        dispatchedAt: START,
        expiresAt: at(1),
        closedAt: START,
      },
    });
    await h.prisma.supplyOverflowUsage.create({
      data: {
        reservationId: id,
        accountId,
        capIds: ['cap_1'],
        heldCost: 3n * USD,
        unitCosts: { input: '3', cachedInput: '3', cacheWrite: '3', output: '3' },
        costRateId: 'rate_1',
        split: row.split,
        ...(row.tokens ? { overflowUsage: { ...beyond(row.tokens) } } : {}),
        cost: row.cost,
        ...(row.split === 'UNKNOWN' ? { openCost: 3n * USD } : {}),
        createdAt: START,
        closedAt: START,
      },
    });
    return id;
  }
  /** Links the attempt to that row, as the gateway does by sending the reservation along. */
  const link = (id: string, capacityReservationId: string) =>
    h.prisma.usageAttempt.update({ where: { id }, data: { capacityReservationId } });

  it('compares the metered part with what the capacity engine took from the cap', async () => {
    const { account } = await april('HYBRID');
    const ws = await fundedWorkspace(h, 1_000);
    h.fakes.now = at(5);
    const { requestId, attempts } = await serveOn(h, {
      ws,
      model,
      usdCents: 100,
      attempts: [fixed(account.id, overage({ usage: beyond(250_000) }))],
    });
    const attemptId = attempts[0]!.id;
    const row = { split: 'KNOWN', cost: 750_000_000n, tokens: 250_000 } as const;
    const reservationId = await counted(requestId, account, row);
    await link(attemptId, reservationId);
    const engine = async () =>
      (await h.procurement.findDifferences()).filter(({ check }) => check === 'overflow_engine');
    const sides = async () =>
      (await read<SupplyThreeWayDto>(h, `/accounts/${account.id}/reconciliation`)).cost.overflow;
    expect(await engine()).toEqual([]);
    expect(await sides()).toMatchObject({ booked: '0.750000000', differingCount: 0 });

    const set = (cost: bigint) =>
      h.prisma.supplyOverflowUsage.update({ where: { reservationId }, data: { cost } });
    await set(750_000_001n);
    expect(await engine()).toEqual([
      {
        check: 'overflow_engine',
        subject: attemptId,
        expected: '750000001',
        actual: '750000000',
      },
    ]);
    expect(await sides()).toMatchObject({ difference: '0.000000001', differingCount: 1 });
    await set(750_000_000n);
  });

  it('closes an open split on both sides with one figure, or on neither', async () => {
    const { account } = await april('HYBRID');
    const ws = await fundedWorkspace(h, 1_000);
    h.fakes.now = at(5);
    const record = await serveOn(h, {
      ws,
      model,
      usdCents: 100,
      attempts: [fixed(account.id, overage({ split: 'UNKNOWN' }))],
    });
    const reservationId = await counted(record.requestId, account, {
      split: 'UNKNOWN',
      cost: null,
    });
    await link(record.attempts[0]!.id, reservationId);
    const resolve = (supplierCost: string, reason: string) =>
      call(h, operator, 'POST', `${ADMIN}/reconciliation/usage/${record.id}/resolve`, {
        supplierCost,
        reason,
      });
    expect((await resolve('1.2', 'the engine fails')).status).toBe(500);
    const state = () =>
      h.prisma.usageRecord.findUniqueOrThrow({
        where: { id: record.id },
        include: { attempts: true },
      });
    expect(await state()).toMatchObject({
      reconciliation: 'PENDING',
      supplierCost: null,
      attempts: [{ overflowResolvedCost: null }],
    });

    const both = await Promise.all([resolve('1.2', 'invoice'), resolve('1.2', 'invoice')]);
    expect(both.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(await state()).toMatchObject({
      reconciliation: 'RESOLVED',
      supplierCost: 1_200_000_000n,
      attempts: [{ overflowResolvedCost: 1_200_000_000n, overflowSplit: 'UNKNOWN' }],
    });
    expect(h.resolved.filter((call) => call.reservationId === reservationId)).toEqual([
      { reservationId, cost: 1_200_000_000n, operatorUserId: 'operator', reason: 'invoice' },
    ]);
    const { cost } = await read<SupplyThreeWayDto>(h, `/accounts/${account.id}/reconciliation`);
    expect(cost).toMatchObject({
      bookedUsage: '1.200000000',
      pendingRequests: 0,
      overflow: { booked: '1.200000000', engine: '1.200000000', openRequests: 0 },
    });
  });

  it.each([
    ['to the attempt that served, zero to the other open one', 'UNKNOWN', [0n, 900_000_000n]],
    ['to the other open one when the one that served was all prepaid', 'NONE', [900_000_000n, 0n]],
  ] as const)('gives a stated cost %s', async (_name, split, expected) => {
    const { account } = await april('HYBRID');
    const ws = await fundedWorkspace(h, 1_000);
    const open = overage({ split: 'UNKNOWN' });
    const record = await serveOn(h, {
      ws,
      model,
      usdCents: 100,
      attempts: [
        fixed(account.id, { ...open, result: 'timeout', usage: null }),
        attempt({
          result: 'error',
          landedUnitCosts: uniform(USD),
          usage: providerUsage({ outputTokens: 100_000 }),
        }),
        fixed(account.id, open),
      ],
    });
    const { requestId, attempts } = record;
    const first = await counted(requestId, account, { split: 'UNKNOWN', cost: null });
    const served = await counted(requestId, account, {
      split,
      cost: split === 'NONE' ? 0n : null,
      attempt: 2,
    });
    await link(attempts[0]!.id, first);
    await link(attempts[2]!.id, served);
    const { status } = await call(
      h,
      operator,
      'POST',
      `${ADMIN}/reconciliation/usage/${record.id}/resolve`,
      { supplierCost: '1', reason: 'invoice' },
    );
    expect(status).toBe(200);
    // $0.10 of the dollar is the cost of the metered attempt between them.
    const told = new Map(h.resolved.map(({ reservationId, cost }) => [reservationId, cost]));
    // The engine is not asked about a request it has closed as prepaid.
    expect([told.get(first), told.get(served)]).toEqual(
      split === 'NONE' ? [expected[0], undefined] : expected,
    );
    const after = await h.prisma.usageAttempt.findMany({
      where: { usageRecordId: record.id },
      orderBy: { position: 'asc' },
    });
    expect(after.map((a) => a.overflowResolvedCost)).toEqual([expected[0], null, expected[1]]);
  });

  it('leaves every book without a difference', async () => {
    expect(await h.procurement.findDifferences()).toEqual([]);
    await expectReconciled(h);
  });
});
