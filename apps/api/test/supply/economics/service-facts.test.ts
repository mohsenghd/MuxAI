// What the overview calls in service, the router serves, and the other way round (D17). New prices
// reach the router with the term they belong to (D16).
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import {
  EVENT_BUS,
  supplyOverviewSchema,
  type EventBus,
  type SupplyMarginBreachesDto,
  type SupplyOverviewDto,
} from '@muxai/contracts';
import { ServiceFactsLookup } from '../../../src/domains/supply/economics/service-facts.ts';
import { TermRatesService } from '../../../src/domains/supply/economics/term-rates.service.ts';
import { at, MODEL, World, type Customer } from '../adversarial/world.ts';

let w: World;
let customer: Customer;
beforeAll(async () => {
  w = await World.start();
  customer = await w.customer();
});
afterEach(async () => {
  w.t.clock.reset();
  await w.control.clock({ reset: true });
  await w.retireAll();
});
afterAll(async () => {
  await w.stop();
});

const served = async () => (await w.chat(customer)).statusCode === 200;
const both = async (id: string) => {
  const { accounts } = supplyOverviewSchema
    .strict()
    .parse(await w.ok<SupplyOverviewDto>('GET', '/overview'));
  const out = accounts.notInService.find((entry) => entry.accountId === id);
  return [await served(), out?.reasons ?? []];
};
const member = (poolId: string, id: string, body: object) =>
  w.ok('PUT', `/pools/${poolId}/members/${id}`, body);

it('is out of service without an enabled place in an active pool', async () => {
  const { accounts, poolId } = await w.supply(customer, 1);
  const id = accounts[0]!;
  expect(await both(id)).toEqual([true, []]);
  await member(poolId, id, { enabled: false });
  expect(await both(id)).toEqual([false, ['NO_ACTIVE_POOL']]);
  await member(poolId, id, { enabled: true });
  expect(await both(id)).toEqual([true, []]);
  for (const status of ['PAUSED', 'ACTIVE'] as const) {
    await w.t.db.supplyPool.update({ where: { id: poolId }, data: { status } });
    expect(await both(id)).toEqual(status === 'ACTIVE' ? [true, []] : [false, ['NO_ACTIVE_POOL']]);
  }
  // One open place is enough.
  const second = await w.pool([customer.workspaceId]);
  await member(second, id, {});
  await member(poolId, id, { enabled: false });
  expect(await both(id)).toEqual([true, []]);
});

it('is out of service while degraded, unless a pool of its takes degraded accounts', async () => {
  const { accounts, poolId } = await w.supply(customer, 1);
  const id = accounts[0]!;
  // Only the health watch sets this state.
  await w.t.db.supplyAccount.update({ where: { id }, data: { state: 'DEGRADED' } });
  for (const allowDegraded of [false, true]) {
    await w.t.db.supplyPool.update({ where: { id: poolId }, data: { allowDegraded } });
    expect(await both(id)).toEqual(allowDegraded ? [true, []] : [false, ['ACCOUNT_STATE']]);
  }
});

it('is out of service while its provider connection is switched off', async () => {
  const id = (await w.supply(customer, 1)).accounts[0]!;
  const connect = (enabled: boolean) =>
    w.t.db.gatewayProvider.update({ where: { id: w.providerId }, data: { enabled } });
  try {
    await connect(false);
    expect(await both(id)).toEqual([false, ['CONNECTION_DISABLED']]);
  } finally {
    await connect(true);
  }
  expect(await both(id)).toEqual([true, []]);
});

