// Capacity of a supplier profile in the world of the attacks: the operator's own calls set it up, the
// contracted fixture serves it and counts what it would bill, and the last question is always whether
// MuxAI's books say the same.
import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type { SupplyAccountDto } from '@muxai/contracts';
import { SYNTHETIC_MODELS } from '@muxai/gateway';
import type {
  ContractedAccountSpec,
  ContractedAccountStateWire,
} from '../../../../../tests/fixtures/synthetic-supplier/src/index.ts';
import { GatewayJobsService } from '../../../src/domains/gateway/jobs/gateway-jobs.service.ts';
import { InterruptedRequestsJob } from '../../../src/domains/gateway/jobs/interrupted-requests.job.ts';
import { PricingService } from '../../../src/domains/billing/pricing/pricing.service.ts';
import { plainRoute, type PlainRoute } from './plain-route.ts';
import { at, DAY, supplierName, type Customer, type World } from './world.ts';

export const PROFILE = {
  profileId: 'synthetic-contracted-bundle',
  profileVersion: 1,
  region: 'local',
};
/** Beyond a bundle: USD per million tokens, and nano-USD per token. */
export const METERED = '0.02';
export const PER_TOKEN = 20n;

export interface ContractedInput {
  mode?: 'BUNDLE' | 'HYBRID';
  /** Tokens of the bundle. */
  bundle: number;
  customers: Pick<Customer, 'workspaceId'>[];
  modelId: string;
  supplierId?: string;
  agreementId?: string;
  poolId?: string;
  connectionId?: string;
  reference?: string;
  overflowCap?: string;
  seller?: Partial<Omit<ContractedAccountSpec, 'id' | 'bundle'>>;
  /** A key that exists at the seller already. */
  apiKey?: string;
  /** Up to and without the stop of the seller and routing. */
  activate?: boolean;
  member?: object;
}

export interface Contracted {
  supplierId: string;
  agreementId: string;
  poolId: string;
  connectionId: string;
  accountId: string;
  apiKey: string;
  definitionId: string;
  termId: string;
}

/** A synthetic model of its own, so that no account of another test serves it. */
export async function syntheticModel(w: World): Promise<string> {
  const [model] = SYNTHETIC_MODELS;
  const id = `synthetic-vega-${randomUUID().slice(0, 8)}`;
  await w.t.db.aiModel.create({
    data: {
      id,
      displayName: id,
      demo: true,
      enabled: true,
      capabilities: { ...model!.capabilities },
      contextWindow: model!.contextWindow,
      maxOutputTokens: model!.maxOutputTokens,
    },
  });
  await w.t.app
    .get(PricingService)
    .publishPublicPrice(null, { modelId: id, prices: model!.suggestedPrices });
  return id;
}

/**
 * An ordinary metered connection that serves the model as well. The product keeps fixture models apart
 * from real ones, so the route is made for a model of its own and then given to this one.
 */
export async function meteredRoute(w: World, modelId: string, priority = 50): Promise<PlainRoute> {
  const plain = await plainRoute(w);
  await w.t.db.providerRoute.updateMany({
    where: { modelId: plain.modelId },
    data: { modelId, priority },
  });
  return plain;
}

export const confirmStop = (w: World, accountId: string, extra: object = {}) =>
  w.raw('POST', `/accounts/${accountId}/overage/confirmations`, {
    kind: 'HARD_STOP_ENABLED',
    asOf: w.t.clock.now().toISOString(),
    reason: 'set on the page of the seller',
    ...extra,
  });

export async function connection(
  w: World,
  agreementId: string,
  { mode, modelId }: { mode: string; modelId: string },
): Promise<string> {
  const { id } = await w.ok('POST', '/connections', {
    name: `Contracted ${randomUUID()}`,
    agreementId,
    ...PROFILE,
    commercialMode: mode,
    accessMethod: 'PROGRAMMATIC_CREDENTIAL',
  });
  await w.ok('PUT', `/connections/${id}/models`, {
    models: [{ modelId, upstreamModel: 'synthetic-bundle-chat', enabled: true }],
  });
  await w.ok('POST', `/connections/${id}/enabled`, { enabled: true });
  return id;
}

