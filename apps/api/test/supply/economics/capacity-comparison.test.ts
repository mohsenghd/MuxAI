// Where economics and the capacity engine know different things, the figures say so (D9).
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import {
  formatNanoUsd,
  supplyAccountEconomicsSchema,
  supplyEconomicsSummarySchema,
  type SupplyAccountEconomicsDto,
  type SupplyEconomicsSummaryDto,
  type SupplyOverviewDto,
  type SupplyPeriodAllocationDto,
  type SupplyUsageDto,
} from '@muxai/contracts';
import { ReservationsService } from '../../../src/domains/billing/charging/reservations.service.ts';
import { ReconciliationService } from '../../../src/domains/billing/ledger/reconciliation.service.ts';
import { InterruptedRequestsJob } from '../../../src/domains/gateway/jobs/interrupted-requests.job.ts';
import { RequestLogService } from '../../../src/domains/gateway/request-log.service.ts';
import { AccountUsageService } from '../../../src/domains/supply/economics/account-usage.service.ts';
import { World, type Customer } from '../adversarial/world.ts';

const HOUR = 3_600_000;
const AGREED = {
  unrecordedAttempts: 0,
  unrecordedTokens: '0',
  upperBoundAttempts: 0,
  parkedHolds: 0,
  operatorCorrections: 0,
  acrossRangeEdge: 0,
};
let w: World;
let customer: Customer;
let id: string;
beforeAll(async () => {
  w = await World.start();
  customer = await w.customer();
});
beforeEach(async () => {
  id = (await w.supply(customer, 1)).accounts[0]!;
  expect((await w.chat(customer)).statusCode).toBe(200);
});
afterEach(async () => {
  vi.restoreAllMocks();
  w.t.clock.reset();
  await w.retireAll();
});
afterAll(async () => {
  expect(await w.t.app.get(ReconciliationService).findDifferences()).toEqual([]);
  await w.stop();
});

const economics = async (query = '') =>
  supplyAccountEconomicsSchema
    .strict()
    .parse(await w.ok<SupplyAccountEconomicsDto>('GET', `/accounts/${id}/economics${query}`));
const events = () =>
  w.t.db.supplyUsageEvent.findMany({
    where: { accountId: id },
    orderBy: { occurredAt: 'asc' },
  });
const tokensOf = (event: Awaited<ReturnType<typeof events>>[number] | undefined) =>
  String((event?.inputTokens ?? 0n) + (event?.outputTokens ?? 0n));

/** Sends a request whose process stops for good in the call that `stopIn` replaces. */
async function killed(stopIn: (stopped: () => Promise<never>) => void): Promise<void> {
  await new Promise<void>((resolve) => {
    stopIn(() => {
      resolve();
      return new Promise<never>(() => {});
    });
    void w.chat(customer);
  });
  vi.restoreAllMocks();
  w.t.clock.advance(6 * HOUR);
  await w.sweep();
  await w.t.app.get(ReservationsService).sweepExpired();
  await w.t.app.get(InterruptedRequestsJob).run();
}
const resolveHold = async () => {
  const requestId = (await events()).at(-1)!.requestId;
  const hold = await w.t.db.reservation.findUniqueOrThrow({ where: { requestId } });
  const res = await w.operator.request(
    'POST',
    `/api/admin/billing/reconciliation/holds/${hold.id}/resolve`,
    { action: 'release', supplierCost: null, reason: 'the customer got no answer' },
  );
  expect(res.statusCode, res.body).toBe(200);
};

it('agrees with the engine about a request that ended normally', async () => {
  const { actual, capacityComparison } = await economics();
  expect(capacityComparison).toEqual(AGREED);
  expect(actual).toMatchObject({
    consumedTokens: tokensOf((await events())[0]),
    confidence: 'HIGH',
    unknownUsageAttempts: 0,
  });
});

