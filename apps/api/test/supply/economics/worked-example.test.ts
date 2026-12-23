// One synthetic account from its purchase to the close of its month. The figures were worked out by
// hand (docs/agent-logs/TERRA.md); the API and the SQL of worked-example.queries.ts must both give them.
import pg from 'pg';
import { expect, it } from 'vitest';
import type { SupplyPeriodAllocationDto } from '@muxai/contracts';
import { CLOSE_PERIODS_JOB } from '../../../src/domains/supply/jobs/economics/economics-jobs.ts';
import { call, expectReconciled, operator, pricedModel, USD } from '../../billing/harness.ts';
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
} from './harness.ts';
import { trace, type Title } from './worked-example.queries.ts';

const TITLES = {
  purchase: '1 purchase: every entry of the procurement book',
  landed: '2 landed cost: purchase, tax, verification and fees, less refunds and credits',
  recognized: '3 recognized expense: total x complete days / days of the period, rounded down once',
  rate: '4 planning rate: landed cost / (allowance x target), per 1M units, rounded up once',
  requests: '5 requests: customer charge, expense of the request, planning figure, contribution',
  ledger: '6 ledger: the legs behind these charges (one amount from one account to another)',
  month: '7 month close: what usage carries and what nobody used; TOTAL is what was recognized',
  result: '8 result: paid revenue - recognized fixed cost - usage fees',
} satisfies Record<string, Title>;

it('follows $120 of capacity through 30 days and three requests', async () => {
  const h = await startSupplyHarness();
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    const at = (day: string) => (h.fakes.now = new Date(`2022-${day}Z`));
    const sql = async (title: keyof typeof TITLES) =>
      (await trace(db, account.id, h.fakes.now!))[TITLES[title]];

    // Bought on 1 June for 30 days: $100, tax $12.50, verification $7.50.
    at('06-01T00:00:00');
    const account = addAccount(h);
    const paidAt = '2022-06-01T00:00:00.000Z';
    const term = termInput(
      account,
      [
        line('PURCHASE', '100', { paidAt }),
        line('PROCUREMENT_TAX', '12.5', { paidAt }),
        line('VERIFICATION', '7.5', { paidAt }),
      ],
      30,
      new Date(paidAt),
    );
    await recordTerm(h, term);
    expect((await sql('purchase')).map((row) => [row.kind, row.usd])).toEqual([
      ['PURCHASE', '100.000000000'],
      ['PROCUREMENT_TAX', '12.500000000'],
      ['VERIFICATION', '7.500000000'],
    ]);
    expect(await sql('landed')).toEqual([
      { term_id: term.termId, purchase_usd: '100.000000000', landed_usd: '120.000000000' },
    ]);

    // 200M tokens, 60 % expected to be used: $120 / 120M = $1.00 per 1M.
    const published = await call<{ id: string }[]>(h, operator, 'POST', `${BASE}/cost-rates`, {
      accountId: account.id,
      termId: term.termId,
      allowance: '200000000',
      allowanceUnit: 'TOKENS_TOTAL',
      targetUtilizationBps: 6_000,
    });
    expect(published.status, published.body).toBe(201);
    expect(await sql('rate')).toMatchObject([
      { derived_usd_per_1m: '1.000000000', stored_usd_per_1m: '1.000000000' },
    ]);

    // Three requests of 60M, 30M and 10M tokens at a customer price of $3.00 per 1M.
    const model = await pricedModel(h, uniform(3n * USD));
    const [a, b] = [await fundedWorkspace(h, 40_000), await fundedWorkspace(h, 40_000)];
    const serve = (ws: string, millionTokens: number) =>
      serveOn(h, {
        ws,
        model,
        usdCents: millionTokens * 100,
        attempts: [
          fixed(account.id, { planningUnitCosts: uniform(USD), costRateId: published.data[0]!.id }),
        ],
      });
    at('06-05T12:00:00');
    await serve(a, 60);
    at('06-09T12:00:00');
    await serve(b, 30);

    // Ten complete days: a third of the cost, whatever was used.
    at('06-11T00:00:00');
    expect(await sql('recognized')).toMatchObject([
      { total_days: '30', elapsed_days: '10', recognized_usd: '40.000000000' },
    ]);
    expect((await economicsOf(h, account.id)).actual).toMatchObject({
      landedCost: '120.000000000',
      recognizedExpense: '40.000000000',
      attributedNetRevenue: '270.000000000',
      grossProfit: '230.000000000',
    });

    at('06-20T12:00:00');
    await serve(a, 10);
    const request = (tokens: string, charge: string, allocated: string) => ({
      tokens,
      charge_usd: charge,
      paid_usd: charge,
      supplier_cost_usd: '0.000000000', // the fixed price is booked already
      allocated_usd: allocated, // analytic: in no sum of expenses
      contribution_usd: charge,
    });
    expect(await sql('requests')).toMatchObject([
      request('60000000', '180.000000000', '60.000000000'),
      request('30000000', '90.000000000', '30.000000000'),
      request('10000000', '30.000000000', '10.000000000'),
    ]);
    const collected = (await sql('ledger')).filter((leg) => leg.to_account === 'REVENUE_USAGE');
    expect(collected.map((leg) => leg.usd)).toEqual([
      '180.000000000',
      '90.000000000',
      '30.000000000',
    ]);

    // The month closes one hour after it ended: $100 carried by usage, $20 by nobody.
    at('07-01T01:00:00');
    await h.runJob(CLOSE_PERIODS_JOB);
    const month = await sql('month');
    expect(
      month.map((row) => [row.line, row.workspace_id, row.consumed_units, row.cost_usd]),
    ).toEqual([
      ...[
        ['USED', a, '70000000', '70.000000000'],
        ['USED', b, '30000000', '30.000000000'],
      ].sort(([, x = ''], [, y = '']) => (x < y ? -1 : 1)),
      ['UNUSED', null, '0', '20.000000000'],
      ['TOTAL', null, '100000000', '120.000000000'],
    ]);
    expect(
      await read<SupplyPeriodAllocationDto>(
        h,
        `/accounts/${account.id}/allocations?period=2022-06`,
      ),
    ).toMatchObject({
      state: 'CLOSED',
      recognizedExpense: '120.000000000',
      unusedCapacityCost: '20.000000000',
    });

    expect(await sql('result')).toEqual([
      {
        revenue_usd: '300.000000000',
        recognized_usd: '120.000000000',
        fees_usd: '0.000000000',
        profit_usd: '180.000000000',
        margin_bps: 6_000,
      },
    ]);
    expect((await economicsOf(h, account.id)).actual).toMatchObject({
      attributedNetRevenue: '300.000000000',
      recognizedExpense: '120.000000000',
      incrementalExpense: '0.000000000',
      grossProfit: '180.000000000',
      grossMarginBps: 6_000,
      costPerMillionTokens: '1.200000000',
      revenuePerMillionTokens: '3.000000000',
    });
    expect(await h.procurement.findDifferences()).toEqual([]);
    await expectReconciled(h);
  } finally {
    await db.end();
    await h.close();
  }
});
