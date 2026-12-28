// Billing and the real capacity engine on one HYBRID account: what the engine counts against its
// cap is what the books carry. Nothing of the capacity engine is faked here. All of it in 2034.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  SUPPLY_CAPACITY_PORT,
  type ReconciliationHoldDto,
  type ReconciliationUsageDto,
  type RouteAttempt,
  type SupplyCapacityPort,
  type SupplyCostExposureDto,
  type SupplyThreeWayDto,
} from '@muxai/contracts';
import { ReservationsService } from '../../../src/domains/billing/charging/reservations.service.ts';
import { CapacityReservationsService } from '../../../src/domains/supply/capacity/capacity-reservations.service.ts';
import {
  authorizeInput,
  call,
  expectReconciled,
  operator,
  pricedModel,
  providerUsage,
  USD,
  waitForBlockedBackends,
} from '../../billing/harness.ts';
import { closeOpenOverflows } from '../open-overflows.ts';
import {
  addAccount,
  BASE,
  DAY,
  fixed,
  fundedWorkspace,
  line,
  read,
  recordTerm,
  startSupplyHarness,
  termInput,
  uniform,
  type SupplyHarness,
} from './harness.ts';

const START = new Date('2034-04-01T00:00:00.000Z');
const BUNDLE = 1_000_000;
let h: SupplyHarness;
let engine: SupplyCapacityPort;
let model: string;
/** Reservations that suites with the double wrote by hand into the same database. */
let before: Awaited<ReturnType<SupplyCapacityPort['invariants']>>;

beforeAll(async () => {
  h = await startSupplyHarness({ realEngine: true });
  h.fakes.now = START;
  engine = h.app.get<SupplyCapacityPort>(SUPPLY_CAPACITY_PORT);
  before = await engine.invariants();
  model = await pricedModel(h, uniform(10n * USD));
});
afterAll(async () => {
  await closeOpenOverflows(h.app, operator);
  await h.close();
});

/** From here on the seller charges beyond this many tokens. */
const meteredLimit = (accountId: string, allowance: number, overflowMetered = true) =>
  h.prisma.supplyQuotaDefinition.create({
    data: {
      scope: 'ACCOUNT',
      scopeId: accountId,
      unit: 'TOKENS_TOTAL',
      windowKind: 'FIXED',
      renews: false,
      overflowMetered,
      anchorAt: START,
      windowSeconds: 365 * 86_400,
      allowance: BigInt(allowance),
      createdAt: START,
      updatedAt: START,
    },
  });

/** A bundle of 1M tokens, then $3 per 1M tokens up to $100, or a documented stop of the seller. */
async function hybrid({ stops = false } = {}) {
  h.fakes.now = START;
  const account = addAccount(h, { commercialMode: 'HYBRID' });
  const { id: accountId, agreementId } = account;
  const overflowCap = 100n * USD;
  h.agreements.set(agreementId, { overflowCap });
  h.scopes.set(accountId, {
    accountId,
    agreementId,
    quotaGroupIds: [],
    accountMaxConcurrency: null,
    groupMaxConcurrency: {},
    poolMaxConcurrency: {},
    termEndsAt: new Date(START.getTime() + 365 * DAY).toISOString(),
    overage: {
      commercialMode: 'HYBRID',
      overage: stops ? 'HARD_STOP' : 'AUTOMATIC_METERED',
      supplierHardStopAvailable: false,
      quotaReport: false,
      chargeUnits: ['TOKENS_TOTAL'],
      modelIds: [model],
      exclusiveUse: true,
      overflowCap,
    },
  });
  await meteredLimit(accountId, BUNDLE, !stops);
  const term = termInput(account, [line('PURCHASE', '120')], 365, START);
  await recordTerm(h, term);
  const rate = await call(h, operator, 'POST', `${BASE}/cost-rates`, {
    accountId,
    termId: term.termId,
    allowance: String(BUNDLE),
    allowanceUnit: 'TOKENS_TOTAL',
    targetUtilizationBps: 10_000,
    overflowUnitCosts: { input: '3', cachedInput: '3', cacheWrite: '3', output: '3' },
  });
  expect(rate.status, rate.body).toBe(201);
  h.fakes.now = new Date(START.getTime() + DAY);
  return { accountId, agreementId, ws: await fundedWorkspace(h, 10_000) };
}
type Hybrid = Awaited<ReturnType<typeof hybrid>>;