export async function contracted(w: World, input: ContractedInput): Promise<Contracted> {
  const { bundle, modelId, mode = 'BUNDLE' } = input;
  const hybrid = mode === 'HYBRID';
  const supplierId = input.supplierId ?? (await w.supplierId());
  const agreementId =
    input.agreementId ??
    (await w.agreement(supplierId, hybrid ? { overflowCap: input.overflowCap ?? '0.01' } : {}));
  const poolId = input.poolId ?? (await w.pool(input.customers.map((c) => c.workspaceId)));
  const connectionId = input.connectionId ?? (await connection(w, agreementId, { mode, modelId }));
  const { id: accountId } = await w.ok<SupplyAccountDto>('POST', '/accounts', {
    displayName: `Contracted ${randomUUID()}`,
    agreementId,
    providerId: connectionId,
    supplyType: 'SUBSCRIPTION_CAPACITY',
    supplierAccountReference: input.reference ?? randomUUID(),
  });
  let { apiKey } = input;
  if (apiKey === undefined) {
    const [created] = await w.control.contracted.accounts({
      accounts: [
        {
          id: supplierName(accountId),
          bundle: { unit: 'TOKENS_TOTAL', amount: bundle },
          ...(hybrid
            ? { overflow: { enabled: true, pricePerUnitNanoUsd: String(PER_TOKEN) } }
            : {}),
          ...input.seller,
        },
      ],
    });
    apiKey = created!.apiKey;
  }
  await w.ok('PUT', `/accounts/${accountId}/credential`, {
    credential: { kind: 'API_KEY', fields: { apiKey } },
  });
  const { id: termId } = await w.ok('POST', `/accounts/${accountId}/terms`, {
    startsAt: at(-1),
    endsAt: at(29),
    purchasedAt: at(-1),
    currency: 'USD',
    price: '20',
  });
  const { id: definitionId } = await w.ok('POST', '/quota-definitions', {
    scope: 'ACCOUNT',
    scopeId: accountId,
    unit: 'TOKENS_TOTAL',
    window: { kind: 'FIXED', renews: false, anchorAt: at(-1), seconds: (365 * DAY) / 1_000 },
    overflowMetered: hybrid,
    allowance: String(bundle),
    supplierKey: 'bundle',
  });
  const metered = { input: METERED, cachedInput: METERED, cacheWrite: METERED, output: METERED };
  await w.ok('POST', '/cost-rates', {
    accountId,
    termId,
    allowance: '1000000000',
    allowanceUnit: 'TOKENS_TOTAL',
    targetUtilizationBps: 8_000,
    ...(hybrid ? { overflowUnitCosts: metered } : {}),
  });
  expect(await w.ok('POST', `/accounts/${accountId}/verify`)).toMatchObject({ ok: true });
  await w.ok('PUT', `/pools/${poolId}/members/${accountId}`, input.member ?? { weight: 1 });
  if (input.activate !== false) {
    if (!hybrid) expect((await confirmStop(w, accountId)).statusCode).toBeLessThan(300);
    await w.activate(accountId);
  }
  return {
    supplierId,
    agreementId,
    poolId,
    connectionId,
    accountId,
    apiKey,
    definitionId,
    termId,
  };
}

/** What the seller counted and would bill. */
export async function atSeller(w: World, id: string): Promise<ContractedAccountStateWire> {
  const { accounts } = await w.control.contracted.state();
  const found = accounts.find((account) => account.id === supplierName(id));
  if (!found) throw new Error(`the seller does not know ${id}`);
  return found;
}

/** What MuxAI's engine has against the caps and the bundle of an account. */
export async function atMuxai(w: World, own: Contracted) {
  const caps = await w.t.db.supplyOverflowCap.findMany({
    where: { scopeId: { in: [own.accountId, own.agreementId] } },
  });
  const windows = await w.t.db.supplyQuotaWindow.findMany({
    where: { definitionId: own.definitionId },
  });
  return {
    held: caps.map((cap) => cap.heldCost),
    counted: caps.map((cap) => cap.spentCost + cap.openCost),
    consumed: windows.reduce((sum, window) => sum + window.consumed, 0n),
    reserved: windows.reduce((sum, window) => sum + window.reserved, 0n),
  };
}

/** What the worker does after a crash: every hold has run out by then. */
export async function recover(w: World): Promise<void> {
  await w.advance(3 * 3_600_000);
  await w.t.app.get(GatewayJobsService).confirmSettlements();
  await w.t.app.get(InterruptedRequestsJob).run();
  await w.sweep();
  await w.t.app.get(GatewayJobsService).confirmSettlements();
}

