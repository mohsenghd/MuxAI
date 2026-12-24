// What an operator sees while a request beyond a bundle has no settled split: the capacity engine keeps
// its worst case, billing its own exposure, and nobody may take one of them for a settled cost.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { formatNanoUsd } from '@muxai/contracts';
import { atSeller, contracted, syntheticModel } from './contracted-world.ts';
import { WriteFaults } from './faults.ts';
import { World } from './world.ts';

let w: World;
beforeAll(async () => {
  w = await World.start();
});
afterAll(async () => {
  try {
    expect(await w.differences()).toEqual([]);
  } finally {
    await w?.stop();
  }
});

it('a request whose settlement never reached the engine is open on every page that counts it', async () => {
  const customer = await w.customer();
  const modelId = await syntheticModel(w);
  const own = await contracted(w, { customers: [customer], modelId, bundle: 20, mode: 'HYBRID' });
  const faults = await WriteFaults.open(w.t.env.DATABASE_URL);
  try {
    await faults.during(-1, () => w.chat(customer, { model: modelId }), 'supply_usage_events');
  } finally {
    await faults.close();
  }
  await w.advance(3 * 3_600_000);
  await w.sweep();
  w.t.clock.reset();
  const get = async (path: string) => (await w.raw('GET', path)).json<{ data: unknown }>().data;
  const usage = await w.t.db.supplyOverflowUsage.findFirstOrThrow({
    where: { accountId: own.accountId },
  });
  const attempt = await w.t.db.usageAttempt.findFirstOrThrow({
    where: { supplyAccountId: own.accountId },
  });
  expect(usage.cost).toBeNull();
  expect(attempt.overflowSplit).toBe('UNKNOWN');
  const { reservationId } = usage;
  const openCost = usage.openCost!;
  expect(openCost).toBeGreaterThan(attempt.overflowExposure!);
  expect(openCost, 'the worst case covers the bill').toBeGreaterThanOrEqual(
    BigInt((await atSeller(w, own.accountId)).overflow.costNanoUsd),
  );
  const exposure = formatNanoUsd(attempt.overflowExposure!);
  // Both figures, beside each other and under their own names.
  expect(await get(`/accounts/${own.accountId}/exposure`)).toMatchObject({
    overflow: { open: formatNanoUsd(openCost), openRequests: 1, openExposure: exposure },
  });
  expect(await get(`/accounts/${own.accountId}/overage`)).toMatchObject({
    caps: [{ open: formatNanoUsd(openCost), held: formatNanoUsd(0n), spent: formatNanoUsd(0n) }],
  });
  expect(await get(`/accounts/${own.accountId}/reconciliation`)).toMatchObject({
    state: 'INCOMPLETE',
    missing: expect.arrayContaining(['COST_PENDING']),
    cost: { overflow: { openRequests: 1, openExposure: exposure } },
  });
  expect(await get('/capacity/reservations?state=RECONCILE')).toContainEqual(
    expect.objectContaining({
      id: reservationId,
      usageSource: 'ESTIMATED',
      allowedActions: [{ action: 'resolve', allowed: true }],
    }),
  );
});