/** One attempt as the gateway makes it: reserve, dispatch, settle the engine, hand over the split. */
async function attemptOn(
  { accountId, agreementId, ws }: Hybrid,
  requestId: string,
  tokens: number,
  {
    settles = true,
    priced = true,
    rated = true,
    attempt = 0,
    over = {} as Partial<RouteAttempt>,
    onTheWay = async (): Promise<unknown> => undefined,
  } = {},
) {
  const cost = await h.costs.effectiveUnitCosts(accountId, model, h.fakes.now!);
  const unitCosts = cost!.overflowUnitCosts!;
  const reserved = await engine.reserve({
    source: {
      routeId: 'route_1',
      providerId: 'provider_1',
      accountId,
      poolId: null,
      agreementId,
      supplyType: 'SUBSCRIPTION_CAPACITY',
      costBasis: 'FIXED_CAPACITY',
    },
    requestId,
    attempt,
    modelId: model,
    workspaceId: ws,
    estimate: { requests: 1, inputTokens: 0, maxOutputTokens: tokens },
    holdForMs: 60_000,
    ...(rated ? { overflow: { unitCosts, costRateId: cost!.costRateId } } : {}),
  });
  if (!reserved.ok) throw new Error(`refused: ${reserved.reason}`);
  const { reservationId, overflowHeldCost = 0n } = reserved;
  await engine.markDispatched(reservationId);
  await onTheWay();
  const usage = providerUsage({ outputTokens: tokens });
  const settle = async () =>
    (await engine.settle({ reservationId, reachedProvider: true, definitiveError: false, usage }))
      .overage;
  const overage = settles
    ? await settle()
    : { split: 'UNKNOWN' as const, usage: null, heldCost: overflowHeldCost };
  return {
    reservationId,
    settle,
    split: overage?.split,
    attempt: fixed(accountId, {
      usage,
      planningUnitCosts: cost!.unitCosts,
      costRateId: cost!.costRateId,
      capacityReservationId: reservationId,
      ...(overage
        ? { overage: { ...overage, unitCosts: priced && rated ? unitCosts : null } }
        : {}),
      ...over,
    }),
  };
}

async function serve(on: Hybrid, tokens: number, options: Parameters<typeof attemptOn>[3] = {}) {
  const input = authorizeInput(on.ws, model, tokens);
  const auth = await h.billing.authorize(input);
  const done = await attemptOn(on, input.requestId, tokens, options);
  await settleBilling(auth.reservationId, tokens, [done.attempt]);
  return { ...done, record: await recordOf(auth.reservationId) };
}
const settleBilling = (reservationId: string, tokens: number, attempts: RouteAttempt[]) =>
  h.billing.settle({
    reservationId,
    usage: providerUsage({ outputTokens: tokens }),
    outcome: 'completed',
    attempts,
  });
const recordOf = (reservationId: string) =>
  h.prisma.usageRecord.findUniqueOrThrow({
    where: { reservationId },
    include: { attempts: { orderBy: { position: 'asc' } } },
  });

const state = async ({ accountId }: Hybrid) => (await engine.overflow([accountId])).get(accountId);
const resolve = async (recordId: string, supplierCost: string, over: object = {}) => {
  const { status, body } = await call(
    h,
    operator,
    'POST',
    `/api/admin/billing/reconciliation/usage/${recordId}/resolve`,
    { supplierCost, reason: 'invoice', ...over },
  );
  return { status, error: JSON.parse(body).error as { code: string; details: object } | undefined };
};
const listed = async (recordId: string) => {
  const path = '/api/admin/billing/reconciliation/usage?limit=100';
  const { data } = await call<ReconciliationUsageDto[]>(h, operator, 'GET', path);
  return data.find(({ usageRecordId }) => usageRecordId === recordId);
};
const noDifference = async () => {
  expect(await h.procurement.findDifferences()).toEqual([]);
  expect(await engine.invariants()).toEqual(before);
};

it('has the engine that the application runs, not the double', () => {
  expect(engine.constructor.name).toBe('CapacityService');
});

