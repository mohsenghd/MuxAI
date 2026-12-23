// Test 12 — financial settlement. A fixed subscription expense is recorded once, allocations never
// repeat it, and the procurement book, the customer ledger and the reports agree.
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  supplyEconomicsSummarySchema,
  type FinancialReportDto,
  type SupplyEconomicsSummaryDto,
  type SupplyExpenseDto,
} from '@muxai/contracts';
import { CLOSE_PERIODS_JOB } from '../../../src/domains/supply/jobs/economics/economics-jobs.ts';
import { call, expectReconciled, id, operator, pricedModel, USD } from '../../billing/harness.ts';
import {
  addAccount,
  BASE,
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

// Platform totals are asserted exactly: no other suite may book anything in 2018.
const START = new Date('2018-03-01T00:00:00Z');
const REQUESTS = 60;
let h: SupplyHarness;
const nano = (usd: string) => BigInt(usd.replace('.', ''));

beforeAll(async () => {
  h = await startSupplyHarness();
  h.fakes.now = START;
});
afterAll(async () => {
  await h.close();
});

it('Test 12: books the subscription once, however much it serves', async () => {
  const account = addAccount(h);
  const term = termInput(
    account,
    [line('PURCHASE', '100'), line('PROCUREMENT_TAX', '12.4'), line('VERIFICATION', '11.6')],
    31,
    START,
  );
  // The same purchase recorded by two callers at once, and again later.
  await Promise.all([recordTerm(h, term), recordTerm(h, term)]);
  await recordTerm(h, term);
  const book = () =>
    h.prisma.supplyExpense.findMany({ where: { accountId: account.id }, orderBy: { id: 'asc' } });
  const purchased = await book();
  expect(purchased).toHaveLength(3);
  expect(purchased.reduce((sum, row) => sum + row.amount, 0n)).toBe(124n * USD);

  // Truly parallel requests; every tenth carries a usage fee.
  h.fakes.now = new Date('2018-03-10T00:00:00Z');
  const model = await pricedModel(h);
  const ws = await fundedWorkspace(h, 50_000);
  const records = await Promise.all(
    Array.from({ length: REQUESTS }, (_, i) =>
      serveOn(h, {
        ws,
        model,
        usdCents: 300,
        attempts: [
          fixed(account.id, i % 10 === 0 ? { landedUnitCosts: uniform(10_000_000n) } : {}),
        ],
      }),
    ),
  );
  expect(await book()).toEqual(purchased);

  // $0.40 per 1M tokens x 3M x 60 = $72: known, and in no expense.
  const allocated = records
    .flatMap((r) => r.attempts)
    .reduce((s, a) => s + (a.allocatedCost ?? 0n), 0n);
  expect(allocated).toBe(72n * USD);
  expect(records.reduce((sum, r) => sum + (r.supplierCost ?? -1n), 0n)).toBe(180_000_000n);
  const mid = await economicsOf(h, account.id);
  expect(mid.planning.allocatedCost).toBe('72.000000000');
  expect(mid.actual).toMatchObject({
    landedCost: '124.000000000',
    recognizedExpense: '36.000000000', // nine of 31 days
    incrementalExpense: '0.180000000',
    attributedNetRevenue: '180.000000000',
    grossProfit: '143.820000000',
  });

  // Month end: used and unused capacity carry the whole cost, and nothing is added to the book.
  h.fakes.now = new Date('2018-04-02T00:00:00Z');
  await h.runJob(CLOSE_PERIODS_JOB);
  const lines = await h.prisma.supplyRevenueAllocation.findMany({
    where: { accountId: account.id, periodStart: START },
  });
  expect(lines.map((l) => [l.line, l.allocatedCost]).sort()).toEqual([
    ['UNUSED', 52n * USD],
    ['USED', 72n * USD],
  ]);
  expect(await book()).toEqual(purchased);

  // The three reports against the rows of the book.
  const range = 'from=2018-03-01T00:00:00Z&to=2018-04-01T00:00:00Z';
  const listed = await call<SupplyExpenseDto[]>(
    h,
    operator,
    'GET',
    `${BASE}/expenses?accountId=${account.id}&limit=100`,
  );
  expect(listed.data.reduce((sum, e) => sum + nano(e.recognizedToDate), 0n)).toBe(124n * USD);
  for (const groupBy of ['account', 'supplier', 'agreement', 'pool', 'model']) {
    const summary = supplyEconomicsSummarySchema.parse(
      await read<SupplyEconomicsSummaryDto>(h, `/economics/summary?groupBy=${groupBy}&${range}`),
    );
    expect(summary.totals, groupBy).toMatchObject({
      recognizedExpense: '124.000000000',
      incrementalExpense: '0.180000000',
      attributedNetRevenue: '180.000000000',
      grossProfit: '55.820000000',
      grossMarginBps: 3101,
      grossProfitBasis: 'FULL',
      purchaseCost: '100.000000000',
      landedCost: '124.000000000',
      consumedTokens: '180000000',
      usageSource: 'MEASURED',
      confidence: 'HIGH',
      unknownUsageAttempts: 0,
      costPerMillionTokens: '0.688888889', // 124 / 180, half up
      revenuePerMillionTokens: '1.000000000',
    });
    // Only a model leaves the unused capacity out of its own profit.
    for (const row of summary.rows) {
      const partial = groupBy === 'model' && row.line === 'GROUP';
      expect(row.grossProfitBasis).toBe(partial ? 'BEFORE_UNUSED_CAPACITY_COST' : 'FULL');
    }
    const sum = (key: 'recognizedExpense' | 'grossProfit' | 'attributedNetRevenue') =>
      summary.rows.reduce((total, row) => total + nano(row[key]), 0n);
    expect(sum('recognizedExpense')).toBe(124n * USD);
    expect(sum('attributedNetRevenue')).toBe(180n * USD);
    expect(sum('grossProfit')).toBe(nano('55.820000000'));
  }

  const { data: report } = await call<FinancialReportDto>(
    h,
    operator,
    'GET',
    `/api/admin/billing/report?groupBy=model&${range}`,
  );
  expect(report.totals).toMatchObject({
    supplierCost: '0.180000000',
    grossProfit: '179.820000000',
    grossProfitBasis: 'BEFORE_FIXED_CAPACITY_COST',
  });
  expect(report.supply).toEqual({
    requestProfitBasis: 'CONTRIBUTION_BEFORE_FIXED_CAPACITY_COST',
    fixedCapacityCost: '124.000000000',
    invoicedUsageFees: '0.000000000',
    grossProfitAfterFixedCapacity: '55.820000000',
    grossMarginAfterFixedCapacityBps: 3101,
    accounts: [
      {
        accountId: account.id,
        accountName: account.displayName,
        fixedCapacityCost: '124.000000000',
        invoicedUsageFees: '0.000000000',
      },
    ],
  });
  const one = `/api/admin/billing/report?groupBy=model&workspaceId=${ws}&${range}`;
  expect((await call<FinancialReportDto>(h, operator, 'GET', one)).data.supply).toBeNull();

  // Neither book knows the other's entries, and both are consistent.
  const requestIds = records.map((r) => r.requestId);
  expect(
    await h.prisma.ledgerTransaction.count({
      where: { relatedRequestId: { in: requestIds }, type: 'SETTLE' },
    }),
  ).toBe(REQUESTS);
  expect(await h.procurement.findDifferences()).toEqual([]);
  await expectReconciled(h);
});

it('keeps the whole cost of a term apart from the part of a shorter range', async () => {
  // Ten of the 31 days of March: the term is in service, its cost is recognized in part.
  const range = 'from=2018-03-11T00:00:00Z&to=2018-03-21T00:00:00Z';
  const { totals } = await read<SupplyEconomicsSummaryDto>(h, `/economics/summary?${range}`);
  expect(totals).toMatchObject({
    purchaseCost: '100.000000000',
    landedCost: '124.000000000',
    recognizedExpense: '40.000000000',
    procurementPaid: '0.000000000',
    costPerMillionTokens: null,
    revenuePerMillionTokens: null,
  });
  const after = 'from=2018-04-01T00:00:00Z&to=2018-04-02T00:00:00Z';
  expect(
    (await read<SupplyEconomicsSummaryDto>(h, `/economics/summary?${after}`)).totals,
  ).toMatchObject({ purchaseCost: '0.000000000', landedCost: '0.000000000' });
});

it('keeps costs that belong to no account in the total', async () => {
  h.fakes.now = new Date('2018-06-10T00:00:00Z');
  const [inPool, inTwo] = [
    addAccount(h, { poolIds: ['pool_a'] }),
    addAccount(h, { poolIds: ['pool_a', 'pool_b'] }),
  ];
  const june = new Date('2018-06-01T00:00:00Z');
  await recordTerm(h, termInput(inPool, [line('PURCHASE', '30')], 30, june));
  await recordTerm(h, termInput(inTwo, [line('PURCHASE', '60')], 30, june));
  const fee = await call(h, operator, 'POST', `${BASE}/expenses`, {
    kind: 'OTHER_FEE',
    amount: '5',
    currency: 'USD',
    paidAt: '2018-06-05T00:00:00.000Z',
    agreementId: inPool.agreementId,
    recognition: 'IMMEDIATE',
    idempotencyKey: id('legal'),
  });
  expect(fee.status, fee.body).toBe(201);
  const rows = async (groupBy: string) => {
    const { rows: found, totals } = await read<SupplyEconomicsSummaryDto>(
      h,
      `/economics/summary?groupBy=${groupBy}`,
    );
    expect(totals.recognizedExpense).toBe('32.000000000'); // nine days of 90/30, plus 5
    return new Map(found.map((row) => [row.key ?? row.line, row.recognizedExpense]));
  };
  expect(await rows('pool')).toEqual(
    new Map([
      ['pool_a', '9.000000000'],
      ['SEVERAL_POOLS', '18.000000000'],
      ['NOT_ATTRIBUTED', '5.000000000'],
    ]),
  );
  expect(await rows('agreement')).toEqual(
    new Map([
      [inPool.agreementId, '14.000000000'],
      [inTwo.agreementId, '18.000000000'],
    ]),
  );
  expect(await rows('supplier')).toEqual(new Map([['supplier_1', '32.000000000']]));
  expect(await rows('model')).toEqual(
    new Map([
      ['UNUSED_CAPACITY', '27.000000000'],
      ['NOT_ATTRIBUTED', '5.000000000'],
    ]),
  );
  const later = `${BASE}/economics/summary?to=2018-07-01T00:00:00Z`;
  expect((await call(h, operator, 'GET', later)).status).toBe(400);
  expect(await h.procurement.findDifferences()).toEqual([]);
});
