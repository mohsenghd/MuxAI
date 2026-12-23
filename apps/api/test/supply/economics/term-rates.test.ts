// A new price of the capacity is a new planning rate (S06 §4, §8; D16).
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import {
  SUPPLY_NO_RATE_MODEL_ID,
  type RouteCost,
  type SupplyCostRateDto,
  type SupplyMarginBreachesDto,
} from '@muxai/contracts';
import { TermRatesService } from '../../../src/domains/supply/economics/term-rates.service.ts';
import { call, expectReconciled, operator, pricedModel, USD } from '../../billing/harness.ts';
import {
  BASE,
  DAY,
  line,
  read,
  recordTerm,
  startSupplyHarness,
  term120,
  termInput,
  uniform,
  type SupplyHarness,
} from './harness.ts';

const NOW = new Date('2026-01-10T00:00:00.000Z');
const RENEWED = new Date('2026-01-31T00:00:00.000Z'); // term120 runs from 1 January for 30 days
let h: SupplyHarness;
let model: string;
beforeAll(async () => {
  h = await startSupplyHarness();
  h.fakes.now = NOW;
  model = await pricedModel(h, uniform(3n * USD)); // at a 40 % target it may cost $1.80
  await h.pricing.setModelMargin(operator, model, 4_000);
  h.fakes.routeCosts.push({
    routeId: `cap_${model}`,
    modelId: model,
    landedUnitCosts: null,
    providerId: 'provider_1',
  } as unknown as RouteCost);
});
afterAll(async () => {
  expect(await h.procurement.findDifferences()).toEqual([]);
  await expectReconciled(h);
  await h.close();
});

/** $120 for 200M tokens used to 60 %: $1.00 per 1M tokens. */
async function rated(over: object = {}) {
  const bought = await term120(h);
  const response = await call<SupplyCostRateDto[]>(h, operator, 'POST', `${BASE}/cost-rates`, {
    accountId: bought.account.id,
    termId: bought.termId,
    allowance: '200000000',
    allowanceUnit: 'TOKENS_TOTAL',
    targetUtilizationBps: 6_000,
    ...over,
  });
  expect(response.status, response.body).toBeLessThan(300);
  return { ...bought, rates: response.data };
}
const renewal = (bought: Awaited<ReturnType<typeof rated>>, price: string, start = RENEWED) =>
  termInput(bought.account, Number(price) === 0 ? [] : [line('RENEWAL', price)], 30, start);
const rows = (accountId: string) =>
  h.prisma.supplyCostRate.findMany({ where: { accountId }, orderBy: { sequence: 'asc' } });
const costAt = async (accountId: string, at: Date, modelId = model) =>
  (await h.costs.effectiveUnitCosts(accountId, modelId, at))?.unitCosts.output ?? null;
const audits = (accountId: string, action: string) =>
  h.fakes.audits.filter((entry) => entry.targetId === accountId && entry.action === action);
const outcomes = (accountId: string, termId?: string) =>
  h.fakes.events.flatMap((e) =>
    e.type === 'supply.rates_after_term' &&
    e.accountId === accountId &&
    (termId === undefined || e.termId === termId)
      ? [e.outcome]
      : [],
  );
const STATED = { input: '0.5', cachedInput: '0.5', cacheWrite: '0.5', output: '0.7' };
/** Time for an announcement that must not come: every one of them waits for the account's lock. */
const settle = () => h.app.get(TermRatesService).announced();
const announced = (accountId: string) =>
  h.fakes.events.filter((e) => e.type === 'supply.margin_breach' && e.accountId === accountId);

it('publishes the derived rate again from the price of the new term, from its first moment', async () => {
  const bought = await rated();
  const { id } = bought.account;
  const input = renewal(bought, '130.000000001');
  await recordTerm(h, input);
  const [old, renewed, ...more] = await rows(id);
  expect(more).toEqual([]);
  expect(old).toMatchObject({ output: USD, termId: bought.termId, landedCost: 120n * USD });
  // 130.000000001 / 120 = 1.0833333333416..., rounded up in the last of nine digits.
  expect(renewed).toMatchObject({
    input: 1_083_333_334n,
    cachedInput: 1_083_333_334n,
    cacheWrite: 1_083_333_334n,
    output: 1_083_333_334n,
    modelId: null,
    overridden: false,
    termId: input.termId,
    landedCost: 130_000_000_001n,
    allowance: 200_000_000n,
    allowanceUnit: 'TOKENS_TOTAL',
    targetUtilizationBps: 6_000,
    validFrom: RENEWED,
  });
  expect(await costAt(id, new Date(RENEWED.getTime() - 1))).toBe(USD);
  expect(await costAt(id, RENEWED)).toBe(1_083_333_334n);
  // A rate is no expense: the two payments are the book.
  const paid = await h.prisma.supplyExpense.aggregate({
    where: { accountId: id },
    _sum: { amount: true },
    _count: true,
  });
  expect(paid).toEqual({ _sum: { amount: 250_000_000_001n }, _count: 4 });

  await Promise.all([recordTerm(h, input), recordTerm(h, input)]);
  expect(await rows(id)).toHaveLength(2);
  expect(audits(id, 'supply.cost_rate_created')).toHaveLength(2);
});