describe('a request on a HYBRID account', () => {
  it('inside the bundle is prepaid: nothing is metered', async () => {
    const on = await hybrid();
    const { split, record } = await serve(on, 400_000);
    expect(split).toBe('NONE');
    expect(record).toMatchObject({ supplierCost: 0n, reconciliation: 'NONE' });
    expect(record.attempts).toMatchObject([{ overflowSplit: 'NONE', overflowCost: null }]);
    expect(await state(on)).toMatchObject({ spentCost: 0n, heldCost: 0n, openCost: 0n });
    await noDifference();
  });

  it('wholly beyond it costs the metered rate, once, on both sides', async () => {
    const on = await hybrid();
    await serve(on, BUNDLE);
    const { split, settle, attempt, record } = await serve(on, 500_000);
    expect(split).toBe('KNOWN');
    const cost = 1_500_000_000n; // 500,000 tokens at $3 per 1M
    expect(record).toMatchObject({ supplierCost: cost, reconciliation: 'NONE' });
    // Both settlements arrive a second time.
    await settle();
    await settleBilling(record.reservationId, 500_000, [attempt]);
    expect((await recordOf(record.reservationId)).attempts).toMatchObject([
      { overflowSplit: 'KNOWN', overflowCost: cost, supplierCost: cost },
    ]);
    expect(await state(on)).toMatchObject({ spentCost: cost, heldCost: 0n, openCost: 0n });
    expect(await h.prisma.supplyExpense.count({ where: { accountId: on.accountId } })).toBe(1);
    await noDifference();
  });

  it('on the boundary books nothing until the operator states the cost', async () => {
    const on = await hybrid();
    await serve(on, 400_000);
    const { split, record } = await serve(on, 900_000); // 600,000 are left
    expect(split).toBe('UNKNOWN');
    expect(record).toMatchObject({ supplierCost: null, reconciliation: 'PENDING' });
    expect(record.reconciliationReasons).toContain('OVERAGE_SPLIT_UNKNOWN');
    const worst = 2_700_000_000n;
    expect(record.attempts).toMatchObject([{ overflowExposure: worst, overflowCost: null }]);
    expect(await state(on)).toMatchObject({ spentCost: 0n, heldCost: 0n, openCost: worst });
    const exposure = await read<SupplyCostExposureDto>(h, `/accounts/${on.accountId}/exposure`);
    expect(exposure.overflow).toMatchObject({
      open: '2.700000000',
      openExposure: '2.700000000',
      unused: '97.300000000',
    });
    await noDifference(); // open is open on both sides

    // Billing fails after the engine was told: neither side keeps the figure.
    h.fakes.auditFails = true;
    try {
      expect((await resolve(record.id, '0.9')).status).toBe(500);
    } finally {
      h.fakes.auditFails = false;
    }
    expect(await state(on)).toMatchObject({ spentCost: 0n, openCost: worst });
    expect(await recordOf(record.reservationId)).toMatchObject({ reconciliation: 'PENDING' });

    expect((await resolve(record.id, '0.9')).status).toBe(200); // 300,000 were beyond
    expect(await state(on)).toMatchObject({ spentCost: 900_000_000n, openCost: 0n });
    expect(await recordOf(record.reservationId)).toMatchObject({
      reconciliation: 'RESOLVED',
      supplierCost: 900_000_000n,
      attempts: [{ overflowResolvedCost: 900_000_000n }],
    });
    const sides = await read<SupplyThreeWayDto>(h, `/accounts/${on.accountId}/reconciliation`);
    expect(sides.cost.overflow).toMatchObject({ booked: '0.900000000', engine: '0.900000000' });
    await noDifference();
  });

  it('takes a figure above the bound only when it is confirmed, and then on both sides', async () => {
    const on = await hybrid();
    await serve(on, 400_000);
    const { record } = await serve(on, 900_000);
    expect(await resolve(record.id, '3')).toMatchObject({
      status: 409,
      error: {
        code: 'SUPPLIER_COST_ABOVE_BOUND',
        details: { supplierCostBound: '2.700000000' },
      },
    });
    expect(await state(on)).toMatchObject({ spentCost: 0n, openCost: 2_700_000_000n });
    expect((await resolve(record.id, '3', { confirmAboveBound: true })).status).toBe(200);
    expect(await state(on)).toMatchObject({ spentCost: 3n * USD, openCost: 0n });
    await noDifference();
  });
});

describe('a cost the engine metered and billing cannot confirm', () => {
  /** The rate did not reach billing, so the split does not add up there. */
  async function doubted() {
    const on = await hybrid();
    await serve(on, BUNDLE);
    const served = await serve(on, 500_000, { priced: false });
    expect(served.split).toBe('KNOWN');
    expect(served.record.reconciliationReasons).toContain('OVERAGE_SPLIT_UNKNOWN');
    expect(await state(on)).toMatchObject({ spentCost: 1_500_000_000n });
    return { on, ...served };
  }

  it('is corrected once by the stated figure', async () => {
    const { on, record } = await doubted();
    expect((await resolve(record.id, '1.2')).status).toBe(200);
    expect(await state(on)).toMatchObject({ spentCost: 1_200_000_000n });
    await noDifference();
    // The request is answered; billing itself takes no second figure.
    expect(await resolve(record.id, '1.1')).toMatchObject({
      status: 409,
      error: { code: 'ALREADY_RESOLVED' },
    });
    expect(await state(on)).toMatchObject({ spentCost: 1_200_000_000n });
  });

  it('that was corrected before stands: the operator is told the figure that agrees', async () => {
    const { on, record, reservationId } = await doubted();
    await h.prisma.$transaction((transaction) =>
      engine.resolveOverflow(
        { reservationId, cost: USD, operatorUserId: 'operator', reason: 'by hand' },
        { transaction },
      ),
    );
    expect(await resolve(record.id, '1.2')).toMatchObject({
      status: 409,
      error: {
        code: 'OVERFLOW_NOT_OPEN',
        details: { split: 'KNOWN', supplierCost: '1.000000000' },
      },
    });
    expect(await recordOf(record.reservationId)).toMatchObject({ reconciliation: 'PENDING' });
    expect(await state(on)).toMatchObject({ spentCost: USD });
    expect((await resolve(record.id, '1')).status).toBe(200);
    await noDifference();
  });

  it('waits while the engine has no settlement yet', async () => {
    const on = await hybrid();
    await serve(on, BUNDLE);
    const { record, settle } = await serve(on, 500_000, { settles: false });
    expect(await resolve(record.id, '1.5')).toMatchObject({
      status: 409,
      error: { code: 'OVERFLOW_NOT_OPEN', details: { split: 'HELD', supplierCost: null } },
    });
    expect(await recordOf(record.reservationId)).toMatchObject({ reconciliation: 'PENDING' });
    expect((await settle())?.split).toBe('KNOWN'); // the repeated settlement
    expect((await resolve(record.id, '1.5')).status).toBe(200);
    expect(await state(on)).toMatchObject({ spentCost: 1_500_000_000n, heldCost: 0n });
    await noDifference();
  });

  it('stays with its attempt when another one of the request is open too', async () => {
    const on = await hybrid();
    await serve(on, BUNDLE);
    const input = authorizeInput(on.ws, model, 500_000);
    const auth = await h.billing.authorize(input);
    const failed = await attemptOn(on, input.requestId, 100_000, {
      priced: false,
      over: { result: 'error' },
    });
    const last = await attemptOn(on, input.requestId, 500_000, { priced: false, attempt: 1 });
    await settleBilling(auth.reservationId, 500_000, [failed.attempt, last.attempt]);
    const { id: recordId } = await recordOf(auth.reservationId);
    // $0.30 was metered for the first one; the invoice says $1.70 for both.
    expect((await resolve(recordId, '1.7')).status).toBe(200);
    expect((await recordOf(auth.reservationId)).attempts).toMatchObject([
      { overflowResolvedCost: 300_000_000n },
      { overflowResolvedCost: 1_400_000_000n },
    ]);
    expect(await state(on)).toMatchObject({ spentCost: 1_700_000_000n });
    await noDifference();
  });
});

