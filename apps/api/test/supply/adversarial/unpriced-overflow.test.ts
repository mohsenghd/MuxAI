// The seller charges on beyond the bundle, and MuxAI has no price to hold a worst case with. Through the
// whole platform: nothing is sent, not even what would fit, until the price is on file again.
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  atMuxai,
  atSeller,
  contracted,
  expectOneTruth,
  METERED,
  syntheticModel,
} from './contracted-world.ts';
import { World } from './world.ts';

let w: World;
beforeAll(async () => {
  w = await World.start();
});
afterAll(() => w?.stop());

it('a hybrid account whose new rate card has no metered rate sends nothing until it has one', async () => {
  const customer = await w.customer();
  const modelId = await syntheticModel(w);
  const own = await contracted(w, {
    customers: [customer],
    modelId,
    bundle: 5_000,
    mode: 'HYBRID',
  });
  const chat = () => w.chat(customer, { model: modelId });
  const publish = (extra: object = {}) =>
    w.ok('POST', '/cost-rates', {
      accountId: own.accountId,
      termId: own.termId,
      allowance: '1000000000',
      allowanceUnit: 'TOKENS_TOTAL',
      targetUtilizationBps: 8_000,
      ...extra,
    });
  const gaps = () =>
    w.t.db.$transaction(async (transaction) =>
      (await w.capacity.overageControlGaps([own.accountId], { transaction })).get(own.accountId),
    );
  expect((await chat()).statusCode).toBe(200);
  const before = { seller: await atSeller(w, own.accountId), muxai: await atMuxai(w, own) };
  expect(await gaps()).toBeUndefined();

  await publish();
  const refused = await Promise.all(Array.from({ length: 8 }, chat));
  expect(refused.map((answer) => answer.statusCode)).toEqual(Array(8).fill(503));
  expect(await atSeller(w, own.accountId)).toEqual(before.seller);
  expect(await atMuxai(w, own)).toEqual(before.muxai);
  expect(
    await w.t.db.supplyCapacityReservation.count({ where: { accountId: own.accountId } }),
  ).toBe(1);
  expect(await gaps()).toEqual(['NO_OVERFLOW_RATE']);
  const shown = await w.raw('GET', `/accounts/${own.accountId}/quota`);
  expect(shown.json()).toMatchObject({
    data: { admits: false, refusal: { reason: { code: 'overage_uncontrolled' } } },
  });

  const price = { input: METERED, cachedInput: METERED, cacheWrite: METERED, output: METERED };
  await publish({ overflowUnitCosts: price });
  expect((await chat()).statusCode).toBe(200);
  await expectOneTruth(w, customer, [own]);
});
