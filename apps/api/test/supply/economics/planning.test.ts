// Renewal and purchase advice, and the operator's overview.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  supplyOverviewSchema,
  supplyProcurementPlanSchema,
  type AgreementView,
  type AvailabilityView,
  type QuotaWindowView,
  type SupplyAccountSummary,
  type SupplyOverviewDto,
  type SupplyProcurementPlanDto,
} from '@muxai/contracts';
import { call, expectReconciled, operator, pricedModel } from '../../billing/harness.ts';
import {
  addAccount,
  BASE,
  DAY,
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

const NOW = new Date('2035-05-21T00:00:00Z');
const date = (day: string) => new Date(`${day}T00:00:00Z`);
let h: SupplyHarness;
let model: string;
let ws: string;
beforeAll(async () => {
  h = await startSupplyHarness();
  h.fakes.now = date('2034-01-01');
  model = await pricedModel(h);
  ws = await fundedWorkspace(h, 500_000);
});
beforeEach(() => {
  h.fakes.now = NOW;
});
afterEach(() => {
  h.accounts.clear();
  h.capacity.clear();
  h.reliability.clear();
  h.agreements.clear();
  h.fakes.routeCosts.length = 0;
});
afterAll(async () => {
  expect(await h.procurement.findDifferences()).toEqual([]);
  await expectReconciled(h);
  await h.close();
});

/** A $120 term with a rate card: 100M tokens at a target of 60 %. */
async function subscription(
  over: Partial<SupplyAccountSummary>,
  start: string,
  days: number,
  card: object | null = {},
): Promise<SupplyAccountSummary> {
  const end = new Date(date(start).getTime() + days * DAY);
  const account = addAccount(h, {
    termStartsAt: date(start).toISOString(),
    termEndsAt: end.toISOString(),
    ...over,
  });
  const input = termInput(account, [line('PURCHASE', '120')], days, date(start));
  await recordTerm(h, input);
  account.currentTermId = input.termId;
  if (card) {
    const rate = await call(h, operator, 'POST', `${BASE}/cost-rates`, {
      accountId: account.id,
      termId: input.termId,
      allowance: '100000000',
      allowanceUnit: 'TOKENS_TOTAL',
      targetUtilizationBps: 6_000,
      ...card,
    });
    expect(rate.status, rate.body).toBe(201);
  }
  return account;
}
/** Tokens at $1 per million. */
async function use(account: SupplyAccountSummary, day: string, millions: number): Promise<void> {
  h.fakes.now = date(day);
  await serveOn(h, { ws, model, usdCents: millions * 100, attempts: [fixed(account.id)] });
  h.fakes.now = NOW;
}
const plan = async (query = '') =>
  supplyProcurementPlanSchema
    .strict()
    .parse(await read<SupplyProcurementPlanDto>(h, `/procurement/plan${query}`));

describe('procurement plan', () => {
  it('spells out what it recommends and why', async () => {
    const expiring = await subscription({ planId: 'plan_1', planName: 'Pro' }, '2035-05-01', 30);
    const running = await subscription({ planId: 'plan_1', planName: 'Pro' }, '2035-05-11', 30);
    const suspended = await subscription({ planId: 'plan_1', planName: 'Pro' }, '2035-05-01', 60);
    h.agreements.set(suspended.agreementId, { status: 'SUSPENDED' });
    await use(expiring, '2035-05-10', 40);
    await use(running, '2035-05-15', 20);
    const route = (price: bigint | null) => ({
      routeId: `route_${String(price)}`,
      modelId: model,
      landedUnitCosts: price === null ? null : uniform(price),
    });
    h.fakes.routeCosts.push(route(900_000_000n), route(500_000_000n), route(null));
    const measured = {
      attempts: 40,
      failures: 2,
      errorRateBps: 500,
      averageLatencyMs: 320,
      lastSuccessAt: '2035-05-15T00:00:00.000Z',
      lastFailureClass: 'NETWORK_TIMEOUT',
      openIncidents: 1,
    } as const;
    h.reliability.set(running.id, measured);
    const book = await h.prisma.supplyExpense.count();

    const result = await plan();
    expect(result).toMatchObject({ advisory: true, horizonDays: 30 });
    expect(result.renewals).toEqual({
      items: [
        [expiring, 10],
        [running, 20],
      ].map(([account, days]) => {
        const { id, displayName, currentTermId, termEndsAt } = account as SupplyAccountSummary;
        return {
          accountId: id,
          accountName: displayName,
          termId: currentTermId,
          endsAt: termEndsAt,
          daysRemaining: days,
          expectedCost: '120.000000000',
        };
      }),
      requiredBudget: '240.000000000',
      unknownCosts: 0,
    });
    expect(result.groups).toEqual([
      {
        supplierId: 'supplier_1',
        supplierName: 'Synthetic supplier',
        planId: 'plan_1',
        planName: 'Pro',
        accountIds: [expiring.id, running.id, suspended.id],
        unit: 'TOKENS_TOTAL',
        history: {
          recognizedExpense: '160.000000000', // 80 + 40 + 40
          incrementalExpense: '0.000000000',
          attributedNetRevenue: '60.000000000',
          grossProfit: '-100.000000000',
          grossProfitBasis: 'FULL',
          grossMarginBps: -16_667,
          pendingCostRecords: 0,
        },
        forecast: {
          averageDailyUnits: '3000000',
          demandUnits: '90000000',
          // What is left of 60M usable: 20M until 31 May, 40M until 10 June.
          availableUnits: '60000000',
          requiredUnits: '108000000',
          shortageUnits: '48000000',
          unusedUnits: '0',
        },
        recommendation: {
          quantity: 1,
          expectedCost: '120.000000000',
          unavailable: null,
          inputs: {
            observedFrom: '2035-05-01T00:00:00.000Z',
            observedDays: 20,
            observedUnits: '60000000',
            horizonDays: 30,
            reserveBps: 2_000,
            authorizedAccounts: 2,
            expiringAccounts: 2,
            unitsPerSubscription: '60000000',
            costPerSubscription: '120.000000000',
            seasonality: { status: 'NOT_ENOUGH_DATA', factorBps: null },
            reliability: {
              status: 'INFORMATION',
              accounts: [{ accountId: running.id, ...measured }],
            },
          },
        },
        comparison: {
          from: '2035-04-21T00:00:00.000Z',
          to: NOW.toISOString(),
          subscriptionCost: '160.000000000',
          meteredCost: '30.000000000', // 60M at the cheaper $0.50
          modelsWithoutMeteredCost: [],
        },
      },
    ]);

    // Without a metered route there is nothing to compare with, and that is what it says.
    h.fakes.routeCosts.length = 0;
    const [group] = (await plan('?horizonDays=5&reserveBps=0')).groups;
    expect(group?.comparison).toMatchObject({
      meteredCost: null,
      modelsWithoutMeteredCost: [model],
    });
    // 15M needed; half of 20M and a quarter of 40M are there in five days.
    expect(group?.forecast).toMatchObject({ availableUnits: '20000000', unusedUnits: '5000000' });
    expect(group?.recommendation).toMatchObject({ quantity: 0, expectedCost: '0.000000000' });
    expect(await h.prisma.supplyExpense.count()).toBe(book); // advice buys nothing
  });

  it('does not ask for a renewal that is already paid', async () => {
    const account = await subscription({}, '2035-05-01', 30);
    const next = termInput(account, [line('RENEWAL', '150')], 30, date('2035-05-31'));
    await recordTerm(h, next);
    expect((await plan()).renewals.items).toEqual([]);
    expect((await plan('?horizonDays=60')).renewals).toMatchObject({
      items: [{ termId: next.termId, expectedCost: '150.000000000' }],
      requiredBudget: '150.000000000',
    });
  });

  it('applies a season only with a year of history', async () => {
    const account = await subscription({ supplierId: 'supplier_2' }, '2034-04-21', 420);
    await use(account, '2034-05-01', 10);
    await use(account, '2034-06-01', 20);
    await use(account, '2035-05-10', 30);
    const [group] = (await plan()).groups;
    expect(group?.recommendation.inputs.seasonality).toEqual({
      status: 'APPLIED',
      factorBps: 20_000,
    });
    expect(group?.forecast.demandUnits).toBe('60000000');
  });

  it('gives a reason instead of a number it cannot compute', async () => {
    await subscription({ planId: 'no_card' }, '2035-05-01', 30, null);
    const costs = { input: '1', cachedInput: '1', cacheWrite: '1', output: '1' };
    await subscription({ planId: 'credits' }, '2035-05-01', 30, {
      allowanceUnit: 'CREDITS',
      allModels: false,
      models: [{ modelId: model, unitCosts: costs }],
    });
    await subscription({ planId: 'new' }, '2035-05-21', 30);
    addAccount(h, { archivedAt: NOW.toISOString() });
    const { groups } = await plan();
    expect(groups.map((g) => [g.planId, g.recommendation.unavailable])).toEqual([
      ['no_card', 'NO_RATE_CARD'],
      ['credits', 'UNIT_NOT_MEASURABLE'],
      ['new', 'NOT_ENOUGH_DATA'],
    ]);
    for (const { recommendation } of groups) {
      expect(recommendation).toMatchObject({ quantity: null, expectedCost: null });
      expect(recommendation.inputs.reliability).toEqual({
        status: 'NOT_ENOUGH_DATA',
        accounts: [],
      });
    }
  });
});

describe('overview', () => {
  const quota = (over: Partial<QuotaWindowView>) =>
    ({
      definitionId: 'own',
      unit: 'TOKENS_TOTAL',
      allowance: 100n,
      consumed: 40n,
      reserved: 10n,
      available: 50n,
      nextResetAt: null,
      usageSource: 'MEASURED',
      confidence: 'HIGH',
      stale: false,
      ...over,
    }) as QuotaWindowView;
  const answers = (account: SupplyAccountSummary, window: QuotaWindowView | null, holds = 0) =>
    h.capacity.set(account.id, {
      accountId: account.id,
      admits: true,
      windows: window ? [window] : [],
      tightest: window && { definitionId: window.definitionId, remaining: 0n, utilizationBps: 0 },
      confidence: 'HIGH',
      holds: Array.from({ length: holds }, () => ({})),
    } as unknown as AvailabilityView);
  const overview = async () =>
    supplyOverviewSchema.strict().parse(await read<SupplyOverviewDto>(h, '/overview'));

  it('counts accounts, shared capacity and the month once', async () => {
    // Its own month: nothing else in this database has cost or usage in it.
    const running = await subscription({}, '2035-09-01', 30, null);
    const held = await subscription({ state: 'LIMITED' }, '2035-09-01', 60, null);
    const requests = await subscription({ state: 'EXPIRING' }, '2035-09-01', 60, null);
    await subscription({ state: 'DEGRADED' }, '2035-09-01', 60, null);
    await subscription({ state: 'SUSPENDED' }, '2035-09-01', 60, null);
    addAccount(h, { archivedAt: NOW.toISOString(), state: 'ARCHIVED' });
    addAccount(h, { supplyType: 'WHOLESALE_METERED' });
    h.fakes.now = date('2035-09-10');
    await serveOn(h, { ws, model, usdCents: 700, attempts: [fixed(running.id)] });
    await serveOn(h, { ws, model, usdCents: 700, attempts: [fixed(held.id)] });
    h.fakes.now = date('2035-09-20');
    expect((await overview()).capacity).toEqual({ byUnit: [], accountsWithoutQuota: 4 });

    const shared = quota({ definitionId: 'shared', available: 7_000_000n, confidence: 'LOW' });
    answers(running, shared);
    answers(held, shared);
    // More of the shared quota, but nobody can be served from it.
    const blocked = await subscription({}, '2035-09-01', 60, null);
    answers(blocked, quota({ definitionId: 'blocked', available: 9_000_000n }), 1);
    answers(requests, quota({ unit: 'REQUESTS', allowance: 0n, usageSource: 'ESTIMATED' }));
    h.fakes.now = date('2035-09-17');
    const result = await overview();
    expect(result.accounts).toMatchObject({ active: 4, expiring: 2, degraded: 2 });
    expect(result.accounts.degradedAccountIds).toContain(blocked.id);
    expect(result.capacity).toEqual({
      byUnit: [
        {
          unit: 'REQUESTS',
          accounts: 1,
          allowance: '0',
          consumed: '40',
          reserved: '10',
          available: '50',
          utilizationBps: null,
          usageSource: 'ESTIMATED',
          confidence: 'HIGH',
        },
        {
          unit: 'TOKENS_TOTAL',
          accounts: 2,
          allowance: '100',
          consumed: '40',
          reserved: '10',
          available: '7000000',
          utilizationBps: 4_000,
          usageSource: 'MEASURED',
          confidence: 'LOW',
        },
      ],
      accountsWithoutQuota: 1,
    });
    expect(result.month).toMatchObject({
      from: '2035-09-01T00:00:00.000Z',
      // 16 days: $64 of the 30-day term and $32 of each of the five 60-day terms.
      recognizedExpense: '224.000000000',
      attributedNetRevenue: '14.000000000',
      grossProfit: '-210.000000000',
      consumedTokens: '14000000',
    });
    // 14M tokens in seven days: 2M a day.
    expect(result.forecast.capacityReserve).toEqual([
      { unit: 'REQUESTS', available: '50', averageDailyUnits: '0', daysOfCover: null },
      {
        unit: 'TOKENS_TOTAL',
        available: '7000000',
        averageDailyUnits: '2000000',
        daysOfCover: 3,
      },
    ]);
  });

  it('counts only what the router can use now, and says why the rest is out', async () => {
    const [start, days] = ['2035-10-01', 60] as const;
    const at = '2035-10-10';
    h.fakes.now = date(at);
    const add = async (
      over: Partial<SupplyAccountSummary> = {},
      agreement?: Partial<AgreementView>,
      holds = 0,
    ) => {
      const account = await subscription(over, start, days, null);
      if (agreement) h.agreements.set(account.agreementId, agreement);
      const window = quota({ definitionId: account.id, available: 1_000n });
      answers(account, window, holds);
      return account;
    };
    const serving = await add();
    const last = date(at).toISOString();
    const out: [SupplyAccountSummary, string[]][] = [
      [await add({ routingEnabled: false }), ['ROUTING_OFF']],
      [await add({}, { status: 'SUSPENDED' }), ['AGREEMENT_SUSPENDED']],
      [
        await add({ routingEnabled: false }, { status: 'PENDING_VERIFICATION' }),
        ['AGREEMENT_NOT_APPROVED', 'ROUTING_OFF'],
      ],
      [await add({}, { status: 'EXPIRED' }), ['AGREEMENT_NOT_APPROVED']],
      [await add({}, { validTo: last }), ['AGREEMENT_NOT_VALID_NOW']], // the end is exclusive
      [await add({}, { validFrom: null }), ['AGREEMENT_NOT_VALID_NOW']],
      [await add({}, {}, 1), ['ENFORCEMENT_HOLD']],
      [await add({ state: 'SUSPENDED' }), ['ACCOUNT_STATE']],
      [await add({ termEndsAt: last }), ['NO_CURRENT_TERM']],
    ];
    const result = await overview();
    expect(result.accounts).toMatchObject({ active: 1, expiring: 0 });
    expect(
      new Map(result.accounts.notInService.map((row) => [row.accountId, row.reasons])),
    ).toEqual(new Map(out.map(([account, reasons]) => [account.id, reasons])));
    expect(result.capacity).toMatchObject({
      byUnit: [{ accounts: 1, allowance: '100', available: '1000' }],
      accountsWithoutQuota: 0,
    });
    expect(result.forecast.capacityReserve).toMatchObject([{ available: '1000' }]);

    // The day the last obstacle goes, the account counts.
    h.agreements.clear();
    h.accounts.get(out[2]![0].id)!.routingEnabled = true;
    expect((await overview()).accounts.active).toBe(1 + 5);
    h.accounts.delete(serving.id);
    expect((await overview()).accounts.active).toBe(5);
  });

  it('is for operators only', async () => {
    const customer = { ...operator, isPlatformOperator: false };
    for (const path of ['overview', 'economics/summary', 'margin/breaches', 'procurement/plan']) {
      expect((await call(h, customer, 'GET', `${BASE}/${path}`)).status, path).toBe(403);
    }
  });
});