/** What the sweep does with this one; the rest of the shared database stays as it is. */
const sweep = (reservationId: string) =>
  (
    h.app.get(CapacityReservationsService) as unknown as {
      recover(id: string): Promise<'released' | 'reconciled' | null>;
    }
  ).recover(reservationId);
const rowOf = (reservationId: string) =>
  h.prisma.supplyOverflowUsage.findUnique({ where: { reservationId } });
const stateOf = async (id: string) =>
  (await h.prisma.supplyCapacityReservation.findUniqueOrThrow({ where: { id } })).state;
/** What an operator found out about the capacity of a lost request. */
const decide = async (reservationId: string, decision: object) => {
  const path = `${BASE}/capacity/reservations/${reservationId}/resolve`;
  const { status, body } = await call(h, operator, 'POST', path, { reason: 'log', ...decision });
  expect(status, body).toBe(200);
};

describe('an overflow billing takes for open and the engine does not', () => {
  /** The bundle covered it, but the answer of the settlement was lost, and the hold ran out. */
  async function lost() {
    const on = await hybrid();
    const served = await serve(on, 400_000, { settles: false });
    expect(served.record.reconciliationReasons).toContain('OVERAGE_SPLIT_UNKNOWN');
    expect((await resolve(served.record.id, '0')).error?.code).toBe('OVERFLOW_NOT_OPEN'); // HELD
    h.fakes.now = new Date(h.fakes.now!.getTime() + DAY);
    expect(await sweep(served.reservationId)).toBe('reconciled');
    expect(await rowOf(served.reservationId)).toMatchObject({ split: 'NONE', cost: 0n });
    expect(await stateOf(served.reservationId)).toBe('RECONCILE');
    return { on, ...served };
  }
  /** The same without a metered rate: the engine has no row about an overflow at all. */
  async function lostUnrated() {
    const on = await hybrid({ stops: true });
    const served = await serve(on, 400_000, { settles: false, rated: false });
    h.fakes.now = new Date(h.fakes.now!.getTime() + DAY);
    expect(await sweep(served.reservationId)).toBe('reconciled');
    expect(await rowOf(served.reservationId)).toBeNull();
    return { on, ...served };
  }
  async function decidedByOperator() {
    const served = await lost();
    await decide(served.reservationId, { outcome: 'KEEP_ESTIMATE' });
    return stillPrepaid(served);
  }
  async function decidedByLateResult() {
    const served = await lost();
    expect((await served.settle())?.split).toBe('NONE');
    return stillPrepaid(served);
  }
  async function stillPrepaid(served: Awaited<ReturnType<typeof lost>>) {
    expect(await stateOf(served.reservationId)).toBe('SETTLED');
    expect(await rowOf(served.reservationId)).toMatchObject({ split: 'NONE', cost: 0n });
    return served;
  }
  /**
   * No metered rate, which is allowed only while the seller stops at the limit. That it goes on and
   * charges beyond 100,000 tokens is recorded when the request is already on its way.
   */
  async function unpriced() {
    const on = await hybrid({ stops: true });
    const served = await serve(on, 400_000, {
      rated: false,
      onTheWay: () => meteredLimit(on.accountId, 100_000),
    });
    expect(served.split).toBe('UNKNOWN');
    expect(served.record).toMatchObject({ supplierCost: null, reconciliation: 'PENDING' });
    expect(served.record.reconciliationReasons).toContain('OVERAGE_SPLIT_UNKNOWN');
    expect(await rowOf(served.reservationId)).toBeNull();
    return { on, ...served };
  }

  it.each([
    ['closed as prepaid by the sweep', lost],
    ['closed by the sweep, without a rate', lostUnrated],
  ])('takes no cost while its capacity is undecided: %s', async (_name, arrange) => {
    const { on, record, reservationId } = await arrange();
    const [booked, audits] = [await recordOf(record.reservationId), h.fakes.audits.length];
    for (const stated of ['0', '0.4']) {
      expect(await resolve(record.id, stated, { confirmAboveBound: true })).toMatchObject({
        status: 409,
        error: { code: 'CAPACITY_IN_RECONCILE', details: { reservationIds: [reservationId] } },
      });
    }
    // Before the question whether the figure is too high: that one is for later.
    expect((await resolve(record.id, '50')).error?.code).toBe('CAPACITY_IN_RECONCILE');
    expect(await recordOf(record.reservationId)).toEqual(booked);
    expect(booked).toMatchObject({ reconciliation: 'PENDING', supplierCost: null });
    expect(h.fakes.audits).toHaveLength(audits);
    expect(await state(on)).toMatchObject({ spentCost: 0n, heldCost: 0n, openCost: 0n });
    await noDifference();
  });

  it('has its cost on the cap when others used its room before the capacity was decided', async () => {
    const { on, record, reservationId } = await lost(); // counted with 400,000 of the 1M
    expect((await serve(on, 600_000)).split).toBe('NONE'); // fits beside the estimate
    const third = await serve(on, 300_000); // fits only if the lost request used nothing
    expect(third.split).toBe('UNKNOWN');
    expect(await state(on)).toMatchObject({ spentCost: 0n, openCost: 900_000_000n });
    await decide(reservationId, {
      outcome: 'CONFIRM_USAGE',
      inputTokens: 0,
      outputTokens: 400_000,
    });
    const worst = 1_200_000_000n;
    expect(await rowOf(reservationId)).toMatchObject({ split: 'UNKNOWN', openCost: worst });
    expect(await state(on)).toMatchObject({ spentCost: 0n, openCost: 900_000_000n + worst });

    expect((await resolve(record.id, '0.4')).status).toBe(200);
    expect(await recordOf(record.reservationId)).toMatchObject({
      reconciliation: 'RESOLVED',
      supplierCost: 400_000_000n,
      attempts: [{ overflowSplit: 'UNKNOWN', overflowResolvedCost: 400_000_000n }],
    });
    expect(await state(on)).toMatchObject({ spentCost: 400_000_000n, openCost: 900_000_000n });
    expect(h.fakes.audits.at(-1)?.metadata).not.toHaveProperty('prepaidReservations');
    // Once: a second figure is refused on both sides.
    expect((await resolve(record.id, '0.4')).error?.code).toBe('ALREADY_RESOLVED');
    expect((await resolve(third.record.id, '0.5')).status).toBe(200);
    expect(await state(on)).toMatchObject({ spentCost: 900_000_000n, openCost: 0n });
    const sides = await read<SupplyThreeWayDto>(h, `/accounts/${on.accountId}/reconciliation`);
    expect(sides.cost.overflow).toMatchObject({ booked: '0.900000000', engine: '0.900000000' });
    await noDifference();
  });

  it.each([
    ['prepaid, says the operator, no cost', decidedByOperator, '0', 0n],
    ['prepaid, says the operator, a cost on the invoice', decidedByOperator, '0.4', 400_000_000n],
    ['prepaid, says the late result, no cost', decidedByLateResult, '0', 0n],
    [
      'prepaid, says the late result, a cost on the invoice',
      decidedByLateResult,
      '0.4',
      400_000_000n,
    ],
    ['never let beyond the bundle, no cost', unpriced, '0', 0n],
    ['never let beyond the bundle, a cost on the invoice', unpriced, '0.4', 400_000_000n],
  ])('is answered by the operator all the same: %s', async (_name, arrange, stated, cost) => {
    const { on, record, reservationId } = await arrange();
    const { status, error } = await resolve(record.id, stated, { confirmAboveBound: true });
    expect([status, error]).toEqual([200, undefined]);
    // A real supplier charge overrides the prepaid estimate without inventing a unit split.
    expect(await recordOf(record.reservationId)).toMatchObject({
      reconciliation: 'RESOLVED',
      supplierCost: cost,
      attempts: [{ overflowSplit: 'UNKNOWN', overflowResolvedCost: cost }],
    });
    expect(await state(on)).toMatchObject({ spentCost: cost, heldCost: 0n, openCost: 0n });
    if (cost) {
      expect(await rowOf(reservationId)).toMatchObject({
        split: 'UNKNOWN',
        cost,
        openCost: 0n,
        overflowUsage: null,
        resolvedByUserId: 'operator',
        resolutionReason: 'invoice',
      });
      expect(h.fakes.audits.at(-1)?.metadata).not.toHaveProperty('prepaidReservations');
    } else {
      expect(h.fakes.audits.at(-1)?.metadata).toMatchObject({
        prepaidReservations: [reservationId],
      });
    }
    const amount = stated === '0' ? '0.000000000' : '0.400000000';
    const sides = await read<SupplyThreeWayDto>(h, `/accounts/${on.accountId}/reconciliation`);
    expect(sides.cost).toMatchObject({
      bookedUsage: amount,
      overflow: { booked: amount, engine: amount, openRequests: 0, differingCount: 0 },
    });
    await noDifference();
  });

  it.each([true, false])(
    'posts once on the original caps even after replacement (rated %s)',
    async (rated) => {
      const on = await hybrid({ stops: !rated });
      const makeCap = (date: Date) =>
        h.prisma.supplyOverflowCap.create({
          data: {
            scope: 'ACCOUNT',
            scopeId: on.accountId,
            capCost: 400_000_000n,
            createdAt: date,
            updatedAt: date,
            validFrom: date,
            validTo: new Date(date.getTime() + DAY),
            reason: 'test',
            createdByUserId: 'operator',
          },
        });
      const first = await makeCap(h.fakes.now!);
      const { record, reservationId, settle } = await serve(on, 400_000, {
        rated,
        settles: !rated,
        ...(rated ? {} : { onTheWay: () => meteredLimit(on.accountId, 100_000) }),
      });
      if (rated) expect((await settle())?.split).toBe('NONE');
      const now = new Date(h.fakes.now!.getTime() + DAY);
      h.fakes.now = now;
      await h.prisma.supplyOverflowCap.update({
        where: { id: first.id },
        data: { archivedAt: now },
      });
      const next = await makeCap(now);
      const post = () => resolve(record.id, '0.4', { confirmAboveBound: true });
      h.fakes.auditFails = true;
      try {
        expect((await post()).status).toBe(500);
      } finally {
        h.fakes.auditFails = false;
      }
      expect((await rowOf(reservationId))?.cost ?? 0n).toBe(0n);
      expect((await recordOf(record.reservationId)).reconciliation).toBe('PENDING');
      const parallel = await Promise.all([post(), post(), post(), post()]);
      expect(parallel.map(({ status }) => status).sort()).toEqual([200, 409, 409, 409]);
      const amount = 400_000_000n;
      const row = await rowOf(reservationId);
      expect(row?.capIds).toHaveLength(2);
      expect(row?.capIds).toContain(first.id);
      const caps = await h.prisma.supplyOverflowCap.findMany({
        where: { id: { in: row!.capIds } },
      });
      expect(caps.map(({ spentCost }) => spentCost)).toEqual([amount, amount]);
      expect(
        await h.prisma.supplyOverflowCap.findUniqueOrThrow({ where: { id: next.id } }),
      ).toMatchObject({
        spentCost: 0n,
        openCost: 0n,
        heldCost: 0n,
      });
      expect((await settle())?.split).toBe('UNKNOWN');
      expect(await rowOf(reservationId)).toEqual(row);
      await noDifference();
    },
  );

  it('retains the invoiced cost if an unpriced dispatch previously marked not sent replies late', async () => {
    const { on, record, reservationId, settle } = await lostUnrated();
    await decide(reservationId, { outcome: 'NOT_SENT' });
    expect((await resolve(record.id, '0.4')).status).toBe(200);
    expect((await settle())?.split).toBe('UNKNOWN');
    expect(await state(on)).toMatchObject({ spentCost: 400_000_000n, heldCost: 0n, openCost: 0n });
    await noDifference();
  });

  it('has no worst case without a metered rate: any stated cost is taken as it is', async () => {
    const { record } = await unpriced();
    expect(record.attempts).toMatchObject([{ overflowUnitCosts: null, overflowExposure: 0n }]);
    expect(await listed(record.id)).toMatchObject({
      overflowExposure: null,
      supplierCostBound: null,
    });
    expect((await resolve(record.id, '0.4')).status).toBe(200);
    expect(await recordOf(record.reservationId)).toMatchObject({ supplierCost: 400_000_000n });
    expect(h.fakes.audits.at(-1)?.metadata).not.toHaveProperty('aboveBound');
    await noDifference();
  });

  it('keeps a worst case of zero where the rate is on file', async () => {
    const on = await hybrid();
    // It fitted, so nothing was held; the engine did not answer, and the usage is an estimate.
    const usage = { ...providerUsage({ outputTokens: 400_000 }), source: 'estimated' as const };
    const { record, reservationId, settle } = await serve(on, 400_000, {
      settles: false,
      over: { usage },
    });
    expect(await rowOf(reservationId)).toMatchObject({ split: null, heldCost: 0n });
    expect(await listed(record.id)).toMatchObject({
      overflowExposure: '0.000000000',
      supplierCostBound: '0.000000000',
    });
    expect(await resolve(record.id, '0.4')).toMatchObject({
      status: 409,
      error: {
        code: 'SUPPLIER_COST_ABOVE_BOUND',
        details: { supplierCostBound: '0.000000000' },
      },
    });
    expect(await recordOf(record.reservationId)).toMatchObject({ reconciliation: 'PENDING' });
    await settle();
    expect((await resolve(record.id, '0.4', { confirmAboveBound: true })).status).toBe(200);
    expect(h.fakes.audits.at(-1)).toMatchObject({ metadata: { aboveBound: true } });
    await noDifference();
  });
});

