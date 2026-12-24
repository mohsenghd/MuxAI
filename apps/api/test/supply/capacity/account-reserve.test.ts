// What a routing policy keeps back on an account (`keepBack`): a promise, decided on the locked
// counters, and the same answer that the planner of the gateway gives when nobody else is asking.
import { describe, expect, it } from 'vitest';
import type { AccountReserve, CapacityReserveInput } from '@muxai/contracts';
import { keepsReserve } from '../../../src/domains/gateway/supply/capacity-room.ts';
import {
  admitted,
  define,
  held,
  inParallel,
  MODEL,
  request,
  START,
  startEngine,
  success,
  useEngine,
  usage,
  windowOf,
} from './harness.ts';

const { world, engine } = useEngine();

type KeepBack = NonNullable<CapacityReserveInput['keepBack']>;
const units = (amount: bigint, unit: 'TOKENS_TOTAL' | 'REQUESTS' = 'TOKENS_TOTAL'): KeepBack => ({
  units: { unit, amount },
});
/** 100 tokens are held for a request of the harness. */
async function account(allowance = 5_000n, over: object = {}) {
  const id = world.account();
  const { id: definitionId } = await define(engine().db, {
    scopeId: id,
    unit: 'TOKENS_TOTAL',
    allowance,
    ...over,
  });
  return { id, definitionId };
}

describe('60 requests at the same moment with 3,000 of 5,000 kept back', () => {
  it.each([1, 2, 3, 4, 5])('hold exactly the rest, round %i', async () => {
    const { capacity } = engine();
    const own = await account();
    const other = await startEngine(world);
    try {
      const results = await inParallel(60, (i) =>
        (i % 2 ? capacity : other.capacity).reserve(request(own.id, { keepBack: units(3_000n) })),
      );
      const ids = admitted(results);
      expect(ids).toHaveLength(20);
      for (const result of results)
        if (!result.ok)
          expect(result).toMatchObject({
            reason: 'account_reserve',
            limitedBy: { kind: 'quota', definitionId: own.definitionId },
            resetsAt: null,
          });
      expect(await windowOf(capacity, own.id, own.definitionId)).toMatchObject({
        reserved: 2_000n,
      });
      // Whom nothing is kept back from takes the rest, and not more than the limit.
      const dedicated = await inParallel(60, () => capacity.reserve(request(own.id)));
      expect(admitted(dedicated)).toHaveLength(30);
      expect(await windowOf(capacity, own.id, own.definitionId)).toMatchObject({
        reserved: 5_000n,
      });
      for (const id of [...ids, ...admitted(dedicated)]) await capacity.release(id, 'test');
    } finally {
      await other.app.close();
    }
  });
});

it('counts what was used and what is given back', async () => {
  const { capacity } = engine();
  const own = await account(500n);
  const ask = () => capacity.reserve(request(own.id, { keepBack: units(300n) }));
  const [first, second] = [held(await ask()), held(await ask())];
  expect(await ask()).toMatchObject({ ok: false, reason: 'account_reserve' });
  await capacity.release(first, 'not needed');
  const third = held(await ask());
  for (const id of [second, third]) {
    await capacity.markDispatched(id);
    await capacity.settle(success(id, usage({ inputTokens: 10, outputTokens: 40 })));
  }
  // 100 used: one more fits exactly, two do not.
  held(await ask());
  expect(await ask()).toMatchObject({ ok: false, reason: 'account_reserve' });
});

it('a dry run says the same and holds nothing', async () => {
  const { capacity } = engine();
  const own = await account(300n);
  const ask = (dryRun: boolean) =>
    capacity.reserve(request(own.id, { keepBack: units(200n), dryRun }));
  expect((await ask(true)).ok).toBe(true);
  expect((await ask(true)).ok).toBe(true);
  held(await ask(false));
  const before = await windowOf(capacity, own.id, own.definitionId);
  expect(await ask(true)).toMatchObject({ ok: false, reason: 'account_reserve' });
  expect(await windowOf(capacity, own.id, own.definitionId)).toEqual(before);
});

it('units count on the windows of that unit, a share on every window', async () => {
  const { capacity } = engine();
  const own = await account(1_000n);
  await define(engine().db, { scopeId: own.id, unit: 'REQUESTS', allowance: 4n });
  const ask = (keepBack: KeepBack) => capacity.reserve(request(own.id, { keepBack, dryRun: true }));
  expect((await ask(units(900n))).ok).toBe(true);
  expect(await ask(units(901n))).toMatchObject({ reason: 'account_reserve' });
  expect((await ask(units(3n, 'REQUESTS'))).ok).toBe(true);
  expect(await ask(units(4n, 'REQUESTS'))).toMatchObject({ reason: 'account_reserve' });
  // 90 % of the tokens and 75 % of the requests are left after it.
  expect((await ask({ bps: 7_500 })).ok).toBe(true);
  expect(await ask({ bps: 7_501 })).toMatchObject({
    reason: 'account_reserve',
    limitedBy: { unit: 'REQUESTS' },
  });
});