it('admits a request the engine settled and billing never heard of, and invents nothing', async () => {
  const before = await economics();
  await killed((stopped) =>
    vi.spyOn(RequestLogService.prototype, 'finished').mockImplementationOnce(stopped),
  );
  const [, lost] = await events();
  const { actual, utilization, capacityComparison, planning } = await economics();
  const missing = { ...AGREED, unrecordedAttempts: 1, unrecordedTokens: tokensOf(lost) };
  expect(lost?.upperBound).toBe(false);
  expect(missing.unrecordedTokens).not.toBe('0');
  expect(capacityComparison).toEqual({ ...missing, parkedHolds: 1 });
  expect(actual).toEqual({
    ...before.actual,
    recognizedExpense: actual.recognizedExpense, // time went by
    grossProfit: actual.grossProfit,
    grossMarginBps: actual.grossMarginBps,
    returnOnCostBps: actual.returnOnCostBps,
    costPerMillionTokens: actual.costPerMillionTokens,
    confidence: 'LOW',
    unknownUsageAttempts: 1,
  });
  expect(planning).toEqual(before.planning);
  expect(utilization).toMatchObject({
    consumed: before.utilization?.consumed,
    confidence: 'LOW',
  });

  // Every figure made of it says the same.
  const from = new Date(w.t.clock.now().getTime() - 12 * HOUR).toISOString();
  for (const groupBy of ['account', 'model', 'pool']) {
    const summary = supplyEconomicsSummarySchema
      .strict()
      .parse(
        await w.ok<SupplyEconomicsSummaryDto>(
          'GET',
          `/economics/summary?groupBy=${groupBy}&from=${from}`,
        ),
      );
    expect(summary.totals.confidence, groupBy).toBe('LOW');
    expect(summary.capacityComparison?.unrecordedAttempts, groupBy).toBeGreaterThan(0);
    expect(
      summary.rows.reduce((sum, row) => sum + row.unknownUsageAttempts, 0),
      groupBy,
    ).toBe(summary.totals.unknownUsageAttempts);
    if (groupBy === 'account')
      expect(summary.rows.find(({ key }) => key === id)).toMatchObject({
        confidence: 'LOW',
        unknownUsageAttempts: 1,
        attributedNetRevenue: before.actual.attributedNetRevenue,
      });
  }
  const { month } = await w.ok<SupplyOverviewDto>('GET', '/overview');
  expect(month.confidence).toBe('LOW');
  const split = await w.ok<SupplyPeriodAllocationDto>('GET', `/accounts/${id}/allocations`);
  expect(split.lines.map((line) => line.consumedUnits)).toEqual([before.actual.consumedTokens]);

  // Once the hold is given back no money is open; the tokens stay missing.
  await resolveHold();
  expect((await economics()).capacityComparison).toEqual(missing);
});

it('shows an attempt nobody counted, and the figure an operator gave it', async () => {
  await killed((stopped) => vi.spyOn(w.capacity, 'settle').mockImplementationOnce(stopped));
  expect((await economics()).capacityComparison).toEqual({
    ...AGREED,
    unrecordedAttempts: 1,
    upperBoundAttempts: 1, // the engine assumes the most; that is no figure to show here
    parkedHolds: 1,
  });
  const [reservation] = await w.t.db.supplyCapacityReservation.findMany({
    where: { accountId: id, state: 'RECONCILE' },
  });
  const url = `/capacity/reservations/${reservation?.id ?? ''}/resolve`;
  const usage = { inputTokens: 7, outputTokens: 5 };
  await w.ok('POST', url, { outcome: 'CONFIRM_USAGE', reason: 'read at the supplier', ...usage });
  const { actual, capacityComparison } = await economics();
  expect(capacityComparison).toEqual({
    ...AGREED,
    unrecordedAttempts: 1,
    unrecordedTokens: '12',
    parkedHolds: 1,
    operatorCorrections: 1,
  });
  expect(actual).toMatchObject({ confidence: 'LOW', unknownUsageAttempts: 1 });
});

it('counts an answer nobody measured to its end as unknown, like the usage report', async () => {
  // The customer left: billing charges what arrived, the engine keeps the most it can have been.
  const settle = w.capacity.settle.bind(w.capacity);
  vi.spyOn(w.capacity, 'settle').mockImplementationOnce((input) =>
    settle({ ...input, usage: null }),
  );
  const before = await economics();
  expect((await w.chat(customer)).statusCode).toBe(200);
  const { actual, capacityComparison } = await economics();
  const recorded = await w.t.db.usageRecord.findUniqueOrThrow({
    where: { requestId: (await events()).at(-1)!.requestId },
  });
  expect(capacityComparison).toEqual({ ...AGREED, upperBoundAttempts: 1 });
  expect(actual).toMatchObject({ confidence: 'LOW', unknownUsageAttempts: 1 });
  // What was delivered still counts and is still paid for.
  expect(BigInt(actual.consumedTokens)).toBe(
    BigInt(before.actual.consumedTokens) + recorded.inputTokens + recorded.outputTokens,
  );
  const from = new Date(w.t.clock.now().getTime() - 12 * HOUR).toISOString();
  const { rows } = await w.ok<SupplyUsageDto>('GET', `/usage?groupBy=account&from=${from}`);
  expect(rows.find((row) => row.key === id)?.unknownUsageAttempts).toBe('1');
});