describe('a request whose process died before billing heard of the attempt', () => {
  const COST = 1_500_000_000n; // 500,000 tokens at $3 per 1M
  const KEEP = { outcome: 'KEEP_ESTIMATE' };
  const usage = { inputTokens: 0, outputTokens: 500_000 };

  /** Beyond a used-up bundle. Both holds ran out, and no usage record names the reservation. */
  async function killed({
    settled = false,
    tokens = 500_000,
    bundle = BUNDLE,
    unpriced = false,
  } = {}) {
    const on = await hybrid({ stops: unpriced });
    if (bundle > 0) await serve(on, bundle);
    const input = authorizeInput(on.ws, model, tokens);
    const auth = await h.billing.authorize(input);
    const { reservationId, settle } = await attemptOn(on, input.requestId, tokens, {
      settles: settled,
      rated: !unpriced,
    });
    h.fakes.now = new Date(h.fakes.now!.getTime() + DAY);
    if (!settled && !unpriced) expect(await sweep(reservationId)).toBe('reconciled');
    await h.app.get(ReservationsService).sweepExpired();
    const record = () =>
      h.prisma.usageRecord.findUnique({
        where: { requestId: input.requestId },
        include: { attempts: true },
      });
    const books = async () => ({
      record: await record(),
      hold: await h.prisma.reservation.findUniqueOrThrow({ where: { id: auth.reservationId } }),
      cap: await state(on),
      audits: h.fakes.audits.length,
    });
    expect(await books()).toMatchObject({ record: null, hold: { status: 'RECONCILE' } });
    const resolveHold = async (decision: object) => {
      const path = `/api/admin/billing/reconciliation/holds/${auth.reservationId}/resolve`;
      const { status, body } = await call(h, operator, 'POST', path, {
        reason: 'invoice',
        ...decision,
      });
      return { status, error: JSON.parse(body).error as { code: string; details: object } };
    };
    /** Once in the books, once on the cap, and on the account that caused it. */
    const expectBooked = async (charged: bigint) => {
      expect(await record()).toMatchObject({
        reconciliation: 'RESOLVED',
        charged,
        supplierCost: COST,
        attempts: [
          {
            capacityReservationId: reservationId,
            supplyAccountId: on.accountId,
            overflowSplit: 'UNKNOWN',
            overflowResolvedCost: COST,
          },
        ],
      });
      expect(await state(on)).toMatchObject({ spentCost: COST, heldCost: 0n, openCost: 0n });
      const sides = await read<SupplyThreeWayDto>(h, `/accounts/${on.accountId}/reconciliation`);
      expect(sides.cost).toMatchObject({
        bookedUsage: '1.500000000',
        overflow: { booked: '1.500000000', engine: '1.500000000', openRequests: 0 },
      });
      await noDifference();
    };
    return { on, reservationId, settle, record, books, resolveHold, expectBooked };
  }

  it.each([
    ['charged', { action: 'settle', usage }, 5n * USD],
    ['given back', { action: 'release' }, 0n],
  ])('has its cost in the books and on the cap when it is %s', async (_name, action, charged) => {
    const { reservationId, books, resolveHold, expectBooked } = await killed();
    const untouched = await books();
    expect(untouched.cap).toMatchObject({ openCost: COST });
    const holds = await call<ReconciliationHoldDto[]>(
      h,
      operator,
      'GET',
      '/api/admin/billing/reconciliation/holds?limit=100',
    );
    expect(
      holds.data.find(({ reservationId }) => reservationId === untouched.hold.id),
    ).toMatchObject({
      usageRecordId: null,
      overflowExposure: '1.500000000',
      supplierCostBound: '1.500000000',
    });
    const refused = await resolveHold({ ...action, supplierCost: '1.5' });
    expect(refused).toMatchObject({
      status: 409,
      error: { code: 'CAPACITY_IN_RECONCILE', details: { reservationIds: [reservationId] } },
    });
    expect(await books()).toEqual(untouched);

    await decide(reservationId, KEEP);
    expect(await resolveHold({ ...action, supplierCost: '1.500000001' })).toMatchObject({
      status: 409,
      error: { code: 'SUPPLIER_COST_ABOVE_BOUND' },
    });
    expect((await resolveHold({ ...action, supplierCost: '1.5' })).status).toBe(200);
    await expectBooked(charged);
    expect((await resolveHold({ ...action, supplierCost: '1.5' })).error.code).toBe(
      'ALREADY_RESOLVED',
    );
  });

  it('keeps the question when the hold is given back without a cost', async () => {
    const { on, reservationId, record, resolveHold, expectBooked } = await killed();
    // The credit of the customer waits for nobody, not even for the capacity.
    expect((await resolveHold({ action: 'release', supplierCost: null })).status).toBe(200);
    const waiting = (await record())!;
    expect(waiting).toMatchObject({
      outcome: 'FAILED',
      charged: 0n,
      supplierCost: null,
      reconciliation: 'PENDING',
      reconciliationReasons: ['SUPPLIER_COST_UNKNOWN', 'OVERAGE_SPLIT_UNKNOWN'],
    });
    expect(await listed(waiting.id)).toMatchObject({ supplierCostBound: '1.500000000' });
    expect((await resolve(waiting.id, '1.5')).error?.code).toBe('CAPACITY_IN_RECONCILE');
    await decide(reservationId, KEEP);
    expect(await state(on)).toMatchObject({ openCost: COST });
    expect((await resolve(waiting.id, '1.5')).status).toBe(200);
    await expectBooked(0n);
  });

  it('is not booked twice when the engine had settled it by itself', async () => {
    const { on, resolveHold, expectBooked } = await killed({ settled: true });
    expect(await state(on)).toMatchObject({ spentCost: COST });
    const { status } = await resolveHold({ action: 'release', supplierCost: '1.5' });
    expect(status).toBe(200);
    await expectBooked(0n);
  });

  it('refuses a cost when billing swept first and the killed dispatch has no overflow row', async () => {
    const { reservationId, record, resolveHold } = await killed({ bundle: 0, unpriced: true });
    const decision = { action: 'release', supplierCost: '0.4' };
    expect(await stateOf(reservationId)).toBe('HELD');
    expect(await rowOf(reservationId)).toBeNull();
    expect((await resolveHold(decision)).error?.code).toBe('OVERFLOW_NOT_OPEN');
    expect(await record()).toBeNull();
    expect(await sweep(reservationId)).toBe('reconciled');
    expect((await resolveHold(decision)).error?.code).toBe('CAPACITY_IN_RECONCILE');
    expect(await record()).toBeNull();
    await decide(reservationId, KEEP);
    expect((await resolveHold(decision)).status).toBe(200);
    expect(await record()).toMatchObject({ supplierCost: 400_000_000n, charged: 0n });
    await noDifference();
  });

  it('allows a refund before the unpriced capacity sweep without losing the invoice', async () => {
    const { reservationId, record, resolveHold, on } = await killed({ bundle: 0, unpriced: true });
    expect((await resolveHold({ action: 'release', supplierCost: null })).status).toBe(200);
    const waiting = (await record())!;
    expect(waiting).toMatchObject({ charged: 0n, reconciliation: 'PENDING', supplierCost: null });
    expect((await resolve(waiting.id, '0.4')).error?.code).toBe('OVERFLOW_NOT_OPEN');
    await meteredLimit(on.accountId, 100_000);
    expect(await sweep(reservationId)).toBe('reconciled');
    expect((await resolve(waiting.id, '0.4')).error?.code).toBe('CAPACITY_IN_RECONCILE');
    await decide(reservationId, KEEP);
    expect((await resolve(waiting.id, '0.4')).status).toBe(200);
    expect(await record()).toMatchObject({
      charged: 0n,
      supplierCost: 400_000_000n,
      reconciliation: 'RESOLVED',
    });
    expect(await state(on)).toMatchObject({ spentCost: 400_000_000n, heldCost: 0n, openCost: 0n });
    await noDifference();
  });

  it('leaves no question when the engine measured it inside the bundle', async () => {
    const { record, resolveHold } = await killed({ settled: true, bundle: 0 });
    expect((await resolveHold({ action: 'release', supplierCost: null })).status).toBe(200);
    expect(await record()).toBeNull();
    await noDifference();
  });

  it('is found and closed when a suite cleans up behind itself', async () => {
    const { on, record } = await killed();
    await closeOpenOverflows(h.app, operator);
    expect(await record()).toMatchObject({ reconciliation: 'RESOLVED', supplierCost: 1n });
    expect(await state(on)).toMatchObject({ spentCost: 1n, openCost: 0n });
    await noDifference();
  });
});

