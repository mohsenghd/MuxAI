// Where requests would go, what a pool keeps back, and which models a surface can use.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DistributionPreviewDto, RoutingPlanDto, RoutingPolicyDto } from '@muxai/contracts';
import { GatewayClientService } from '../../../src/domains/gateway/gateway-client.service.ts';
import { sessionPrincipal } from '../../gateway/harness.ts';
import { agreement, MODEL, startSupply, type MemberOptions, type Supply } from './harness.ts';

let s: Supply;
beforeAll(async () => {
  s = await startSupply();
});
afterAll(() => s.close());
beforeEach(() => s.reset());

const post = async <T>(path: string, payload: object): Promise<T> => {
  const res = await s.h.app.inject({
    method: 'POST',
    url: `/api/admin/supply${path}`,
    headers: { cookie: 'session=operator' },
    payload,
  });
  expect([200, 201], res.body).toContain(res.statusCode);
  return res.json<{ data: T }>().data;
};
const request = { modelId: MODEL, workspaceId: 'ws_1' };
const preview = (extra: object = {}) =>
  post<DistributionPreviewDto>('/routing/preview-distribution', { ...request, ...extra });
const spread = ({ rows }: DistributionPreviewDto) =>
  Object.fromEntries(rows.map(({ accountId, requests }) => [accountId, requests]));
const rowOf = ({ rows }: DistributionPreviewDto, id: string) =>
  rows.find(({ accountId }) => accountId === id);
const observed = async (requests: number): Promise<Record<string, number>> => {
  const counts: Record<string, number> = {};
  for (let i = 0; i < requests; i += 1) {
    const res = await s.h.chat({ model: MODEL, max_tokens: 8 });
    expect(res.statusCode, res.payload).toBe(200);
    const id = (await s.attempts(res.headers['x-request-id'])).at(-1)?.supplyAccountId ?? '';
    counts[id] = (counts[id] ?? 0) + 1;
  }
  return counts;
};
const weighted = async (weights: Record<string, number>, config?: object): Promise<void> => {
  const of = (weight: number): MemberOptions => ({ pool: { weight } });
  await s.members(Object.fromEntries(Object.entries(weights).map(([id, w]) => [id, of(w)])));
  await s.strategy('pool_1', 'WEIGHTED', config);
};

describe('the predicted distribution', () => {
  it('is the one that the same number of requests then has', async () => {
    await weighted({ a: 50, b: 30, c: 20 });
    await observed(7); // from any turn of the pool
    const first = await preview();
    expect(spread(first)).toEqual({ a: 50, b: 30, c: 20 });
    expect(first).toMatchObject({ requests: 100, unplaced: 0 });
    expect(rowOf(first, 'a')).toMatchObject({ weight: 50, shareBps: 5_000, excluded: null });
    // Asking took no turn.
    expect(await preview({ requests: 13 })).toMatchObject({ requests: 13 });
    const some = await preview({ requests: 13 });
    expect(await observed(13)).toEqual(spread(some));
    expect(s.capacity.reserves).toHaveLength(20);
  });

  it('gives weight zero nothing until the others refuse, and does not switch it off', async () => {
    await weighted({ a: 1, b: 1, c: 0 });
    const plan = await preview();
    expect(spread(plan)).toEqual({ a: 50, b: 50, c: 0 });
    expect(rowOf(plan, 'c')).toMatchObject({ standby: true, excluded: null });
    expect(await observed(10)).toEqual({ a: 5, b: 5 });
    s.capacity.refuse.set('a', 'capacity');
    s.capacity.refuse.set('b', 'capacity');
    const others = await preview();
    expect(spread(others)).toEqual({ a: 0, b: 0, c: 100 });
    expect(rowOf(others, 'a')).toMatchObject({ excluded: { reason: 'capacity' } });
    expect(await observed(3)).toEqual({ c: 3 });
    // The switch of the member is another thing: then it does not even stand by.
    s.directory.views.find(({ accountId }) => accountId === 'c')!.pool.memberEnabled = false;
    const off = await preview();
    expect(off.unplaced).toBe(100);
    expect(rowOf(off, 'c')).toMatchObject({ excluded: { reason: 'pool_closed' } });
  });

  it('uses up what the accounts have left, a shared window once for all of them', async () => {
    await weighted({ a: 1, b: 1, c: 1 });
    const window = (definitionId: string, available: bigint) => ({
      definitionId,
      available,
      usableAllowance: 1_000n,
      renews: true,
      overflowMetered: false,
    });
    for (const id of ['a', 'b'])
      s.capacity.figures.set(id, { windows: [window(`own_${id}`, 100n), window('group', 30n)] });
    s.capacity.figures.set('c', { windows: [window('own_c', 40n)] });
    const plan = await preview();
    const { a = 0, b = 0, c } = spread(plan);
    expect({ shared: a + b, c, unplaced: plan.unplaced }).toEqual({
      shared: 30,
      c: 40,
      unplaced: 30,
    });
    expect(rowOf(plan, 'c')?.ranOut).toMatchObject({ reason: 'capacity' });
    expect(rowOf(plan, 'a')?.ranOut).toMatchObject({ reason: 'capacity' });
  });

  it('names the reason of every account that gets nothing', async () => {
    s.directory.agreements.set(
      'studio',
      agreement({ id: 'studio', apiDistributionAllowed: false }),
    );
    await s.members({
      a: {},
      closed: { pool: { memberEnabled: false } },
      off: { routingEnabled: false },
      studio: { agreementId: 'studio' },
      others: { dedicatedWorkspaceId: 'ws_2' },
    });
    const plan = await preview();
    expect(spread(plan)).toMatchObject({ a: 100 });
    const reasons = Object.fromEntries(
      plan.rows.map((row) => [row.accountId, row.excluded?.reason]),
    );
    expect(reasons).toEqual({
      a: undefined,
      closed: 'pool_closed',
      off: 'account_state',
      studio: 'agreement_scope',
      others: 'not_dedicated_to_workspace',
    });
    expect(rowOf(plan, 'studio')?.excluded?.clause).toBe('api_distribution');
  });

  it('can be asked for a policy that is not in force yet', async () => {
    await weighted({ a: 90, b: 10 });
    const { id } = await post<RoutingPolicyDto>('/routing/policies', {
      scope: 'POOL',
      scopeId: 'pool_1',
      strategy: 'ROUND_ROBIN',
    });
    expect(spread(await preview())).toEqual({ a: 90, b: 10 });
    expect(spread(await preview({ policyId: id }))).toEqual({ a: 50, b: 50 });
  });
});

