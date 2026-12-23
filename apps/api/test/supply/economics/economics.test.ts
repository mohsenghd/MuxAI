// Settlement on fixed-price capacity, planning rates and the result of an account: vectors A1, A5,
// A7 and A9 on PostgreSQL.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  supplyAccountEconomicsSchema,
  supplyCostRateSchema,
  type FinancialReportDto,
  type RouteAttempt,
  type SupplyCostRateDto,
} from '@muxai/contracts';
import { SupplyCostService } from '../../../src/domains/supply/economics/supply-cost.service.ts';
import {
  attempt,
  authorizeInput,
  call,
  expectReconciled,
  id,
  operator,
  pricedModel,
  providerUsage,
  USD,
} from '../../billing/harness.ts';
import {
  addAccount,
  economicsOf,
  fixed,
  fundedWorkspace,
  BASE,
  line,
  PLANNING,
  recordTerm,
  serveOn,
  startSupplyHarness,
  term120,
  termInput,
  uniform,
  type SupplyHarness,
} from './harness.ts';

let h: SupplyHarness;
let modelId: string;
beforeAll(async () => {
  h = await startSupplyHarness();
  modelId = await pricedModel(h);
});
afterAll(async () => {
  expect(await h.procurement.findDifferences()).toEqual([]);
  await expectReconciled(h);
  await h.close();
});

const all = uniform;
const FREE = all(0n);
/** Settles one request of `usdCents` and returns its record. */
const serve = (
  ws: string,
  usdCents: number,
  attempts: RouteAttempt[],
  known = true,
  model = modelId,
) => serveOn(h, { ws, model, usdCents, attempts, known });
const funded = (usdCents: number) => fundedWorkspace(h, usdCents);
const economics = (accountId: string, query = '') => economicsOf(h, accountId, query);