it('announces the breach once the renewal is stored, and lists it when the term begins', async () => {
  const bought = await rated();
  const { id } = bought.account;
  const listed = async () =>
    (await read<SupplyMarginBreachesDto>(h, `/margin/breaches?accountId=${id}`)).breaches;
  await expect(
    h.prisma.$transaction(async (transaction) => {
      await h.costs.recordTermExpenses(renewal(bought, '12000000'), { transaction });
      throw new Error('the term was refused');
    }),
  ).rejects.toThrow('the term was refused');
  let stored = false;
  await h.prisma.$transaction(async (transaction) => {
    await h.costs.recordTermExpenses(renewal(bought, '12000000'), { transaction });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(announced(id)).toEqual([]); // neither of this one yet nor of the one before
    stored = true;
  });
  await vi.waitFor(() => expect(announced(id)).toHaveLength(1), 5_000);
  expect(stored).toBe(true);
  expect(announced(id)[0]).toMatchObject({ modelId: model, costRateId: (await rows(id))[1]?.id });
  expect(await listed()).toEqual([]);
  try {
    h.fakes.now = RENEWED;
    expect((await listed()).map((breach) => breach.modelId)).toEqual([model]);
  } finally {
    h.fakes.now = NOW;
  }
});

it('changes nothing at the same price, for a term that is over, or without a rate', async () => {
  const bought = await rated();
  await recordTerm(h, renewal(bought, '120'));
  await recordTerm(h, renewal(bought, '999', new Date('2025-11-01T00:00:00Z')));
  expect(await rows(bought.account.id)).toHaveLength(1);
  const unrated = await term120(h);
  await recordTerm(h, termInput(unrated.account, [line('RENEWAL', '999')], 30, RENEWED));
  expect(await rows(unrated.account.id)).toEqual([]);
});

it('counts a term recorded after it began from now on, not backwards', async () => {
  const bought = await rated();
  h.fakes.now = new Date(RENEWED.getTime() + 2 * DAY);
  try {
    await recordTerm(h, renewal(bought, '240'));
    expect(await costAt(bought.account.id, new Date(RENEWED.getTime() + DAY))).toBe(USD);
    expect(await costAt(bought.account.id, h.fakes.now)).toBe(2n * USD);
  } finally {
    h.fakes.now = NOW;
  }
});

it('leaves a stated rate as it is and records that it did', async () => {
  const unitCosts = { input: '0.5', cachedInput: '0.5', cacheWrite: '0.5', output: '0.7' };
  const only = await rated({ allModels: false, models: [{ modelId: model, unitCosts }] });
  const input = renewal(only, '240');
  await recordTerm(h, input);
  await recordTerm(h, input);
  expect(await rows(only.account.id)).toHaveLength(1);
  expect(audits(only.account.id, 'supply.stated_rate_kept')).toMatchObject([
    {
      metadata: {
        termId: input.termId,
        landedCost: (240n * USD).toString(),
        previousLandedCost: (120n * USD).toString(),
        costRateIds: [only.rates[0]?.id],
      },
    },
  ]);

  // Beside a derived rate it goes into the new version, for a version is always complete.
  const incrementalUnitCosts = { input: '0', cachedInput: '0', cacheWrite: '0', output: '0.01' };
  const mixed = await rated({ incrementalUnitCosts, models: [{ modelId: model, unitCosts }] });
  await recordTerm(h, renewal(mixed, '240'));
  const { id } = mixed.account;
  expect(await costAt(id, RENEWED)).toBe(700_000_000n);
  expect(await costAt(id, RENEWED, 'another model')).toBe(2n * USD);
  expect((await rows(id)).map((row) => [row.overridden, row.output, row.feeOutput])).toEqual([
    [false, USD, 10_000_000n],
    [true, 700_000_000n, 10_000_000n],
    [false, 2n * USD, 10_000_000n],
    [true, 700_000_000n, 10_000_000n],
  ]);
  expect(audits(id, 'supply.stated_rate_kept')).toHaveLength(1);
});

it('has no rate when none follows from the cost, until a term has a cost again', async () => {
  const bought = await rated();
  const { id } = bought.account;
  const free = renewal(bought, '0');
  await recordTerm(h, free);
  await recordTerm(h, free);
  expect(await costAt(id, new Date(RENEWED.getTime() - 1))).toBe(USD);
  expect(await costAt(id, RENEWED)).toBeNull();
  expect((await rows(id)).map((row) => row.modelId)).toEqual([null, SUPPLY_NO_RATE_MODEL_ID]);
  const paid = new Date(RENEWED.getTime() + 30 * DAY);
  await recordTerm(h, renewal(bought, '120', paid));
  expect(await costAt(id, paid)).toBe(USD);
  expect(await rows(id)).toHaveLength(3);
});

