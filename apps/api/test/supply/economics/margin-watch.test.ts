// A price, a discount or a margin setting can put capacity above its price just as a new cost rate
// can: whatever is newly in breach or in the warning margin is announced once.
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { SupplyMarginBreachesDto } from '@muxai/contracts';
import { PriceLimitsService } from '../../../src/domains/billing/pricing/price-limits.service.ts';
import { call, expectReconciled, id, operator, pricedModel, USD } from '../../billing/harness.ts';
import {
  BASE,
  DAY,
  read,
  startSupplyHarness,
  term120,
  uniform,
  type SupplyHarness,
} from './harness.ts';

let h: SupplyHarness;
beforeAll(async () => {
  h = await startSupplyHarness();
});
afterAll(async () => {
  await expectReconciled(h);
  await h.close();
});

/** A model at $2 per 1M tokens whose only source costs $1.00; at 40 % it may cost $1.20. */
async function sold() {
  const { account, termId } = await term120(h);
  const modelId = await pricedModel(h, uniform(2n * USD));
  h.fakes.routeCosts.push({ routeId: `cap_${modelId}`, modelId, landedUnitCosts: null });
  const response = await call<{ id: string }[]>(h, operator, 'POST', `${BASE}/cost-rates`, {
    accountId: account.id,
    termId,
    allowance: '200000000',
    allowanceUnit: 'TOKENS_TOTAL',
    targetUtilizationBps: 6_000,
  });
  expect(response.status, response.body).toBe(201);
  const events = () =>
    h.fakes.events.flatMap((e) =>
      e.type === 'supply.margin_breach' && e.modelId === modelId && e.accountId === account.id
        ? [e]
        : [],
    );
  const listed = async () => {
    const query = `?accountId=${account.id}&modelId=${modelId}`;
    return (await read<SupplyMarginBreachesDto>(h, `/margin/breaches${query}`)).breaches.length;
  };
  const price = (tenths: bigint, over: object = {}) =>
    h.pricing.publish(
      operator,
      { scope: 'PUBLIC' },
      { modelId, prices: uniform((tenths * USD) / 10n), overrideMinimumPrice: true, ...over },
    );
  expect([events().length, await listed()]).toEqual([0, 0]);
  return { account, modelId, events, listed, price };
}
const settings = (body: object) => call(h, operator, 'PATCH', '/api/admin/billing/settings', body);

it('announces a price that no longer covers the capacity, once per episode', async () => {
  const { account, modelId, events, listed, price } = await sold();
  await price(16n); // at most $0.96
  expect(events()).toEqual([
    {
      type: 'supply.margin_breach',
      accountId: account.id,
      modelId,
      costRateId: expect.any(String),
      occurredAt: expect.any(String),
    },
  ]);
  expect(await listed()).toBe(1);
  await price(15n); // it was in breach before
  expect(events()).toHaveLength(1);
  await price(20n);
  expect([events().length, await listed()]).toEqual([1, 0]);
  await price(16n);
  expect(events()).toHaveLength(2);
});

it('watches the price of a single customer', async () => {
  const { modelId, events, listed } = await sold();
  const list = { scope: 'WORKSPACE', workspaceId: id('ws') } as const;
  const prices = uniform((15n * USD) / 10n);
  await h.pricing.publish(operator, list, { modelId, prices, overrideMinimumPrice: true });
  expect([events().length, await listed()]).toEqual([1, 1]);
});

it('announces a price that is not yet in force when it is published', async () => {
  const { events, listed, price } = await sold();
  await price(16n, { effectiveAt: new Date(Date.now() + DAY) });
  expect([events().length, await listed()]).toEqual([1, 0]);
});

it('watches the margin of a model, the default margin and the volume discount', async () => {
  const ofModel = await sold();
  await h.pricing.setModelMargin(operator, ofModel.modelId, 6_000, { overrideMinimumPrice: true });
  expect([ofModel.events().length, await ofModel.listed()]).toEqual([1, 1]); // at most $0.80

  const byDefault = await sold();
  await settings({ defaultTargetMarginBps: 6_000 });
  try {
    expect([byDefault.events().length, await byDefault.listed()]).toEqual([1, 1]);
    expect(ofModel.events()).toHaveLength(1);
  } finally {
    await settings({ defaultTargetMarginBps: 4_000 });
  }

  const discounted = await sold();
  const discount = (discountBps: number) =>
    h.pricing.publishDiscounts(operator, {
      workspaceId: null,
      tiers: discountBps === 0 ? [] : [{ minMonthlySpend: USD, discountBps }],
      overrideMinimumPrice: true,
    });
  await discount(3_000); // $1.40, at most $0.84
  try {
    expect([discounted.events().length, await discounted.listed()]).toEqual([1, 1]);
  } finally {
    await discount(0);
  }
});

it('publishes the price even when the margins cannot be compared', async () => {
  const { events, listed, price } = await sold();
  const limits = vi.spyOn(h.app.get(PriceLimitsService), 'limits');
  limits.mockRejectedValueOnce(new Error('no comparison'));
  await price(16n);
  limits.mockRestore();
  expect([events().length, await listed()]).toEqual([0, 1]);
});

it('announces nothing when the change is refused', async () => {
  const { events, listed, price } = await sold();
  await expect(price(-1n)).rejects.toMatchObject({ code: 'INVALID_AMOUNT' });
  expect([events().length, await listed()]).toEqual([0, 0]);
});
