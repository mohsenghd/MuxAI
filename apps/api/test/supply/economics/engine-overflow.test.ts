// Billing and the real capacity engine on one HYBRID account: what the engine counts against its
// cap is what the books carry. Nothing of the capacity engine is faked here. All of it in 2034.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  SUPPLY_CAPACITY_PORT,
  type RouteAttempt,
  type SupplyCapacityPort,
  type SupplyCostExposureDto,
  type SupplyThreeWayDto,
} from '@muxai/contracts';
import {
  authorizeInput,
  call,
  expectReconciled,
  operator,
  pricedModel,
  providerUsage,
  USD,
} from '../../billing/harness.ts';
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
afterAll(() => h.close());

/** A bundle of 1M tokens, then $3 per 1M tokens up to $100. */
async function hybrid() {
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
      overage: 'AUTOMATIC_METERED',
      supplierHardStopAvailable: false,
      quotaReport: false,
      chargeUnits: ['TOKENS_TOTAL'],
      modelIds: [model],
      exclusiveUse: true,
      overflowCap,
    },
  });
  await h.prisma.supplyQuotaDefinition.create({
    data: {
      scope: 'ACCOUNT',
      scopeId: accountId,
      unit: 'TOKENS_TOTAL',
      windowKind: 'FIXED',
      renews: false,
      overflowMetered: true,
      anchorAt: START,
      windowSeconds: 365 * 86_400,
      allowance: BigInt(BUNDLE),
      createdAt: START,
      updatedAt: START,
    },
  });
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
  { settles = true, priced = true, attempt = 0, over = {} as Partial<RouteAttempt> } = {},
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
    overflow: { unitCosts, costRateId: cost!.costRateId },
  });
  if (!reserved.ok) throw new Error(`refused: ${reserved.reason}`);
  const { reservationId, overflowHeldCost = 0n } = reserved;
  await engine.markDispatched(reservationId);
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
      ...(overage ? { overage: { ...overage, unitCosts: priced ? unitCosts : null } } : {}),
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

it('leaves the customer ledger without a difference', () => expectReconciled(h));