it('keeps the stated rates of a mixed card through a free term, and the derived ones come back', async () => {
  const bought = await rated({ models: [{ modelId: model, unitCosts: STATED }] });
  const { id } = bought.account;
  const free = renewal(bought, '0');
  await recordTerm(h, free);
  await settle();
  expect(await costAt(id, RENEWED)).toBe(700_000_000n);
  expect(await costAt(id, RENEWED, 'another model')).toBeNull();
  expect(outcomes(id, free.termId)).toEqual(['NO_RATE', 'STATED_KEPT']);

  // A second free term changes nothing, so there is nothing to review.
  const again = renewal(bought, '0', new Date(RENEWED.getTime() + 30 * DAY));
  await recordTerm(h, again);
  await settle();
  expect(outcomes(id, again.termId)).toEqual([]);

  const start = new Date(RENEWED.getTime() + 60 * DAY);
  const paid = renewal(bought, '240', start);
  await recordTerm(h, paid);
  await settle();
  expect(await costAt(id, start)).toBe(700_000_000n);
  expect(await costAt(id, start, 'another model')).toBe(2n * USD);
  expect(outcomes(id, paid.termId)).toEqual(['REPUBLISHED', 'STATED_KEPT']);
});

it('tells operators once per term what became of the rates, after the renewal is stored', async () => {
  const derived = await rated();
  const first = renewal(derived, '240');
  await expect(
    h.prisma.$transaction(async (transaction) => {
      await h.costs.recordTermExpenses(first, { transaction });
      throw new Error('the term was refused');
    }),
  ).rejects.toThrow('the term was refused');
  await settle();
  expect(outcomes(derived.account.id)).toEqual([]);
  await h.prisma.$transaction(async (transaction) => {
    await h.costs.recordTermExpenses(first, { transaction });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(outcomes(derived.account.id)).toEqual([]);
  });
  await Promise.all([recordTerm(h, first), recordTerm(h, first)]);
  await settle();
  expect(h.fakes.events.filter((e) => 'termId' in e && e.termId === first.termId)).toEqual([
    {
      type: 'supply.rates_after_term',
      accountId: derived.account.id,
      termId: first.termId,
      outcome: 'REPUBLISHED',
      occurredAt: NOW.toISOString(),
    },
  ]);

  const free = await rated();
  await recordTerm(h, renewal(free, '0'));
  const same = await rated();
  await recordTerm(h, renewal(same, '120'));
  // A stated rate has no new version, so a refused renewal must be told apart by its commit.
  const stated = await rated({ allModels: false, models: [{ modelId: model, unitCosts: STATED }] });
  const kept = renewal(stated, '240');
  await expect(
    h.prisma.$transaction(async (transaction) => {
      await h.costs.recordTermExpenses(kept, { transaction });
      throw new Error('the term was refused');
    }),
  ).rejects.toThrow('the term was refused');
  await settle();
  expect(outcomes(stated.account.id)).toEqual([]);
  await recordTerm(h, kept);
  await recordTerm(h, kept);
  const mixed = await rated({ models: [{ modelId: model, unitCosts: STATED }] });
  await recordTerm(h, renewal(mixed, '240'));
  await settle();
  expect(outcomes(free.account.id)).toEqual(['NO_RATE']);
  expect(outcomes(same.account.id)).toEqual([]);
  expect(outcomes(stated.account.id)).toEqual(['STATED_KEPT']);
  expect(outcomes(mixed.account.id)).toEqual(['REPUBLISHED', 'STATED_KEPT']);
});

it('takes no rate for the marker of a version without one', async () => {
  const bought = await rated();
  const response = await call(h, operator, 'POST', `${BASE}/cost-rates`, {
    accountId: bought.account.id,
    termId: bought.termId,
    allowance: '200000000',
    allowanceUnit: 'TOKENS_TOTAL',
    targetUtilizationBps: 6_000,
    models: [{ modelId: SUPPLY_NO_RATE_MODEL_ID, unitCosts: STATED }],
  });
  expect(response.status, response.body).toBe(400);
  expect(await rows(bought.account.id)).toHaveLength(1);
});

it('is written with the renewal or not at all, also on a single connection', async () => {
  const bought = await rated();
  h.fakes.auditFails = true;
  try {
    await expect(recordTerm(h, renewal(bought, '240'))).rejects.toThrow('audit store is down');
  } finally {
    h.fakes.auditFails = false;
  }
  expect(await rows(bought.account.id)).toHaveLength(1);
  expect(await h.prisma.supplyExpense.count({ where: { accountId: bought.account.id } })).toBe(3);
});