describe('a hybrid account below the margin', () => {
  const rates = (rate: bigint) => ({
    input: rate,
    cachedInput: rate,
    cacheWrite: rate,
    output: rate,
  });

  it('is refused with bundle left, and both rates say why', async () => {
    s.directory.agreements.set('agr_1', agreement({ overflowCap: 1_000n } as object));
    await s.members({ a: {} });
    s.directory.hybrid.add('a');
    s.cost.costs = { ...s.cost.costs!, overflowUnitCosts: rates(5_000n) };
    s.limits.push({
      modelId: MODEL,
      scope: 'PUBLIC',
      workspaceId: null,
      targetMarginBps: 4_000,
      discountBps: 0,
      maxLandedUnitCosts: rates(1_000n),
    });
    const margin = {
      basis: 'METERED_OVERFLOW',
      unit: 'input',
      planningRate: '0.000000001',
      meteredRate: '0.000005000',
      limit: '0.000001000',
    };
    const plan = await post<RoutingPlanDto>('/routing/simulate', request);
    expect(plan.candidates).toMatchObject([{ accountId: 'a', reason: 'margin', margin }]);
    expect(rowOf(await preview(), 'a')).toMatchObject({ excluded: { reason: 'margin', margin } });
    s.directory.hybrid.clear(); // the bundle alone keeps the margin
    expect(spread(await preview())).toEqual({ a: 100 });
  });
});

describe('a hybrid account whose bundle is used up', () => {
  const rates = (rate: bigint) => ({
    input: rate,
    cachedInput: rate,
    cacheWrite: rate,
    output: rate,
  });
  const left = (available: bigint, overflowMetered = true) => ({
    windows: [
      {
        definitionId: 'bundle_a',
        available,
        usableAllowance: 100n,
        renews: false,
        overflowMetered,
      },
    ],
  });
  beforeEach(async () => {
    s.directory.agreements.set('agr_1', agreement({ overflowCap: 1_000n } as object));
    await s.members({ a: {}, b: {} });
    s.directory.hybrid.add('a');
    s.cost.costs = { ...s.cost.costs!, overflowUnitCosts: rates(50n) };
    s.cost.own.set('b', 10n);
  });

  it.each(['CAPACITY_AWARE', 'LEAST_UTILIZATION', 'LOWEST_EFFECTIVE_COST'])(
    '%s uses prepaid capacity first and goes beyond the bundle after it',
    async (strategy) => {
      await s.strategy('pool_1', strategy);
      s.capacity.figures.set('a', { ...left(0n), utilizationBps: 10_000 });
      s.capacity.figures.set('b', { available: 30n, allowance: 100n });
      const plan = await preview();
      expect(spread(plan)).toEqual({ a: 70, b: 30 });
      expect(rowOf(plan, 'a')).toMatchObject({ beyondBundle: 70 });
      expect(await observed(1)).toEqual({ b: 1 });
      s.capacity.refuse.set('b', 'capacity');
      expect(await observed(1)).toEqual({ a: 1 });
    },
  );

  it('ends with a bundle that the seller does not bill beyond', async () => {
    s.capacity.figures.set('a', left(5n, false));
    s.capacity.figures.set('b', { available: 30n, allowance: 100n });
    const plan = await preview();
    expect(spread(plan)).toEqual({ a: 5, b: 30 });
    expect(plan.unplaced).toBe(65);
    expect(rowOf(plan, 'a')).toMatchObject({
      beyondBundle: 0,
      ranOut: { reason: 'capacity' },
    });
  });

  it('is the cheapest one only while its bundle lasts', async () => {
    await s.strategy('pool_1', 'LOWEST_EFFECTIVE_COST');
    s.capacity.figures.set('a', left(100n));
    expect(await observed(1)).toEqual({ a: 1 });
    s.capacity.figures.set('a', left(0n));
    expect(await observed(1)).toEqual({ b: 1 });
  });
});