describe('settlement of a fixed-capacity attempt', () => {
  it('costs nothing more; the planning figure is stored apart', async () => {
    const { account } = await term120(h);
    const record = await serve(await funded(1_000), 100, [fixed(account.id)]);
    expect(record).toMatchObject({
      charged: USD,
      supplierCost: 0n,
      knownSupplierCost: 0n,
      grossProfit: USD,
      grossMarginBps: 10_000,
      reconciliation: 'NONE',
    });
    expect(record.attempts[0]).toMatchObject({
      supplierCost: 0n,
      allocatedCost: 400_000_000n,
      supplyAccountId: account.id,
      costBasis: 'FIXED_CAPACITY',
      costRateId: 'rate_1',
    });
  });

  it('books only the usage fee', async () => {
    const record = await serve(await funded(1_000), 100, [
      fixed('acct', { landedUnitCosts: all(100_000_000n) }),
    ]);
    expect(record).toMatchObject({ supplierCost: 100_000_000n, grossProfit: 900_000_000n });
    expect(record.attempts[0]).toMatchObject({
      supplierCost: 100_000_000n,
      allocatedCost: 400_000_000n,
    });
  });

  it('is not cost-unknown without a planning rate', async () => {
    const record = await serve(await funded(1_000), 100, [
      fixed('acct', { planningUnitCosts: null }),
    ]);
    expect(record).toMatchObject({ supplierCost: 0n, reconciliation: 'NONE' });
    expect(record.attempts[0]?.allocatedCost).toBeNull();
  });

  it('is cost-unknown when the fees are unknown, or when a fee meets unknown usage', async () => {
    const ws = await funded(1_000);
    const noFees = await serve(ws, 100, [fixed('acct', { landedUnitCosts: null })]);
    expect(noFees).toMatchObject({ supplierCost: null, reconciliation: 'PENDING' });
    const failed = { result: 'error' as const, usage: null };
    const served = attempt({ landedUnitCosts: FREE });
    const withFee = await serve(ws, 100, [
      fixed('acct', { ...failed, landedUnitCosts: all(1n) }),
      served,
    ]);
    expect(withFee.supplierCost).toBeNull();
    // Without any fee there is nothing left to learn about the cost.
    const withoutFee = await serve(ws, 100, [fixed('acct', failed), served]);
    expect(withoutFee).toMatchObject({ supplierCost: 0n, reconciliation: 'NONE' });
    expect(withoutFee.attempts[0]?.allocatedCost).toBeNull();
  });

  it('still holds the customer when the usage is unknown', async () => {
    const record = await serve(await funded(1_000), 100, [fixed('acct')], false);
    expect(record).toMatchObject({ charged: 0n, supplierCost: 0n, reconciliation: 'PENDING' });
    expect(record.reconciliationReasons).toEqual(['USAGE_UNKNOWN']);
  });

  it('leaves metered attempts as they were, with or without an account', async () => {
    const ws = await funded(1_000);
    const plain = await serve(ws, 100, [attempt()]);
    const wholesale = await serve(ws, 100, [
      attempt({ supplyAccountId: 'acct', costBasis: 'METERED', planningUnitCosts: PLANNING }),
    ]);
    for (const record of [plain, wholesale]) {
      expect(record).toMatchObject({ supplierCost: USD / 2n, grossMarginBps: 5_000 });
      expect(record.attempts[0]).toMatchObject({ costBasis: 'METERED', allocatedCost: null });
    }
    expect(plain.attempts[0]?.supplyAccountId).toBeNull();
    expect(wholesale.attempts[0]?.supplyAccountId).toBe('acct');
  });

  it('labels the profit in the financial report', async () => {
    const metered = await funded(1_000);
    await serve(metered, 100, [attempt()]);
    const mixed = await funded(1_000);
    const routes = { failed: id('route'), served: id('route') };
    await serve(mixed, 100, [
      fixed('acct', { routeId: routes.failed, result: 'error', usage: null }),
      attempt({ routeId: routes.served }),
    ]);
    const report = async (query: string) =>
      (await call<FinancialReportDto>(h, operator, 'GET', `/api/admin/billing/report?${query}`))
        .data;
    const full = { grossProfitBasis: 'FULL', fixedCapacityRecords: 0 };
    const before = { grossProfitBasis: 'BEFORE_FIXED_CAPACITY_COST', fixedCapacityRecords: 1 };
    expect((await report(`groupBy=day&workspaceId=${metered}`)).totals).toMatchObject(full);
    const byRoute = await report(`groupBy=route&workspaceId=${mixed}`);
    expect(byRoute.totals).toMatchObject(before);
    const row = (key: string) => byRoute.rows.find((r) => r.key === key);
    expect(row(routes.failed)).toMatchObject(before);
    expect(row(routes.served)).toMatchObject(full);
    const [workspace] = (await report(`groupBy=workspace&workspaceId=${mixed}`)).rows;
    expect(workspace).toMatchObject(before);
  });
});