it('takes back the warning when the operator finds that nothing was sent', async () => {
  await killed((stopped) => vi.spyOn(w.capacity, 'settle').mockImplementationOnce(stopped));
  const { id: reservationId } = await w.t.db.supplyCapacityReservation.findFirstOrThrow({
    where: { accountId: id, state: 'RECONCILE' },
  });
  await w.ok('POST', `/capacity/reservations/${reservationId}/resolve`, {
    outcome: 'NOT_SENT',
    reason: 'the supplier never saw it',
  });
  const { actual, capacityComparison } = await economics();
  expect(actual).toMatchObject({ confidence: 'HIGH', unknownUsageAttempts: 0 });
  expect(capacityComparison).toEqual({ ...AGREED, operatorCorrections: 1 });
});

it('counts what one side has inside the range and the other outside it', async () => {
  const finished = RequestLogService.prototype.finished;
  vi.spyOn(RequestLogService.prototype, 'finished').mockImplementationOnce(function (
    this: RequestLogService,
    ...args
  ) {
    w.t.clock.advance(2 * HOUR); // the engine has settled, billing has not
    return finished.apply(this, args);
  });
  expect((await w.chat(customer)).statusCode).toBe(200);
  const [first, second] = await events();
  const between = new Date(second!.occurredAt.getTime() + HOUR);
  const compare = (from: Date, to: Date) =>
    w.t.app.get(AccountUsageService).capacityComparison(w.t.db, [id], from, to);

  const past = await economics(`?asOf=${between.toISOString()}`);
  expect(past.actual).toMatchObject({ consumedTokens: tokensOf(first), unknownUsageAttempts: 0 });
  expect(past.capacityComparison).toEqual({ ...AGREED, acrossRangeEdge: 1 });
  const end = new Date(w.t.clock.now().getTime() + 1);
  expect(await compare(between, end)).toEqual({ ...AGREED, acrossRangeEdge: 1 });
  expect((await economics()).capacityComparison).toEqual(AGREED);
});

it('counts a refused attempt as the engine does, and books no fee for it', async () => {
  id = (await w.supply(customer, 1)).accounts[0]!;
  const term = await w.t.db.supplyTerm.findFirstOrThrow({ where: { accountId: id } });
  await w.ok('POST', '/cost-rates', {
    accountId: id,
    termId: term.id,
    allowance: '1000000000',
    allowanceUnit: 'TOKENS_TOTAL',
    targetUtilizationBps: 8_000,
    incrementalUnitCosts: { input: '0.001', cachedInput: '0', cacheWrite: '0', output: '0.001' },
  });
  await w.retireAll();
  const poolId = await w.pool([customer.workspaceId]);
  await w.ok('PUT', `/pools/${poolId}/members/${id}`, {});

  await w.control.faults({ rateLimit: { scope: 'account', resetSeconds: 1 }, times: 1 });
  await w.chat(customer);
  await w.advance(120_000);
  await w.control.faults({ serverError: 503, times: 1 });
  await w.chat(customer);
  await w.advance(120_000);
  await w.control.faults({});
  expect((await w.chat(customer)).statusCode).toBe(200);

  const attempts = await w.t.db.usageAttempt.findMany({ where: { supplyAccountId: id } });
  const served = attempts.filter(({ result }) => result === 'success');
  const refused = attempts.filter(({ result }) => result !== 'success');
  expect(new Set(refused.map(({ result }) => result))).toEqual(new Set(['rate_limited', 'error']));
  for (const { usage, supplierCost, allocatedCost } of refused) {
    expect(usage).toMatchObject({ source: 'estimated', outputTokens: 0 });
    expect(supplierCost).toBe(0n);
    expect(allocatedCost).toBeGreaterThan(0n); // it took capacity
  }
  const fees = served.reduce((sum, { supplierCost }) => sum + supplierCost!, 0n);
  expect(fees).toBeGreaterThan(0n);

  const { actual, capacityComparison } = await economics();
  const from = new Date(w.t.clock.now().getTime() - HOUR).toISOString();
  const { rows } = await w.ok<SupplyUsageDto>('GET', `/usage?groupBy=account&from=${from}`);
  const engine = rows.find(({ key }) => key === id)!;
  expect(engine).toMatchObject({ requests: String(attempts.length), usageSource: 'ESTIMATED' });
  expect(actual).toMatchObject({
    consumedTokens: String(BigInt(engine.inputTokens) + BigInt(engine.outputTokens)),
    usageSource: 'ESTIMATED',
    confidence: 'LOW',
    unknownUsageAttempts: 0,
    incrementalExpense: formatNanoUsd(fees),
    pendingCostRecords: 0,
  });
  expect(capacityComparison).toEqual(AGREED);
});
