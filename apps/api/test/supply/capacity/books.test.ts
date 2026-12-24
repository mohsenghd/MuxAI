// The real engine and the real billing on one database: what stands on the overflow cap is what the
// books say, for every split and after an operator has read the seller's bill.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  emptyUsage,
  SUPPLY_CAPACITY_PORT,
  SUPPLY_CONNECTION_PORT,
  SUPPLY_DIRECTORY_PORT,
  type CapacityScopes,
  type NormalizedUsage,
  type SupplyCapacityPort,
  type SupplyDirectoryPort,
  type UnitPrices,
} from '@muxai/contracts';
import { SupplyCapacityModule } from '../../../src/domains/supply/capacity/capacity.module.ts';
import { SupplyEconomicsModule } from '../../../src/domains/supply/economics/economics.module.ts';
import { ProcurementReconciliationService } from '../../../src/domains/supply/economics/procurement-reconciliation.service.ts';
import {
  authorizeInput,
  call,
  expectReconciled,
  fund,
  operator,
  pricedModel,
  startHarness,
  USD,
  type Harness,
} from '../../billing/harness.ts';
import { fixed, uniform } from '../economics/harness.ts';
import { DAY, define, held, uid } from './harness.ts';

const START = new Date('2035-03-01T00:00:00.000Z');
/** $3 per 1M tokens beyond the bundle: 3,000 nano-USD per token. */
const METERED: UnitPrices = uniform(3n * USD);
const PER_TOKEN = 3_000n;

let h: Harness;
let engine: SupplyCapacityPort;
let model: string;
const accounts = new Map<string, CapacityScopes>();

beforeAll(async () => {
  const directory: Partial<SupplyDirectoryPort> = {
    capacityScopes: async (id) => accounts.get(id) ?? null,
    overageFacts: async (ids) =>
      new Map(
        ids.flatMap((id) => {
          const facts = accounts.get(id)?.overage;
          return facts ? [[id, facts] as const] : [];
        }),
      ),
    accountSummaries: async () => [],
  };
  h = await startHarness({
    modules: [SupplyEconomicsModule, SupplyCapacityModule],
    ports: [
      { provide: SUPPLY_DIRECTORY_PORT, useValue: directory },
      { provide: SUPPLY_CONNECTION_PORT, useValue: {} },
    ],
  });
  h.fakes.now = START;
  engine = h.app.get<SupplyCapacityPort>(SUPPLY_CAPACITY_PORT);
  model = await pricedModel(h, uniform(USD));
});
afterAll(() => h.close());

/** A hybrid account with this many tokens left in its bundle. */
async function account(left: bigint) {
  const accountId = uid('acc');
  const agreementId = uid('agr');
  accounts.set(accountId, {
    accountId,
    agreementId,
    quotaGroupIds: [],
    accountMaxConcurrency: null,
    groupMaxConcurrency: {},
    poolMaxConcurrency: {},
    termEndsAt: '2040-01-01T00:00:00.000Z',
    overage: {
      commercialMode: 'HYBRID',
      overage: 'AUTOMATIC_METERED',
      supplierHardStopAvailable: false,
      quotaReport: false,
      chargeUnits: ['TOKENS_TOTAL'],
      modelIds: [model],
      exclusiveUse: true,
      overflowCap: 100n * USD,
    },
  });
  await define(h.prisma, {
    scopeId: accountId,
    unit: 'TOKENS_TOTAL',
    renews: false,
    overflowMetered: true,
    anchorAt: START,
    windowSeconds: (30 * DAY) / 1_000,
    allowance: left,
  });
  return accountId;
}

const tokens = (outputTokens: number): NormalizedUsage => ({
  ...emptyUsage('provider'),
  outputTokens,
  requests: 1,
});

/** One request of 1,000 tokens through both: reserved, served, settled, charged. */
async function serve(accountId: string, billed = tokens(1_000)) {
  const ws = uid('ws');
  await fund(h, ws, 1_000);
  const auth = await h.billing.authorize(authorizeInput(ws, model, 1_000));
  const reservationId = held(
    await engine.reserve({
      source: {
        routeId: 'route_1',
        providerId: 'provider_1',
        accountId,
        poolId: null,
        agreementId: null,
        supplyType: 'SUBSCRIPTION_CAPACITY',
        costBasis: 'FIXED_CAPACITY',
      },
      requestId: uid('req'),
      attempt: 0,
      modelId: model,
      workspaceId: ws,
      estimate: { requests: 1, inputTokens: 0, maxOutputTokens: 1_000 },
      holdForMs: 60_000,
      overflow: { unitCosts: METERED, costRateId: 'rate_1' },
    }),
  );
  expect(await engine.markDispatched(reservationId)).toBe(true);
  const { overage } = await engine.settle({
    reservationId,
    reachedProvider: true,
    definitiveError: false,
    usage: tokens(1_000),
  });
  await h.billing.settle({
    reservationId: auth.reservationId,
    usage: billed,
    outcome: 'completed',
    attempts: [
      fixed(accountId, {
        usage: billed,
        capacityReservationId: reservationId,
        overage: { ...overage!, unitCosts: METERED },
      }),
    ],
  });
  const record = await h.prisma.usageRecord.findUniqueOrThrow({
    where: { reservationId: auth.reservationId },
    include: { attempts: true },
  });
  return { reservationId, record, split: overage!.split };
}