describe('a reserve of one account', () => {
  it.each([
    ['a share', { reserveBps: 2_000 }, 30n],
    ['units', { reserveUnits: { unit: 'REQUESTS', amount: '20' } }, 30n],
  ])('kept back as %s stops general traffic above zero', async (_name, reserve, available) => {
    await weighted(
      { a: 100, b: 1 },
      { constraints: { accountReserves: [{ accountId: 'a', ...reserve }] } },
    );
    s.capacity.figures.set('a', { available, allowance: 100n });
    const plan = await preview();
    expect(spread(plan)).toMatchObject({ a: 10 });
    expect(rowOf(plan, 'a')?.ranOut).toMatchObject({ reason: 'account_reserve' });
    expect(plan.unplaced).toBe(0);

    s.capacity.figures.set('a', { available: 20n, allowance: 100n });
    expect(await observed(3)).toEqual({ b: 3 });
    const { candidates } = await post<RoutingPlanDto>('/routing/simulate', request);
    expect(candidates.find(({ accountId }) => accountId === 'a')).toMatchObject({
      reason: 'account_reserve',
    });
  });

  it('is decided by the engine again, whose refusal sends a request to the next account', async () => {
    const units = { unit: 'REQUESTS', amount: '20' };
    await weighted(
      { a: 100, b: 1 },
      {
        constraints: {
          accountReserves: [
            { accountId: 'a', reserveUnits: units },
            { accountId: 'b', reserveBps: 500 },
          ],
        },
      },
    );
    // Enough for the planner; requests that started at the same moment have taken it since.
    s.capacity.refuse.set('a', 'account_reserve');
    const res = await s.h.chat({ model: MODEL, max_tokens: 8 });
    expect(res.statusCode, res.payload).toBe(200);
    expect(s.capacity.reserves.map(({ source, keepBack }) => [source.accountId, keepBack])).toEqual(
      [
        ['a', { units: { unit: 'REQUESTS', amount: 20n } }],
        ['b', { bps: 500 }],
      ],
    );
    expect(s.h.billing.settled).toHaveLength(1);
    const { candidates } = await post<RoutingPlanDto>('/routing/simulate', request);
    const a = candidates.find(({ accountId }) => accountId === 'a');
    expect(a?.reason ?? a?.skipped).toBe('account_reserve');
    expect(s.capacity.dryRuns.find(({ source }) => source.accountId === 'a')?.keepBack).toEqual({
      units: { unit: 'REQUESTS', amount: 20n },
    });

    s.capacity.refuse.set('b', 'account_reserve');
    const none = await s.h.chat({ model: MODEL, max_tokens: 8 });
    expect(none.json()).toMatchObject({ error: { code: 'no_eligible_route' } });
    expect(none.payload).not.toContain('reserve');
    expect([s.h.billing.settled.length, s.h.billing.released.length]).toEqual([1, 1]);
  });

  it('is passed on together with the share that the pool keeps free for nobody', async () => {
    const units = { unit: 'REQUESTS', amount: '20' };
    s.directory.profile = { dedicatedMode: 'DEDICATED_WITH_SHARED_FALLBACK' };
    await s.members({
      a: { pool: { weight: 4, memberPriority: 1 } },
      b: { pool: { memberPriority: 2 } },
      c: { pool: { memberPriority: 3 } },
      d: { pool: { memberPriority: 4 } },
      e: { pool: { memberPriority: 5 }, dedicatedWorkspaceId: 'ws_1' },
    });
    await s.strategy('pool_1', 'PRIORITY', {
      constraints: {
        capacityReserveBps: 1_000,
        accountReserves: [
          { accountId: 'a', reserveUnits: units },
          { accountId: 'b', reserveBps: 500 },
          { accountId: 'c', reserveBps: 2_000 },
          { accountId: 'e', reserveBps: 5_000 },
        ],
      },
    });
    for (const id of 'abcde') s.capacity.refuse.set(id, 'account_reserve');
    expect((await s.h.chat({ model: MODEL, max_tokens: 8 })).statusCode).toBe(503);
    const passed = s.capacity.reserves.map(({ source, keepBack }) => [source.accountId, keepBack]);
    expect(Object.fromEntries(passed)).toEqual({
      a: { bps: 1_000, units: { unit: 'REQUESTS', amount: 20n } },
      b: { bps: 1_000 },
      c: { bps: 2_000 },
      d: { bps: 1_000 },
      // Its own workspace may use the account's reserve, not what the pool keeps free.
      e: { bps: 1_000 },
    });

    // The planner says the same with the same word.
    s.capacity.refuse.clear();
    s.capacity.figures.set('d', { available: 50n, allowance: 1_000n, utilizationBps: 9_500 });
    const { candidates } = await post<RoutingPlanDto>('/routing/simulate', request);
    const reasons = Object.fromEntries(candidates.map((c) => [c.accountId, c.reason]));
    expect(reasons).toEqual({ a: null, b: null, c: null, d: 'account_reserve', e: null });
  });

  it('is there for the workspace that the account is dedicated to', async () => {
    s.directory.profile = { dedicatedMode: 'DEDICATED_WITH_SHARED_FALLBACK' };
    await s.members({ a: { dedicatedWorkspaceId: 'ws_1' } });
    await s.strategy('pool_1', 'WEIGHTED', {
      constraints: { accountReserves: [{ accountId: 'a', reserveBps: 5_000 }] },
    });
    s.capacity.figures.set('a', { available: 10n, allowance: 100n });
    expect(await observed(1)).toEqual({ a: 1 });
    expect(s.capacity.reserves.map(({ keepBack }) => keepBack ?? null)).toEqual([null]);
  });
});