describe('planning rates', () => {
  const create = (body: object) =>
    call<SupplyCostRateDto[]>(h, operator, 'POST', `${BASE}/cost-rates`, body);
  const inputs = {
    allowance: '100000000',
    allowanceUnit: 'TOKENS_TOTAL',
    targetUtilizationBps: 6000,
  };

  it('A5: $120 for 100M tokens at 60 % is $2.00 per 1M', async () => {
    const { account, termId } = await term120(h);
    expect(await h.costs.effectiveUnitCosts(account.id, 'any', new Date())).toBeNull();
    const { status, data } = await create({ ...inputs, accountId: account.id, termId });
    expect(status).toBe(201);
    const [rate] = data.map((row) => supplyCostRateSchema.strict().parse(row));
    expect(rate).toMatchObject({
      modelId: null,
      current: true,
      overridden: false,
      unitCosts: { input: '2.000000000', output: '2.000000000' },
      incrementalUnitCosts: { input: '0.000000000' },
      inputs: { ...inputs, termId, landedCost: '120.000000000' },
    });
    expect(await h.costs.effectiveUnitCosts(account.id, 'any', new Date())).toEqual({
      unitCosts: all(2n * USD),
      incrementalUnitCosts: FREE,
      costRateId: rate?.id,
    });
  });

  it('prefers the rate of the model and replaces the whole version', async () => {
    const { account, termId } = await term120(h);
    const own = {
      input: '1',
      cachedInput: '0.1',
      cacheWrite: '1',
      output: '3',
      perRequest: '0.01',
    };
    const base = { ...inputs, accountId: account.id, termId };
    const first = await create({
      ...base,
      incrementalUnitCosts: { input: '0.05', cachedInput: '0', cacheWrite: '0', output: '0' },
      models: [{ modelId: 'special', unitCosts: own }, { modelId: 'plain' }],
    });
    expect(first.data).toHaveLength(3);
    const at = (model: string, when = new Date()) =>
      h.costs.effectiveUnitCosts(account.id, model, when);
    expect(await at('special')).toMatchObject({
      unitCosts: { input: USD, cachedInput: USD / 10n, output: 3n * USD, perRequest: USD / 100n },
      incrementalUnitCosts: { input: 50_000_000n, output: 0n },
    });
    expect((await at('plain'))?.unitCosts).toEqual(all(2n * USD));

    // A request keeps the version it was served with.
    const rate = await at('special');
    const record = await serve(await funded(1_000), 100, [
      fixed(account.id, {
        planningUnitCosts: rate?.unitCosts ?? null,
        costRateId: rate?.costRateId ?? null,
      }),
    ]);
    const before = record.attempts[0];
    expect(before?.allocatedCost).toBe(3n * USD + USD / 100n);

    const future = new Date(Date.now() + 3_600_000);
    await create({
      ...base,
      targetUtilizationBps: 3000,
      allModels: false,
      validFrom: future.toISOString(),
      models: [{ modelId: 'plain' }],
    });
    expect((await at('plain'))?.unitCosts).toEqual(all(2n * USD));
    expect((await at('plain', future))?.unitCosts).toEqual(all(4n * USD));
    expect(await at('special', future)).toBeNull();
    expect(
      await h.prisma.usageAttempt.findUniqueOrThrow({ where: { id: before?.id ?? '' } }),
    ).toEqual(before);

    const list = async (query: string) =>
      (
        await call<SupplyCostRateDto[]>(
          h,
          operator,
          'GET',
          `${BASE}/cost-rates?accountId=${account.id}${query}`,
        )
      ).data;
    expect(await list('')).toHaveLength(4);
    expect(await list('&current=true')).toHaveLength(3);
    expect(await list('&modelId=special&current=true')).toHaveLength(2);
  });

  it('reads the rates of all candidates in one query', async () => {
    const [own, general, none] = [await term120(h), await term120(h), await term120(h)];
    const card = (term: typeof own, over: object = {}) =>
      create({ ...inputs, accountId: term.account.id, termId: term.termId, ...over });
    const price = { input: '1', cachedInput: '1', cacheWrite: '1', output: '1' };
    const [, special] = (await card(own, { models: [{ modelId: 'm', unitCosts: price }] })).data;
    const [fallback] = (await card(general)).data;
    const ids = [own, general, none, own].map(({ account }) => account.id);
    const costs = h.app.get(SupplyCostService);
    const query = vi.spyOn(h.prisma, '$queryRaw');
    const found = await costs.effectiveUnitCostsOf(ids, 'm', new Date());
    expect(query).toHaveBeenCalledTimes(1);
    query.mockRestore();
    expect([...found]).toEqual([
      [own.account.id, expect.objectContaining({ unitCosts: all(USD), costRateId: special?.id })],
      [
        general.account.id,
        expect.objectContaining({ unitCosts: all(2n * USD), costRateId: fallback?.id }),
      ],
    ]);
    for (const { account } of [own, general, none]) {
      expect(await costs.effectiveUnitCosts(account.id, 'm', new Date())).toEqual(
        found.get(account.id) ?? null,
      );
    }
    expect(await costs.effectiveUnitCostsOf([], 'm', new Date())).toEqual(new Map());
  });

  it('refuses a rate without a basis', async () => {
    const { account, termId } = await term120(h);
    const other = await term120(h);
    const base = { ...inputs, accountId: account.id, termId };
    const cases: [object, string][] = [
      [{ termId: other.termId }, 'UNKNOWN_REFERENCE'],
      [{ accountId: 'nope' }, 'UNKNOWN_REFERENCE'],
      [{ allowanceUnit: 'CREDITS' }, 'ALLOWANCE_UNIT_NEEDS_RATES'],
      [{ allowance: '0' }, 'VALIDATION_ERROR'],
      [{ targetUtilizationBps: 0 }, 'VALIDATION_ERROR'],
      [{ validFrom: '2020-01-01T00:00:00Z' }, 'VALIDATION_ERROR'],
      [{ allModels: false }, 'VALIDATION_ERROR'],
    ];
    for (const [over, code] of cases) {
      const response = await create({ ...base, ...over });
      expect([response.status, response.code], JSON.stringify(over)).toEqual([400, code]);
    }
    // A million dollars for one token does not fit a price per 1M tokens.
    const dear = termInput(account, [line('PURCHASE', '1000000')]);
    await recordTerm(h, dear);
    expect((await create({ ...base, termId: dear.termId, allowance: '1' })).code).toBe(
      'VALIDATION_ERROR',
    );
    await call(h, operator, 'POST', `${BASE}/expenses`, {
      kind: 'REFUND',
      amount: '120',
      currency: 'USD',
      paidAt: '2026-01-05T00:00:00.000Z',
      recognition: 'STRAIGHT_LINE',
      idempotencyKey: id('refund'),
      accountId: account.id,
      termId,
    });
    expect((await create(base)).code).toBe('TERM_HAS_NO_COST');
    expect(await h.costs.effectiveUnitCosts(account.id, 'any', new Date())).toBeNull();
  });
});