const state = async (id: string) => (await engine.overflow([id])).get(id);
const resolve = (recordId: string, supplierCost: string) =>
  call(h, operator, 'POST', `/api/admin/billing/reconciliation/usage/${recordId}/resolve`, {
    supplierCost,
    collectUncharged: false,
    reason: 'per invoice of March',
  });
/** Neither side has a difference about this attempt, and the engine none at all. */
async function agree(attemptId: string) {
  const found = await h.app.get(ProcurementReconciliationService).findDifferences();
  expect(found.filter(({ subject }) => subject === attemptId)).toEqual([]);
  expect((await engine.invariants()).filter(({ invariant }) => invariant === 6)).toEqual([]);
  await expectReconciled(h);
}

describe('the engine and the books', () => {
  it('agree on a request beyond the bundle, at once', async () => {
    const id = await account(0n);
    const { record, split } = await serve(id);
    expect(split).toBe('KNOWN');
    expect(record).toMatchObject({ supplierCost: 1_000n * PER_TOKEN, reconciliation: 'NONE' });
    expect(await state(id)).toMatchObject({ spentCost: 1_000n * PER_TOKEN, openCost: 0n });
    await agree(record.attempts[0]!.id);
  });

  it('agree on a request on the boundary once the operator has stated its cost', async () => {
    const id = await account(400n);
    const { record, split, reservationId } = await serve(id);
    expect(split).toBe('UNKNOWN');
    expect(record).toMatchObject({ supplierCost: null, reconciliation: 'PENDING' });
    expect(await state(id)).toMatchObject({ spentCost: 0n, openCost: 1_000n * PER_TOKEN });
    await agree(record.attempts[0]!.id);

    // 600 of the 1,000 tokens were metered, says the bill.
    const first = await resolve(record.id, '0.0018');
    expect(first.status, first.body).toBeLessThan(300);
    expect(await state(id)).toMatchObject({ spentCost: 600n * PER_TOKEN, openCost: 0n });
    expect((await resolve(record.id, '0.5')).status).toBe(409);
    expect(await state(id)).toMatchObject({ spentCost: 600n * PER_TOKEN });
    expect(
      await h.prisma.supplyOverflowUsage.findUniqueOrThrow({ where: { reservationId } }),
    ).toMatchObject({ split: 'UNKNOWN', cost: 1_800_000n, resolvedByUserId: 'operator' });
    await agree(record.attempts[0]!.id);
  });

  it('agree after a correction of a cost that did not add up in billing', async () => {
    const id = await account(0n);
    // Billing got a smaller usage for the attempt than the metered part the engine states.
    const { record, split, reservationId } = await serve(id, tokens(500));
    expect(split).toBe('KNOWN');
    expect(record).toMatchObject({ supplierCost: null, reconciliation: 'PENDING' });
    expect(record.reconciliationReasons).toContain('OVERAGE_SPLIT_UNKNOWN');

    const decided = await resolve(record.id, '0.0015');
    expect(decided.status, decided.body).toBeLessThan(300);
    expect(await state(id)).toMatchObject({ spentCost: 1_500_000n, openCost: 0n });
    expect(
      await h.prisma.$queryRaw`
        SELECT previous_cost, cost, operator_user_id, reason
          FROM supply_overflow_corrections WHERE reservation_id = ${reservationId}`,
    ).toEqual([
      {
        previous_cost: 3_000_000n,
        cost: 1_500_000n,
        operator_user_id: 'operator',
        reason: 'per invoice of March',
      },
    ]);
    await agree(record.attempts[0]!.id);

    const again = (cost: bigint) =>
      h.prisma.$transaction((transaction) =>
        engine.resolveOverflow(
          { reservationId, cost, operatorUserId: 'operator', reason: 'again' },
          { transaction },
        ),
      );
    await again(1_500_000n); // the same answer changes nothing
    await expect(again(9n)).rejects.toMatchObject({ code: 'OVERFLOW_NOT_OPEN' });
    await expect(
      h.prisma.$executeRaw`UPDATE supply_overflow_corrections SET cost = 1`,
    ).rejects.toThrow(/append-only/);
  });

  it('leave a request that still runs alone', async () => {
    const id = await account(0n);
    const { reservationId } = await serve(id);
    const running = uid('req');
    await h.prisma
      .$transaction(async (tx) => {
        const { holds: _holds, ...row } = await tx.supplyCapacityReservation.findUniqueOrThrow({
          where: { id: reservationId },
          include: { holds: true },
        });
        const {
          split: _s,
          overflowUsage: _u,
          cost: _c,
          closedAt: _a,
          unitCosts,
          ...overflow
        } = await tx.supplyOverflowUsage.findUniqueOrThrow({ where: { reservationId } });
        await tx.supplyCapacityReservation.create({
          data: {
            ...row,
            id: running,
            requestId: running,
            estimate: row.estimate as object,
            state: 'HELD',
            usageSource: null,
            closedAt: null,
          },
        });
        await tx.supplyOverflowUsage.create({
          data: { ...overflow, reservationId: running, unitCosts: unitCosts as object },
        });
        await expect(
          engine.resolveOverflow(
            { reservationId: running, cost: 1n, operatorUserId: 'operator', reason: 'too early' },
            { transaction: tx },
          ),
        ).rejects.toMatchObject({ code: 'OVERFLOW_NOT_OPEN' });
        throw new Error('undo');
      })
      .catch((error: Error) => expect(error.message).toBe('undo'));
  });
});