describe('models of a surface', () => {
  const listed = async (surface?: 'api' | 'studio') => {
    const models = await s.h.app
      .get(GatewayClientService)
      .listModels(sessionPrincipal, surface ? { surface } : undefined);
    return models.find(({ id }) => id === MODEL);
  };
  const stateOf = async (surface: 'api' | 'studio') => (await listed(surface))?.unavailable;

  it('marks what an agreement does not allow there, and records and holds nothing', async () => {
    s.directory.agreements.set('agr_1', agreement({ studioUseAllowed: false }));
    await s.members({ a: {}, b: {} });
    expect(await stateOf('studio')).toBe('NOT_PERMITTED_HERE');
    expect(await stateOf('api')).toBeUndefined();
    expect(await listed()).not.toHaveProperty('unavailable');
    expect(Object.keys((await listed('studio'))!).sort()).toEqual(
      [...Object.keys((await listed())!), 'unavailable'].sort(),
    );
    expect(await s.h.prisma.supplyRoutingDecision.count()).toBe(0);
    expect(s.h.billing.authorized).toHaveLength(0);
    expect(s.capacity.reserves).toHaveLength(0);
    // One account that may serve it is enough.
    s.directory.agreements.set('both', agreement({ id: 'both' }));
    await s.members({ c: { agreementId: 'both' } });
    expect(await stateOf('studio')).toBeUndefined();
  });

  it('tells what may change by itself from what may not', async () => {
    await s.members({ a: { accountState: 'SUSPENDED' } });
    expect(await stateOf('studio')).toBe('TEMPORARILY_UNAVAILABLE');
    // A permitted account that is stopped weighs more than one that is not permitted.
    s.directory.agreements.set('api', agreement({ id: 'api', studioUseAllowed: false }));
    await s.members({ b: { agreementId: 'api' } });
    expect(await stateOf('studio')).toBe('TEMPORARILY_UNAVAILABLE');
    s.directory.views.shift();
    expect(await stateOf('studio')).toBe('NOT_PERMITTED_HERE');
    s.directory.broken = true;
    s.directory.profileBroken = true;
    expect(await stateOf('studio')).toBe('TEMPORARILY_UNAVAILABLE');
    s.directory.broken = false;
    s.directory.profileBroken = false;
    s.directory.agreements.set('api', agreement({ id: 'api', status: 'SUSPENDED' }));
    expect(await stateOf('studio')).toBe('NOT_PERMITTED_HERE');
  });

  it('asks the inventory once per model, however many accounts there are', async () => {
    await s.members(Object.fromEntries(['a', 'b', 'c', 'd'].map((id) => [id, {}])));
    s.directory.asked.length = 0;
    const models = await s.h.app
      .get(GatewayClientService)
      .listModels(sessionPrincipal, { surface: 'studio' });
    expect(models.length).toBeGreaterThan(0);
    expect(s.directory.asked.length).toBeLessThanOrEqual(models.length);
  });
});
