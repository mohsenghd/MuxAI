// A planning rate is published while customers are being served. One request has one cost: the
// version in force when its source was chosen, from the margin check to the books. What has been
// served never costs anything else afterwards.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import type { SupplyCostRateDto, SupplyMarginBreachesDto } from '@muxai/contracts';
import { Gate } from './overlap.ts';
import { at, MODEL, SMALL_MODEL, World, type Customer } from './world.ts';

let w: World;
let customer: Customer;
let gate: Gate;
beforeAll(async () => {
  w = await World.start();
  customer = await w.customer();
  gate = await Gate.open(w.t.env.DATABASE_URL);
});
afterEach(async () => {
  w.t.clock.reset();
  await w.control.clock({ reset: true });
  await w.retireAll();
});
afterAll(async () => {
  await gate.close();
  await w.stop();
});

const HEALTHY = '100000000000';
/** So small that the 20 dollars of the term make every token far too expensive. */
const RUINOUS = '1000';

const status = async (extra: object = {}) => (await w.chat(customer, extra)).statusCode;
const publish = async (accountId: string, allowance: string, extra: object = {}) => {
  const term = await w.t.db.supplyTerm.findFirstOrThrow({ where: { accountId } });
  return w.ok<SupplyCostRateDto[]>('POST', '/cost-rates', {
    accountId,
    termId: term.id,
    allowance,
    allowanceUnit: 'TOKENS_TOTAL',
    targetUtilizationBps: 8_000,
    ...extra,
  });
};
const costs = (accountId: string) =>
  w.t.db.usageAttempt.findMany({
    where: { supplyAccountId: accountId },
    select: { id: true, allocatedCost: true, costRateId: true },
    orderBy: { id: 'asc' },
  });
const breaches = async (accountId: string) =>
  (await w.ok<SupplyMarginBreachesDto>('GET', `/margin/breaches?accountId=${accountId}`)).breaches;

it.each([
  ['a breach appears', HEALTHY, RUINOUS, [200, 503]],
  ['a breach disappears', RUINOUS, HEALTHY, [503, 200]],
] as const)(
  '%s while a request is on its way: it keeps the cost it was chosen with',
  async (_name, first, then, expected) => {
    const { accounts } = await w.supply(customer, 1);
    const id = accounts[0]!;
    const [old] = await publish(id, first);
    if (first === HEALTHY) {
      const { answers } = await gate.overlap(
        ['supply_capacity_reservations', 'INSERT', 'true'],
        () => status(),
        async () => {
          await publish(id, then);
        },
      );
      expect([answers[0], await status()]).toEqual(expected);
      expect(await breaches(id)).not.toEqual([]);
      const [row, ...others] = await costs(id);
      expect(others).toEqual([]);
      expect(row!.costRateId).toBe(old!.id);
    } else {
      const before = await status();
      await publish(id, then);
      expect([before, await status()]).toEqual(expected);
      expect(await breaches(id)).toEqual([]);
    }
    await w.expectClosedBooks(customer, accounts);
  },
);

it('rates published among fifty requests change none that was served, and each has one of them', async () => {
  const { accounts } = await w.supply(customer, 2);
  const id = accounts[0]!;
  await Promise.all(Array.from({ length: 5 }, () => status()));
  const earlier = await costs(id);
  expect(earlier.length).toBeGreaterThan(0);
  const versions = await Promise.all(
    [900_000_000, 800_000_000, 700_000_000, 600_000_000].flatMap((n) => [
      publish(id, String(n)),
      ...Array.from({ length: 12 }, async () => {
        expect(await status()).toBe(200);
        return [];
      }),
    ]),
  );
  const now = await costs(id);
  const kept = now.filter((row) => earlier.some((old) => old.id === row.id));
  expect(kept).toEqual(earlier);
  const known = new Set([
    ...earlier.map((row) => row.costRateId),
    ...versions.flat().map((rate) => rate.id),
  ]);
  for (const row of now) {
    expect(row.allocatedCost).not.toBeNull();
    expect(known).toContain(row.costRateId);
  }
  // The same tokens at the same rate cost the same.
  for (const rate of known) {
    const same = now.filter((row) => row.costRateId === rate).map((row) => row.allocatedCost);
    expect(new Set(same).size).toBeLessThanOrEqual(1);
  }
  await w.expectClosedBooks(customer, accounts);
});

it('a rate for later begins at its instant, and one for a single model prices no other', async () => {
  const { accounts } = await w.supply(customer, 1);
  const id = accounts[0]!;
  const answers = async (model: string, expected: number) => {
    const res = await w.chat(customer, { model });
    const seen =
      res.statusCode === expected ? '' : `${res.body} ${await w.why(customer, accounts)}`;
    expect(res.statusCode, seen).toBe(expected);
  };
  await publish(id, HEALTHY);
  await publish(id, RUINOUS, { validFrom: at(1 / 24) });
  // Both are served now, so what refuses one of them later is its rate.
  await answers(MODEL, 200);
  await answers(SMALL_MODEL, 200);
  await w.advance(3_600_000 - 30_000);
  expect(await status()).toBe(200);
  await w.advance(30_000 + 5_000);
  expect(await status()).toBe(503);
  // A later version for one model replaces the whole version, so the other one has no rate at all.
  await publish(id, HEALTHY, { allModels: false, models: [{ modelId: MODEL }] });
  await answers(MODEL, 200);
  await answers(SMALL_MODEL, 503);
  await publish(id, HEALTHY);
  await answers(MODEL, 200);
  await answers(SMALL_MODEL, 200);
});