describe('a cost that is stated while the engine is at work', () => {
  it('makes a late result wait, and that leaves the decision alone', async () => {
    const on = await hybrid();
    const { record, reservationId, settle } = await serve(on, 400_000, { settles: false });
    h.fakes.now = new Date(h.fakes.now!.getTime() + DAY);
    expect(await sweep(reservationId)).toBe('reconciled');
    await decide(reservationId, { outcome: 'NOT_SENT' });
    // Others use the bundle up, so the late result would open its cost on the cap.
    await serve(on, BUNDLE);
    const cap = await state(on);
    // The audit entry is the last thing billing writes before it commits.
    let late: ReturnType<typeof settle> | null = null;
    const audit = vi.spyOn(h.fakes.audit, 'record').mockImplementationOnce(async (entry) => {
      h.fakes.audits.push(entry);
      late = settle();
      await waitForBlockedBackends(h, 1); // fails when nothing makes the late result wait
    });
    try {
      expect((await resolve(record.id, '0')).status).toBe(200);
    } finally {
      audit.mockRestore();
    }
    expect((await late!)?.split).toBe('NONE');
    expect(await rowOf(reservationId)).toMatchObject({ split: 'NONE', cost: 0n, openCost: null });
    expect(await state(on)).toEqual(cap);
    await noDifference();
  });

  it('is refused before the settlement, also without an overflow in the engine', async () => {
    const on = await hybrid({ stops: true });
    const { record, reservationId, settle } = await serve(on, 400_000, {
      settles: false,
      rated: false,
    });
    expect(await rowOf(reservationId)).toBeNull();
    expect(await stateOf(reservationId)).toBe('HELD');
    expect(await resolve(record.id, '0.4')).toMatchObject({
      status: 409,
      error: { code: 'OVERFLOW_NOT_OPEN', details: { split: 'HELD', supplierCost: null } },
    });
    expect(await recordOf(record.reservationId)).toEqual(record);
    await settle();
    expect((await resolve(record.id, '0.4')).status).toBe(200);
    await noDifference();
  });
});

it('leaves the customer ledger without a difference', () => expectReconciled(h));