describe('account economics', () => {
  it('counts measured and estimated usage, and says what nobody counted', async () => {
    const { account } = await term120(h);
    const ws = await funded(1_000);
    const million = (source: 'provider' | 'estimated', tokens: number) => ({
      ...providerUsage({ outputTokens: tokens * 1_000_000 }),
      source,
    });
    const settle = async (
      usd: number,
      attempts: RouteAttempt[],
      source: 'provider' | 'estimated',
    ) => {
      const auth = await h.billing.authorize(authorizeInput(ws, modelId, usd * 1_000_000));
      const usage = million(source, usd);
      await h.billing.settle({
        reservationId: auth.reservationId,
        usage,
        outcome: 'completed',
        attempts: attempts.map((a) => (a.result === 'success' ? { ...a, usage } : a)),
      });
    };
    const actual = async () => (await economics(account.id)).actual;

    await settle(1, [fixed(account.id)], 'provider');
    expect(await actual()).toMatchObject({
      consumedTokens: '1000000',
      usageSource: 'MEASURED',
      confidence: 'HIGH',
      unknownUsageAttempts: 0,
    });
    await settle(2, [fixed(account.id)], 'estimated');
    expect(await actual()).toMatchObject({
      consumedTokens: '3000000',
      usageSource: 'ESTIMATED',
      confidence: 'LOW',
      unknownUsageAttempts: 0, // an estimate is a count
    });
    // The account's answer broke off uncounted; another source served the request.
    const lost = fixed(account.id, { result: 'error', usage: null, reachedProvider: true });
    await settle(1, [lost, attempt()], 'provider');
    const { recognizedExpense, ...figures } = await actual();
    expect(recognizedExpense).toBe('120.000000000'); // the term is over
    expect(figures).toMatchObject({
      consumedTokens: '3000000',
      usageSource: 'ESTIMATED',
      confidence: 'LOW',
      unknownUsageAttempts: 1,
      attributedNetRevenue: '3.000000000',
      costPerMillionTokens: '40.000000000',
      revenuePerMillionTokens: '1.000000000',
    });
  });

  it('knows no cost without a recorded term, and a zero cost when a term adds up to it', async () => {
    const account = addAccount(h);
    await serve(await funded(1_000), 100, [fixed(account.id)]);
    const unknown = {
      actual: {
        purchaseCost: null,
        landedCost: null,
        returnOnCostBps: null,
        costPerMillionTokens: null,
      },
      targets: { breakEvenRevenue: null, targetRevenue: null },
    };
    const before = supplyAccountEconomicsSchema.strict().parse(await economics(account.id));
    expect(before).toMatchObject(unknown);
    expect(before.actual).toMatchObject({
      recognizedExpense: '0.000000000',
      attributedNetRevenue: '1.000000000',
      revenuePerMillionTokens: '1.000000000',
    });

    const input = termInput(account, [line('PURCHASE', '20'), line('REFUND', '-20')]);
    await recordTerm(h, input);
    for (const query of ['', `?termId=${input.termId}`]) {
      expect(await economics(account.id, query)).toMatchObject({
        actual: { purchaseCost: '20.000000000', landedCost: '0.000000000', returnOnCostBps: null },
        targets: { breakEvenRevenue: '0.000000000', targetRevenue: '0.000000000' },
      });
    }
  });

  it('A1: $120 of cost and $230 of revenue', async () => {
    const { account, termId } = await term120(h);
    h.fakes.now = new Date('2026-01-10T12:00:00Z');
    try {
      const ws = await funded(30_000);
      const priced = await pricedModel(h); // the shared model has no price yet in January
      const record = await serve(ws, 23_500, [fixed(account.id)], true, priced);
      await call(h, operator, 'POST', `/api/admin/billing/usage/${record.id}/refund`, {
        amount: '5',
        reason: 'goodwill',
        idempotencyKey: id('refund'),
      });
    } finally {
      h.fakes.now = null;
    }
    const expected = {
      purchaseCost: '100.000000000',
      landedCost: '120.000000000',
      recognizedExpense: '120.000000000',
      incrementalExpense: '0.000000000',
      attributedNetRevenue: '230.000000000',
      promoUsage: '0.000000000',
      subscriptionUsageValue: '0.000000000',
      grossProfit: '110.000000000',
      grossMarginBps: 4783,
      returnOnCostBps: 9167,
      pendingCostRecords: 0,
      consumedTokens: '235000000',
      usageSource: 'MEASURED',
      confidence: 'HIGH',
      unknownUsageAttempts: 0,
      grossProfitBasis: 'FULL',
      costPerMillionTokens: '0.510638298',
      revenuePerMillionTokens: '0.978723404',
    };
    const total = await economics(account.id);
    expect(total.actual).toEqual(expected);
    expect(total.planning).toEqual({ allocatedCost: '94.000000000', unallocatedAttempts: 0 });
    expect((await economics(account.id, `?termId=${termId}`)).actual).toEqual(expected);
    // Ten days in, a third of the cost is recognized.
    expect((await economics(account.id, '?asOf=2026-01-11T00:00:00Z')).actual).toMatchObject({
      recognizedExpense: '40.000000000',
      grossProfit: '190.000000000',
    });
  });

  it('A7: without usage and without any entry, ratios are null', async () => {
    const { account } = await term120(h);
    expect((await economics(account.id)).actual).toMatchObject({
      attributedNetRevenue: '0.000000000',
      grossProfit: '-120.000000000',
      grossMarginBps: null,
      returnOnCostBps: -10_000,
    });
    expect((await economics(addAccount(h).id)).actual).toMatchObject({
      grossProfit: '0.000000000',
      grossMarginBps: null,
      returnOnCostBps: null,
    });
  });

  it('gives revenue to the serving account and each fee to the account that caused it', async () => {
    const [failing, serving] = [addAccount(h), addAccount(h)];
    const ws = await funded(1_000);
    const unknown = { result: 'error' as const, usage: null, landedUnitCosts: all(1n) };
    const record = await serve(ws, 100, [
      fixed(failing.id, unknown),
      fixed(serving.id, { landedUnitCosts: all(100_000_000n) }),
    ]);
    const open = (await economics(failing.id)).actual;
    expect(open).toMatchObject({
      attributedNetRevenue: '0.000000000',
      incrementalExpense: '0.000000000',
      pendingCostRecords: 1,
      returnOnCostBps: null,
    });
    const served = {
      attributedNetRevenue: '1.000000000',
      incrementalExpense: '0.100000000',
      grossMarginBps: 9_000,
      pendingCostRecords: 0,
    };
    expect((await economics(serving.id)).actual).toMatchObject(served);
    await call(
      h,
      operator,
      'POST',
      `/api/admin/billing/reconciliation/usage/${record.id}/resolve`,
      {
        supplierCost: '0.35',
        reason: 'supplier invoice',
      },
    );
    expect((await economics(failing.id)).actual).toMatchObject({
      incrementalExpense: '0.250000000',
      pendingCostRecords: 0,
    });
    expect((await economics(serving.id)).actual).toMatchObject(served);
  });

  it('refuses the future, unknown accounts and terms of others', async () => {
    const { account } = await term120(h);
    const other = await term120(h);
    const status = async (accountId: string, query = '') =>
      (await call(h, operator, 'GET', `${BASE}/accounts/${accountId}/economics${query}`)).status;
    expect(await status(account.id, '?asOf=2999-01-01T00:00:00Z')).toBe(400);
    expect(await status('nope')).toBe(404);
    expect(await status(account.id, `?termId=${other.termId}`)).toBe(404);
  });
});