it('an amount and a share together are both kept', async () => {
  const { capacity } = engine();
  const own = await account(1_000n);
  await define(engine().db, { scopeId: own.id, unit: 'REQUESTS', allowance: 4n });
  const ask = (keepBack: KeepBack) => capacity.reserve(request(own.id, { keepBack, dryRun: true }));
  // After it 900 tokens are left, and 3 of 4 requests.
  expect((await ask({ ...units(900n), bps: 7_500 })).ok).toBe(true);
  expect(await ask({ ...units(901n), bps: 7_500 })).toMatchObject({
    reason: 'account_reserve',
    limitedBy: { unit: 'TOKENS_TOTAL' },
  });
  expect(await ask({ ...units(900n), bps: 7_501 })).toMatchObject({
    reason: 'account_reserve',
    limitedBy: { unit: 'REQUESTS' },
  });
  // The share does not stand in for an amount that nothing measures.
  expect(await ask({ bps: 0, units: { unit: 'IMAGES', amount: 0n } })).toMatchObject({
    reason: 'account_reserve',
    limitedBy: { kind: 'none' },
  });
  expect((await ask({})).ok, 'neither keeps nothing back').toBe(true);
});

it('refuses when nothing measures the unit that is kept back', async () => {
  const own = await account();
  expect(
    await engine().capacity.reserve(request(own.id, { keepBack: units(0n, 'REQUESTS') })),
  ).toMatchObject({ ok: false, reason: 'account_reserve', limitedBy: { kind: 'none' } });
});

it.each([
  [{ bps: -1, units: { unit: 'REQUESTS', amount: 1n } }],
  [{ bps: -1 }],
  [{ bps: 10_001 }],
  [{ bps: 0.5 }],
  [{ units: { unit: 'REQUESTS', amount: -1n } }],
] as [KeepBack][])('takes no unclear reserve for none (%o)', async (keepBack) => {
  const own = await account();
  await expect(engine().capacity.reserve(request(own.id, { keepBack }))).rejects.toMatchObject({
    code: 'INVALID_KEEP_BACK',
  });
});

it('sends no request into the metered overflow to spare the reserve', async () => {
  const { capacity } = engine();
  const id = world.account({
    overage: {
      commercialMode: 'HYBRID',
      overage: 'AUTOMATIC_METERED',
      supplierHardStopAvailable: false,
      quotaReport: false,
      chargeUnits: ['TOKENS_TOTAL'],
      modelIds: [MODEL],
      exclusiveUse: true,
      overflowCap: 1_000_000n,
    },
  });
  await define(engine().db, {
    scopeId: id,
    unit: 'TOKENS_TOTAL',
    renews: false,
    overflowMetered: true,
    anchorAt: START,
    windowSeconds: 30 * 86_400,
    allowance: 150n,
  });
  const price = 1_000_000n;
  const overflow = {
    unitCosts: { input: price, cachedInput: price, cacheWrite: price, output: price },
    costRateId: 'rate',
  };
  const ask = (keepBack: KeepBack | null) => capacity.reserve(request(id, { overflow, keepBack }));
  held(await ask(units(50n)));
  for (const keepBack of [units(1n), units(0n), { bps: 0 }])
    expect(await ask(keepBack)).toMatchObject({ ok: false, reason: 'account_reserve' });
  // Without a reserve the same request goes beyond the bundle.
  expect(await ask(null)).toMatchObject({ ok: true, overflowHeldCost: 100n });
});

it('agrees with the planner of the gateway for one client, whatever is left', async () => {
  const { capacity } = engine();
  const own = await account(1_000n, { safetyMarginBps: 1_000 });
  await define(engine().db, { scopeId: own.id, unit: 'REQUESTS', allowance: 12n });
  const estimate = { requests: 1, inputTokens: 10, maxOutputTokens: 90 };
  const kinds: Omit<AccountReserve, 'accountId'>[] = [
    ...[0, 1, 2_500, 5_000, 6_000, 9_000, 10_000].map((reserveBps) => ({ reserveBps })),
    ...[0, 99, 100, 101, 500, 801].map((amount) => ({
      reserveUnits: { unit: 'TOKENS_TOTAL' as const, amount: String(amount) },
    })),
    { reserveUnits: { unit: 'REQUESTS', amount: '5' } },
    { reserveUnits: { unit: 'IMAGES', amount: '0' } },
  ];
  const answers = new Set<string>();
  for (let step = 0; step < 9; step += 1) {
    const view = (await capacity.availability([own.id], { modelId: MODEL })).get(own.id);
    for (const { reserveBps, reserveUnits } of kinds) {
      const reserve = { accountId: own.id, reserveBps, reserveUnits };
      const result = await capacity.reserve(
        request(own.id, {
          estimate,
          dryRun: true,
          keepBack: reserveUnits
            ? { units: { unit: reserveUnits.unit, amount: BigInt(reserveUnits.amount) } }
            : { bps: reserveBps! },
        }),
      );
      const planner = keepsReserve(view, reserve, estimate);
      expect(result.ok, `${step} ${JSON.stringify(reserve)}`).toBe(planner);
      answers.add(String(result.ok));
    }
    held(await capacity.reserve(request(own.id, { estimate })));
  }
  expect(answers.size, 'both answers were seen').toBe(2);
});