it('is out of service without a planning rate in force', async () => {
  const id = (await w.supply(customer, 1, { termEndsAt: at(1 / 24) })).accounts[0]!;
  const rates = await w.t.db.supplyCostRate.findMany({ where: { accountId: id } });
  const start = rates[0]!.validFrom.getTime();
  const lookup = w.t.app.get(ServiceFactsLookup);
  const account = [{ id, providerId: w.providerId }];
  const ratedAt = async (ms: number) => (await lookup.of(account, new Date(ms))).get(id)?.rated;
  expect([await ratedAt(start - 1), await ratedAt(start)]).toEqual([false, true]);

  // A renewal that cost nothing: no rate follows from it, and zero would look free.
  await w.ok('POST', `/accounts/${id}/renewals`, {
    endsAt: at(60),
    purchasedAt: at(0),
    currency: 'USD',
    price: '0',
  });
  expect(await both(id)).toEqual([true, []]);
  await w.advance(3_600_000);
  expect(await both(id)).toEqual([false, ['NO_PLANNING_RATE']]);
});

it('asks the database once, however many accounts there are', async () => {
  await w.supply(customer, 3);
  const query = vi.spyOn(w.t.db, '$queryRaw');
  const lookup = w.t.app.get(ServiceFactsLookup);
  const accounts = (await w.t.db.supplyAccount.findMany()) as unknown as Parameters<
    ServiceFactsLookup['of']
  >[0];
  expect(accounts.length).toBeGreaterThan(2);
  query.mockClear();
  expect((await lookup.of(accounts, new Date())).size).toBe(accounts.length);
  expect(query).toHaveBeenCalledTimes(1);
  query.mockRestore();
});

it('stops serving with the first moment of a term that is too expensive', async () => {
  const id = (await w.supply(customer, 1, { termEndsAt: at(1 / 24) })).accounts[0]!;
  expect(await served()).toBe(true);
  const attempts = () => w.t.db.usageAttempt.findMany({ where: { supplyAccountId: id } });
  const before = await attempts();
  await w.ok('POST', `/accounts/${id}/renewals`, {
    endsAt: at(60),
    purchasedAt: at(0),
    currency: 'USD',
    price: '2000000',
  });
  const breaches = async () =>
    (
      await w.ok<SupplyMarginBreachesDto>(
        'GET',
        `/margin/breaches?accountId=${id}&modelId=${MODEL}`,
      )
    ).breaches;
  await w.advance(3_600_000 - 30_000);
  expect([await served(), await breaches()]).toEqual([true, []]);
  await w.advance(35_000);
  expect(await served()).toBe(false);
  expect(await breaches()).not.toEqual([]);
  const after = await attempts();
  expect(after).toHaveLength(2);
  expect(after.filter((row) => row.id === before[0]?.id)).toEqual(before);
  expect(new Set(after.map((row) => row.costRateId)).size).toBe(1);
});

it('reports a stated rate that stays when the price moves, not when it stays the same', async () => {
  const id = (await w.supply(customer, 1)).accounts[0]!;
  const term = await w.t.db.supplyTerm.findFirstOrThrow({ where: { accountId: id } });
  const unitCosts = { input: '0.1', cachedInput: '0.1', cacheWrite: '0.1', output: '0.1' };
  await w.ok('POST', '/cost-rates', {
    accountId: id,
    termId: term.id,
    allowance: '100000000',
    allowanceUnit: 'TOKENS_TOTAL',
    targetUtilizationBps: 8_000,
    allModels: false,
    models: [{ modelId: MODEL, unitCosts }],
  });
  const publish = vi.spyOn(w.t.app.get<EventBus>(EVENT_BUS), 'publish');
  const told: number[] = [];
  // The second renewal costs what the first one did, though the rate is older than both.
  for (const [months, price] of [
    [6, '7777'],
    [9, '7777'],
    [12, '8888'],
  ] as const) {
    await w.ok('POST', `/accounts/${id}/renewals`, {
      endsAt: at(30 * months),
      purchasedAt: at(0),
      currency: 'USD',
      price,
    });
    await w.t.app.get(TermRatesService).announced();
    told.push(
      publish.mock.calls.filter(
        ([event]) => event.type === 'supply.rates_after_term' && event.outcome === 'STATED_KEPT',
      ).length,
    );
  }
  publish.mockRestore();
  expect(told).toEqual([1, 1, 2]);
});