/** The engine's count of one account, by what it says about each request; units of the bundle. */
async function byCertainty(w: World, own: Contracted) {
  const holds = await w.t.db.supplyCapacityReservationHold.findMany({
    where: { definitionId: own.definitionId, consumed: { not: null } },
    include: { reservation: { include: { overflow: true } } },
  });
  const sum = (pick: (hold: (typeof holds)[number]) => bigint) =>
    holds.reduce((total, hold) => total + pick(hold), 0n);
  const splitOf = (hold: (typeof holds)[number]) => hold.reservation.overflow?.split;
  return {
    /** Of requests whose use nobody measured: MuxAI counts what they may have used. */
    estimated: sum((h) => (h.usageSource === 'MEASURED' ? 0n : h.consumed!)),
    measured: sum((h) => (h.usageSource === 'MEASURED' ? h.consumed! : 0n)),
    known: sum((h) => (splitOf(h) === 'KNOWN' ? h.overflowConsumed! : 0n)),
    knownCost: sum((h) => (splitOf(h) === 'KNOWN' ? h.reservation.overflow!.cost! : 0n)),
    unknown: sum((h) => (splitOf(h) === 'UNKNOWN' ? h.consumed! + h.overflowConsumed! : 0n)),
  };
}

/**
 * Money and capacity of accounts after whatever happened: nothing is held any more, neither the
 * bundle nor a cap has less than the seller took, and both books of MuxAI have one cost per attempt.
 * What the engine calls certain is certain: as much as it measured on the bundle the seller has there
 * too, and it calls no more metered than the seller bills. Only estimates of failed requests, for which
 * this seller bills nothing, can fill the bundle early and stand between the two.
 */
export async function expectOneTruth(
  w: World,
  customer: Pick<Customer, 'workspaceId'>,
  accounts: Contracted[],
): Promise<void> {
  const { db } = w.t;
  for (const own of accounts) {
    const seller = await atSeller(w, own.accountId);
    const mine = await atMuxai(w, own);
    expect(mine.reserved, 'nothing held on the bundle').toBe(0n);
    for (const held of mine.held) expect(held, 'nothing held on a cap').toBe(0n);
    const used = BigInt(seller.bundle.used);
    expect(mine.consumed, 'the bundle as the seller counts it').toBeGreaterThanOrEqual(used);
    const { estimated, measured, known, knownCost, unknown } = await byCertainty(w, own);
    expect(measured, 'measured on the bundle').toBeLessThanOrEqual(used);
    const metered = BigInt(seller.overflow.units);
    expect(known, 'certainly metered').toBeLessThanOrEqual(metered + estimated);
    expect(known + unknown, 'certainly or possibly metered').toBeGreaterThanOrEqual(metered);
    const billed = BigInt(seller.overflow.costNanoUsd);
    expect(knownCost, 'booked as metered').toBeLessThanOrEqual(billed + estimated * PER_TOKEN);
    if (billed > 0n) expect(mine.counted.length, 'a cap that counts').toBeGreaterThan(0);
    for (const counted of mine.counted)
      expect(counted, 'a cap has what the seller bills').toBeGreaterThanOrEqual(billed);
  }
  const attempts = await db.usageAttempt.findMany({
    where: { supplyAccountId: { in: accounts.map(({ accountId }) => accountId) } },
  });
  const engine = await db.supplyOverflowUsage.findMany({
    where: { accountId: { in: accounts.map(({ accountId }) => accountId) } },
  });
  for (const attempt of attempts) {
    const usage = engine.find(
      ({ reservationId }) => reservationId === attempt.capacityReservationId,
    );
    if (!usage) {
      expect(attempt.overflowCost ?? 0n, attempt.id).toBe(0n);
      continue;
    }
    const cost = attempt.overflowResolvedCost ?? attempt.overflowCost;
    if (usage.cost !== null && attempt.overflowSplit === 'KNOWN')
      expect(cost, 'one cost in both books').toBe(usage.cost);
    if (attempt.overflowSplit === 'UNKNOWN' && usage.cost === null)
      // The engine keeps the worst case when the result never reached it; never less than billing.
      expect(usage.openCost, 'the exposure of billing').toBeGreaterThanOrEqual(
        attempt.overflowExposure!,
      );
  }
  await w.expectClosedBooks(
    customer,
    accounts.map(({ accountId }) => accountId),
  );
}