describe('A9: a thousand requests on one account', () => {
  it('leaves the expenses unchanged', async () => {
    const { account, termId } = await term120(h);
    const expenses = () =>
      h.prisma.supplyExpense.findMany({ orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    const before = await expenses();
    const workspaces = await Promise.all(Array.from({ length: 10 }, () => funded(1_000)));
    await Promise.all(
      workspaces.map(async (ws) => {
        for (let n = 0; n < 100; n += 1) await serve(ws, 1, [fixed(account.id)]);
      }),
    );
    expect(await expenses()).toEqual(before);
    expect((await h.costs.termLandedCosts([termId])).get(termId)).toBe(120n * USD);
    const attempts = await h.prisma.usageAttempt.aggregate({
      where: { supplyAccountId: account.id },
      _count: true,
      _sum: { supplierCost: true, allocatedCost: true },
    });
    expect(attempts).toEqual({
      _count: 1_000,
      _sum: { supplierCost: 0n, allocatedCost: 4n * USD },
    });
    const result = await economics(account.id);
    expect(result.actual).toMatchObject({
      landedCost: '120.000000000',
      recognizedExpense: '120.000000000',
      incrementalExpense: '0.000000000',
      attributedNetRevenue: '10.000000000',
      grossProfit: '-110.000000000',
    });
    expect(result.planning.allocatedCost).toBe('4.000000000');
    expect(await h.procurement.findDifferences()).toEqual([]);
  }, 120_000);

  it('is noticed if a planning figure is ever booked as a cost', async () => {
    const record = await serve(await funded(1_000), 100, [fixed('acct')]);
    const book = (cost: bigint) =>
      h.prisma.usageRecord.update({
        where: { id: record.id },
        data: { supplierCost: cost, knownSupplierCost: cost },
      });
    await book(400_000_000n);
    expect(await h.procurement.findDifferences()).toEqual([
      {
        check: 'allocated_cost_as_expense',
        subject: record.id,
        expected: '0',
        actual: '400000000',
      },
    ]);
    await book(0n);
  });
});
