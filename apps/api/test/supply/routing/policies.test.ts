// Routing policies: what an operator may set, what it changes for real requests, and what no policy
// can ever do.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ROUTING_STRATEGIES, type RoutingPolicyDto, type RoutingPlanDto } from '@muxai/contracts';
import { DEMO_PROVIDER, SYNTHETIC_PROVIDER } from '@muxai/gateway';
import { GatewayClientService } from '../../../src/domains/gateway/gateway-client.service.ts';
import { DemoCatalogService } from '../../../src/domains/gateway/demo-catalog.service.ts';
import { sessionPrincipal, waitFor } from '../../gateway/harness.ts';
import { agreement, MODEL, startSupply, type Supply } from './harness.ts';

const BASE = '/api/admin/supply';
const METERED = 'route-metered';
let s: Supply;
beforeAll(async () => {
  s = await startSupply();
  await s.h.app.get(DemoCatalogService).ensure();
  // The same model from a metered provider. The demo adapter stands in for a real one.
  await s.h.prisma.providerRoute.create({
    data: {
      id: METERED,
      modelId: MODEL,
      providerId: DEMO_PROVIDER.id,
      upstreamModel: 'muxai-demo-small',
      enabled: false,
      costVersions: {
        create: {
          input: 5n,
          cachedInput: 5n,
          cacheWrite: 5n,
          output: 5n,
          effectiveFrom: new Date(0),
        },
      },
    },
  });
});
afterAll(() => s.close());
beforeEach(async () => {
  await s.reset();
  await metered(false);
});
afterEach(() => {
  for (const [id, closings] of s.capacity.closings) expect(closings, id).toHaveLength(1);
  const { authorized, settled, released } = s.h.billing;
  expect(settled.length + released.length).toBe(authorized.length);
});

const metered = (enabled: boolean) =>
  s.h.prisma.providerRoute.update({ where: { id: METERED }, data: { enabled } });
const chat = (key = '') =>
  s.h.chat(
    { model: MODEL, max_tokens: 40 },
    key ? { authorization: `Bearer mux_test_key${key}` } : {},
  );
const codeOf = (res: { json: <T>() => T }) => res.json<{ error: { code: string } }>().error.code;
/** Who served one request: an account, or `metered`. */
const servedBy = async (): Promise<string> => {
  const res = await chat();
  expect(res.statusCode, res.payload).toBe(200);
  return (await s.attempts(res.headers['x-request-id'])).at(-1)?.supplyAccountId ?? 'metered';
};
const call = (
  method: 'GET' | 'POST' | 'PATCH',
  path: string,
  payload?: object,
  cookie = 'session=operator',
) =>
  s.h.app.inject({
    method,
    url: `${BASE}${path}`,
    headers: { cookie },
    ...(payload ? { payload } : {}),
  });
const ok = async <T>(...args: Parameters<typeof call>): Promise<T> => {
  const res = await call(...args);
  expect([200, 201], `${args[1]}: ${res.payload}`).toContain(res.statusCode);
  return res.json<{ data: T }>().data;
};
const draft = (strategy: string, extra: object = {}) =>
  ok<RoutingPolicyDto>('POST', '/routing/policies', {
    scope: 'POOL',
    scopeId: 'pool_1',
    strategy,
    ...extra,
  });
const simulate = (extra: object = {}) =>
  ok<RoutingPlanDto>('POST', '/routing/simulate', {
    modelId: MODEL,
    workspaceId: 'ws_1',
    ...extra,
  });
const reasonOf = (res: { json: <T>() => T }) =>
  res.json<{ error: { details: { reason: { code: string; params?: object } } } }>().error.details
    .reason;

describe('versions', () => {
  it('goes from draft over preview to active, and keeps what was replaced', async () => {
    await s.members({ a: { pool: { memberPriority: 2 } }, b: { pool: { memberPriority: 1 } } });
    const first = await draft('PRIORITY', { note: 'prefer b' });
    expect(first).toMatchObject({ version: 1, status: 'DRAFT', createdBy: { userId: 'operator' } });
    expect(first.allowedActions.every(({ allowed }) => allowed)).toBe(true);
    // A draft changes nothing yet.
    expect([await servedBy(), await servedBy()].sort()).toEqual(['a', 'b']);

    const active = await ok<RoutingPolicyDto>('POST', `/routing/policies/${first.id}/activate`);
    expect(active).toMatchObject({ status: 'ACTIVE', activatedBy: { userId: 'operator' } });
    expect(active.allowedActions).toContainEqual({
      action: 'edit',
      allowed: false,
      disabledReason: { code: 'POLICY_STATUS', params: { status: 'ACTIVE' } },
    });
    expect([await servedBy(), await servedBy()]).toEqual(['b', 'b']);

    const second = await draft('ROUND_ROBIN');
    await ok('POST', `/routing/policies/${second.id}/activate`);
    const list = await call('GET', '/routing/policies?scope=POOL&scopeId=pool_1');
    expect(
      list
        .json<{ data: RoutingPolicyDto[] }>()
        .data.map(({ version, status }) => [version, status])
        .sort(),
    ).toEqual([
      [1, 'RETIRED'],
      [2, 'ACTIVE'],
    ]);
    expect(s.h.fakes.audits.map(({ action }) => action)).toEqual([
      'supply.routing_policy.created',
      'supply.routing_policy.activated',
      'supply.routing_policy.created',
      'supply.routing_policy.activated',
    ]);
  });

  it('cannot change what was in force, through the API or in the database', async () => {
    await s.members({ a: {} });
    const { id } = await draft('PRIORITY');
    await ok('PATCH', `/routing/policies/${id}`, { strategy: 'LEAST_ACTIVE' });
    await ok('POST', `/routing/policies/${id}/activate`);
    for (const [method, path, body] of [
      ['PATCH', '', { strategy: 'WEIGHTED' }],
      ['POST', '/activate', undefined],
      ['POST', '/discard', undefined],
    ] as const) {
      const res = await call(method, `/routing/policies/${id}${path}`, body);
      expect(res.statusCode).toBe(409);
      expect(reasonOf(res)).toEqual({ code: 'POLICY_STATUS', params: { status: 'ACTIVE' } });
    }
    const table = s.h.prisma.supplyRoutingPolicy;
    const where = { id };
    await expect(table.update({ where, data: { strategy: 'WEIGHTED' } })).rejects.toThrow();
    await expect(table.update({ where, data: { config: { tolerance: 1 } } })).rejects.toThrow();
    await expect(table.delete({ where })).rejects.toThrow();
    expect(await table.findUnique({ where })).toMatchObject({ strategy: 'LEAST_ACTIVE' });
  });

  it('leaves one active version when two are activated at once', async () => {
    await s.members({ a: {} });
    const drafts = await Promise.all([draft('PRIORITY'), draft('WEIGHTED'), draft('LEAST_ACTIVE')]);
    expect(drafts.map(({ version }) => version).sort()).toEqual([1, 2, 3]);
    await Promise.all(drafts.map(({ id }) => ok('POST', `/routing/policies/${id}/activate`)));
    expect(await s.h.prisma.supplyRoutingPolicy.count({ where: { status: 'ACTIVE' } })).toBe(1);
  });

  it.each([
    ['a hybrid policy for a pool', { strategy: 'API_PREFERRED' }],
    ['weights without a score', { config: { weights: weights(1), tolerance: 3 } }],
    ['only zero weights', { strategy: 'SMART_COMPOSITE', config: { weights: weights(0) } }],
    ['an unknown setting', { config: { speed: 1 } }],
    [
      'a reserve on a model',
      {
        scope: 'MODEL',
        scopeId: MODEL,
        strategy: 'BALANCED',
        config: { constraints: { capacityReserveBps: 1 } },
      },
    ],
  ])('refuses %s', async (_name, extra) => {
    await s.members({ a: {} });
    const res = await call('POST', '/routing/policies', {
      scope: 'POOL',
      scopeId: 'pool_1',
      strategy: 'ROUND_ROBIN',
      ...extra,
    });
    expect(res.statusCode).toBe(400);
  });

  it('refuses unknown scopes, and everyone who is not an operator', async () => {
    const pool = await call('POST', '/routing/policies', {
      scope: 'POOL',
      scopeId: 'nowhere',
      strategy: 'PRIORITY',
    });
    expect(pool.statusCode).toBe(404);
    const model = { scope: 'MODEL', scopeId: 'nothing', strategy: 'BALANCED' };
    expect((await call('POST', '/routing/policies', model)).statusCode).toBe(404);
    for (const cookie of ['session=ok', 'session=admin', '']) {
      for (const [method, path] of [
        ['GET', '/routing/policies'],
        ['POST', '/routing/policies'],
        ['POST', '/routing/policies/x/preview'],
        ['POST', '/routing/policies/x/activate'],
        ['POST', '/routing/simulate'],
        ['GET', '/routing/decisions'],
        ['GET', '/routing/decisions/x'],
        ['GET', '/routing/distribution'],
        ['GET', '/incidents'],
        ['POST', '/incidents/x/resolve'],
        ['GET', '/health'],
      ] as const) {
        const res = await call(method, path, method === 'POST' ? {} : undefined, cookie);
        expect([401, 403], `${method} ${path} as ${cookie}`).toContain(res.statusCode);
      }
    }
  });
});

function weights(value: number) {
  return { capacity: value, cost: value, reliability: value, latency: value, expiry: value };
}

describe('a pool without accounts', () => {
  it('gets its policy before the first account joins', async () => {
    s.directory.emptyPools = ['pool_1'];
    const { id } = await draft('PRIORITY');
    await ok('POST', `/routing/policies/${id}/activate`);
    await s.members({ a: { pool: { memberPriority: 2 } }, b: { pool: { memberPriority: 1 } } });
    expect([await servedBy(), await servedBy()]).toEqual(['b', 'b']);
  });

  it('cannot get one any more when it is gone', async () => {
    s.directory.emptyPools = ['pool_1'];
    const { id } = await draft('PRIORITY');
    s.directory.emptyPools = [];
    const res = await call('POST', `/routing/policies/${id}/activate`);
    expect(res.statusCode).toBe(409);
    expect(reasonOf(res)).toEqual({ code: 'POOL_NOT_AVAILABLE' });
  });
});

describe('strategies an agreement permits', () => {
  const only = (...strategies: (typeof ROUTING_STRATEGIES)[number][]) =>
    s.directory.agreements.set('agr_1', agreement({ permittedRoutingStrategies: strategies }));

  it('stops the activation of any other, naming the agreement', async () => {
    await s.members({ a: {}, b: { agreementId: 'agr_2' } });
    const { id } = await draft('WEIGHTED');
    only('PRIORITY');
    const res = await call('POST', `/routing/policies/${id}/activate`);
    expect(res.statusCode).toBe(409);
    expect(reasonOf(res)).toEqual({
      code: 'STRATEGY_NOT_PERMITTED',
      params: { strategy: 'WEIGHTED', agreements: 'agr_1' },
    });
    only('PRIORITY', 'WEIGHTED');
    await ok('POST', `/routing/policies/${id}/activate`);
  });

  it('is checked at every selection too, also for the default strategy', async () => {
    await s.members({ a: {}, b: { agreementId: 'agr_2' } });
    only('PRIORITY');
    expect([await servedBy(), await servedBy()]).toEqual(['b', 'b']);
    const plan = await simulate();
    expect(plan.candidates.find(({ accountId }) => accountId === 'a')).toMatchObject({
      eligible: false,
      reason: 'agreement_scope',
      clause: 'routing_strategy',
    });
    await s.strategy('pool_1', 'PRIORITY');
    expect(new Set([await servedBy(), await servedBy()])).toEqual(new Set(['a']));
  });
});

describe('measuring strategies', () => {
  it.each([
    ['LEAST_UTILIZATION', () => figures({ a: 9_000, b: 100, c: 5_000 }), 'b'],
    ['LEAST_ACTIVE', () => active({ a: 3, b: 2, c: 0 }), 'c'],
    ['CAPACITY_AWARE', () => available({ a: 10n, b: 900n, c: 50n }), 'b'],
    ['LOWEST_EFFECTIVE_COST', () => costs({ a: 3n, b: 2n, c: 1n }), 'c'],
    ['EXPIRY_AWARE', () => undefined, 'b'],
    ['SMART_COMPOSITE', () => figures({ a: 9_000, b: 9_000, c: 100 }), 'c'],
  ])('%s prefers the best source', async (strategy, arrange, best) => {
    const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
    const [soon, late] =
      strategy === 'EXPIRY_AWARE' ? [inDays(2), inDays(20)] : [inDays(9), inDays(9)];
    await s.members({
      a: { termEndsAt: late },
      b: { termEndsAt: soon },
      c: { termEndsAt: late },
    });
    arrange();
    await s.strategy('pool_1', strategy);
    expect([await servedBy(), await servedBy(), await servedBy()]).toEqual([best, best, best]);
  });
  const each = <T>(of: Record<string, T>, set: (id: string, value: T) => void): void =>
    Object.entries(of).forEach(([id, value]) => set(id, value));
  const figures = (of: Record<string, number>) =>
    each(of, (id, utilizationBps) => s.capacity.figures.set(id, { utilizationBps }));
  const active = (of: Record<string, number>) =>
    each(of, (id, inFlight) => s.capacity.figures.set(id, { inFlight }));
  const available = (of: Record<string, bigint>) =>
    each(of, (id, amount) => s.capacity.figures.set(id, { available: amount }));
  const costs = (of: Record<string, bigint>) =>
    each(of, (id, rate) => s.cost.own.set(id, rate * 1_000n));

  it('LOWEST_LATENCY and HIGHEST_RELIABILITY learn from traffic', async () => {
    await s.members({ a: {}, b: {} });
    await s.control.faults({ accountId: 'a', latencyMs: { min: 120, max: 120 } });
    await servedBy();
    await servedBy();
    await s.strategy('pool_1', 'LOWEST_LATENCY');
    expect([await servedBy(), await servedBy()]).toEqual(['b', 'b']);
  });

  it('keeps the reserve of the pool free', async () => {
    await s.members({ a: {}, b: {} });
    s.capacity.figures.set('a', { utilizationBps: 9_500 });
    await s.strategy('pool_1', 'ROUND_ROBIN', { constraints: { capacityReserveBps: 1_000 } });
    expect([await servedBy(), await servedBy()]).toEqual(['b', 'b']);
  });

  it('serves on when the figures cannot be read: the engine still admits each attempt', async () => {
    await s.members({ a: {} });
    await s.strategy('pool_1', 'LEAST_UTILIZATION');
    const { availability } = s.capacity.port;
    s.capacity.port.availability = async () => {
      throw new Error('engine is down');
    };
    try {
      expect(await servedBy()).toBe('a');
    } finally {
      s.capacity.port.availability = availability!;
    }
  });
});

describe('hybrid policies', () => {
  beforeEach(() => metered(true));

  it('prefers paid capacity by default and falls back to metered supply', async () => {
    await s.members({ a: {} });
    expect(await servedBy()).toBe('a');
    s.capacity.refuse.set('a', 'capacity');
    expect(await servedBy()).toBe('metered');
    expect(s.h.billing.settled).toHaveLength(2);
  });

  it('API_PREFERRED uses metered supply first', async () => {
    await s.members({ a: {} });
    await s.hybrid('API_PREFERRED');
    expect(await servedBy()).toBe('metered');
    expect(s.capacity.reserves).toEqual([]);
  });

  it('without fallback the other supply type is never used', async () => {
    await s.members({ a: {} });
    await s.hybrid('SUBSCRIPTION_PREFERRED', { allowFallback: false });
    s.capacity.refuse.set('a', 'capacity');
    const res = await chat();
    expect(codeOf(res)).toBe('no_eligible_route');
    expect(s.h.billing.released).toHaveLength(1);
    const plan = await simulate();
    expect(plan.candidates).toMatchObject([
      { accountId: 'a', eligible: true, skipped: 'capacity' },
      { routeId: METERED, eligible: false, reason: 'policy_excluded' },
    ]);
    expect(plan.routable).toBe(false);
  });

  it('LOWEST_PREDICTED_COST compares the planning rate with the metered cost', async () => {
    await s.members({ a: {} });
    await s.hybrid('LOWEST_PREDICTED_COST');
    s.cost.own.set('a', 4n);
    expect(await servedBy()).toBe('a');
    s.cost.own.set('a', 6n);
    expect(await servedBy()).toBe('metered');
  });

  it('HIGHEST_RELIABILITY leaves the source that keeps failing', async () => {
    await s.members({ a: {} });
    await s.control.faults({ accountId: 'a', serverError: 503 });
    expect(await servedBy()).toBe('metered');
    await s.hybrid('HIGHEST_RELIABILITY');
    s.capacity.reserves = [];
    expect(await servedBy()).toBe('metered');
    expect(s.capacity.reserves).toEqual([]);
  });

  it('BALANCED weighs utilization against cost', async () => {
    await s.members({ a: {} });
    const balance = { capacity: 100, cost: 0, reliability: 0, latency: 0, expiry: 0 };
    await s.hybrid('BALANCED', { weights: balance });
    s.capacity.figures.set('a', { utilizationBps: 9_000 });
    expect(await servedBy()).toBe('metered');
    s.capacity.figures.set('a', { utilizationBps: 0 });
    expect(await servedBy()).toBe('a');
  });

  it('DEDICATED_ONLY refuses shared and metered supply', async () => {
    await s.members({ a: {} });
    await s.hybrid('DEDICATED_ONLY');
    expect(codeOf(await chat())).toBe('no_eligible_route');
    const decision = await s.h.prisma.supplyRoutingDecision.findFirstOrThrow();
    expect(decision).toMatchObject({ outcome: 'NO_ROUTE', attempts: 0, chosenRouteId: null });
    const of = (field: string) => (candidate: unknown) =>
      (candidate as Record<string, unknown>)[field];
    const candidates = decision.candidates as unknown[];
    expect(candidates).toHaveLength(2);
    expect(candidates.map(of('reason'))).toEqual(Array(2).fill('not_dedicated_to_workspace'));
    expect(candidates.map(of('routeId'))).toContain(METERED);
    // Nothing was held for a request without any source.
    expect(s.h.billing.authorized).toEqual([]);
  });

  it('keeps the margin a model policy asks for', async () => {
    await s.members({ a: {} });
    // The fake customer pays 1 per unit, and both sources cost at least that.
    await s.hybrid('BALANCED', { constraints: { minMarginBps: 1_000 } });
    expect(codeOf(await chat())).toBe('no_eligible_route');
    expect(s.capacity.reserves).toEqual([]);
    expect(s.h.billing.released).toHaveLength(1);
  });
});

describe('Test 9: dedicated capacity', () => {
  const own = { dedicatedWorkspaceId: 'ws_2' } as const;
  const clients = () => s.h.app.get(GatewayClientService);
  /** Workspace ws_1 is B, ws_2 is A, whose capacity it is. */
  async function expectOutOfReach(): Promise<void> {
    const api = await chat();
    expect(api.statusCode).toBe(503);
    expect(codeOf(api)).toBe('no_eligible_route');
    const studio = async () => {
      for await (const _event of clients().chat(
        {
          model: MODEL,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
          maxOutputTokens: 10,
          stream: true,
        } as never,
        sessionPrincipal,
        { funding: 'wallet', requestId: randomUUID() },
      ));
    };
    await expect(studio()).rejects.toMatchObject({ code: 'no_eligible_route' });
    const plan = await simulate();
    expect(plan.routable).toBe(false);
    expect(plan.candidates.every(({ eligible }) => !eligible)).toBe(true);
    expect(plan.distribution).toEqual([]);
  }

  it('is out of reach for another workspace by API, Studio, simulator and every strategy', async () => {
    await s.members({ a: own, b: { pool: { poolId: 'pool_2', ...own } } });
    for (const mode of [
      'SHARED_ONLY',
      'DEDICATED_WITH_SHARED_FALLBACK',
      'DEDICATED_ONLY',
    ] as const) {
      s.directory.profile = { dedicatedMode: mode };
      await expectOutOfReach();
    }
    s.directory.profile = {};
    for (const strategy of ROUTING_STRATEGIES) {
      await s.h.prisma.$executeRawUnsafe('TRUNCATE supply_routing_policies');
      await s.strategy('pool_1', strategy);
      expect((await chat()).statusCode).toBe(503);
    }
    expect(s.capacity.reserves).toEqual([]);
    expect(s.h.billing.authorized).toEqual([]);
  });

  it('is not a fallback for another workspace when its own source fails', async () => {
    await s.members({ a: own, b: { pool: { poolId: 'pool_2' } } });
    await s.control.faults({ accountId: 'b', serverError: 503 });
    expect((await chat()).statusCode).toBeGreaterThanOrEqual(500);
    expect(new Set(s.capacity.asked)).toEqual(new Set(['b']));
  });

  it('serves its own workspace first, and falls back only when the workspace says so', async () => {
    const mine = { dedicatedWorkspaceId: 'ws_1' };
    await metered(true);
    await s.members({
      own: { ...mine, pool: { poolId: 'pool_9', poolPriority: 900 } },
      shared: {},
    });
    s.directory.profile = { dedicatedMode: 'DEDICATED_WITH_SHARED_FALLBACK' };
    expect(await servedBy()).toBe('own');
    s.capacity.refuse.set('own', 'capacity');
    expect(await servedBy()).toBe('shared');
    s.directory.profile = { dedicatedMode: 'DEDICATED_ONLY' };
    expect(codeOf(await chat())).toBe('no_eligible_route');
    s.capacity.refuse.clear();
    expect(await servedBy()).toBe('own');
    // For every model, also one that has metered supply only.
    expect(codeOf(await s.h.chat({ model: 'muxai-demo-small' }))).toBe('no_eligible_route');
    s.directory.profile = { dedicatedMode: 'SHARED_ONLY' };
    expect(await servedBy()).toBe('shared');
  });
});

describe('a workspace whose profile cannot be read', () => {
  it('gets nothing, metered supply included: it may accept dedicated capacity only', async () => {
    s.directory.profileBroken = true;
    const small = () => s.h.chat({ model: 'muxai-demo-small' });
    expect(codeOf(await small())).toBe('no_eligible_route');
    expect(s.h.billing.authorized).toEqual([]);
    s.directory.profileBroken = false;
    expect((await small()).statusCode).toBe(200);
  });
});

describe('Test 10: failover', () => {
  it.each(ROUTING_STRATEGIES.filter((strategy) => strategy !== 'DEDICATED'))(
    '%s never goes round a restriction or a refused key',
    async (strategy) => {
      const agreements = { a: {}, b: {}, c: {}, d: {} };
      await s.members(agreements);
      await s.strategy('pool_1', strategy);
      for (const fault of [{ policyRestriction: true }, { authFailure: true }]) {
        s.directory.views.forEach((view) => (view.accountState = 'ACTIVE'));
        s.capacity.reserves = [];
        await s.control.faults(fault);
        expect((await chat()).statusCode).toBeGreaterThanOrEqual(500);
        expect(s.capacity.asked).toHaveLength(1);
      }
      s.directory.views.forEach((view) => (view.accountState = 'ACTIVE'));
      s.capacity.reserves = [];
      await s.control.faults({ serverError: 503 });
      expect((await chat()).statusCode).toBeGreaterThanOrEqual(500);
      // A passing fault may move on; the customer is charged at most once in any case.
      expect(new Set(s.capacity.asked).size).toBeGreaterThan(1);
      const states = s.h.billing.settled.map(({ outcome }) => outcome);
      expect(states).toEqual(['failed', 'failed', 'failed']);
    },
  );

  it('DEDICATED never goes round a restriction or a refused key either', async () => {
    const own = { dedicatedWorkspaceId: 'ws_1' };
    s.directory.profile = { dedicatedMode: 'DEDICATED_ONLY' };
    await s.members({ a: own, b: own, c: own });
    await s.strategy('pool_1', 'DEDICATED');
    for (const fault of [{ policyRestriction: true }, { authFailure: true }]) {
      s.directory.views.forEach((view) => (view.accountState = 'ACTIVE'));
      s.capacity.reserves = [];
      await s.control.faults(fault);
      expect((await chat()).statusCode).toBeGreaterThanOrEqual(500);
      expect(s.capacity.asked).toHaveLength(1);
    }
    s.directory.views.forEach((view) => (view.accountState = 'ACTIVE'));
    s.capacity.reserves = [];
    await s.control.faults({ serverError: 503 });
    expect((await chat()).statusCode).toBeGreaterThanOrEqual(500);
    expect(new Set(s.capacity.asked).size).toBeGreaterThan(1);
  });

  it('reads only the account in question again before an attempt', async () => {
    await s.members({ a: {}, b: {} });
    s.directory.asked = [];
    const account = await servedBy();
    expect(s.directory.asked).toEqual([undefined, [account]]);
  });

  it('does not use an account that an operator suspends between two attempts', async () => {
    await s.members({ a: {} });
    await s.control.faults({ accountId: 'a', serverError: 503 });
    const { settle } = s.capacity.port;
    s.capacity.port.settle = async (input) => {
      // During the back-off after the first attempt.
      s.directory.views[0]!.accountState = 'SUSPENDED';
      return settle!(input);
    };
    let res;
    try {
      res = await chat();
    } finally {
      s.capacity.port.settle = settle!;
    }
    expect(res.statusCode).toBeGreaterThanOrEqual(500);
    expect(s.capacity.reserves).toHaveLength(1);
    const { accounts } = await s.control.state();
    expect(accounts.reduce((sum, account) => sum + account.accepted, 0)).toBe(0);
    const decision = await s.h.prisma.supplyRoutingDecision.findFirstOrThrow();
    expect(decision).toMatchObject({ outcome: 'FAILED', attempts: 1, failovers: 0 });
    expect(decision.candidates).toMatchObject([
      { accountId: 'a', skipped: 'account_state' },
      { routeId: METERED, reason: 'disabled' },
    ]);
  });

  it.each([
    ['routing is switched off', () => (s.directory.views[0]!.routingEnabled = false)],
    ['the pool is paused', () => (s.directory.views[0]!.pool.poolStatus = 'PAUSED')],
    ['the member is switched off', () => (s.directory.views[0]!.pool.memberEnabled = false)],
    ['the term has ended', () => (s.directory.views[0]!.termEndsAt = new Date(0).toISOString())],
    ['the account is gone', () => (s.directory.views.length = 0)],
    ['the inventory cannot be read', () => (s.directory.broken = true)],
  ])('dispatches nothing when, after the selection, %s', async (_name, change) => {
    await s.members({ a: {} });
    const { authorize } = s.h.billing;
    s.h.billing.authorize = async function (input) {
      change();
      return authorize.call(this, input);
    };
    try {
      expect(codeOf(await chat())).toBe('no_eligible_route');
    } finally {
      s.h.billing.authorize = authorize;
    }
    expect(s.capacity.reserves).toEqual([]);
    expect(s.h.billing.released).toHaveLength(1);
  });
});

describe('moving a provider', () => {
  it('waits for whoever holds the provider, and then sees the credential that was stored', async () => {
    let stored!: () => void;
    const commit = new Promise<void>((resolve) => (stored = resolve));
    let locked!: () => void;
    const hasLock = new Promise<void>((resolve) => (locked = resolve));
    // As the inventory does it: the lock first, then the credential.
    const storing = s.h.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM gateway_providers WHERE id = ${SYNTHETIC_PROVIDER.id} FOR SHARE`;
      locked();
      await commit;
      s.directory.usage = { accounts: 1, credentials: 1 };
    });
    await hasLock;
    let done = false;
    const moving = s.h.app
      .inject({
        method: 'PATCH',
        url: `/api/admin/providers/${SYNTHETIC_PROVIDER.id}`,
        headers: { cookie: 'session=operator' },
        payload: { baseUrl: 'http://127.0.0.1:4119' },
      })
      .then((res) => {
        done = true;
        return res;
      });
    await waitFor(async () => {
      const [row] = await s.h.prisma.$queryRaw<{ waiting: number }[]>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      return (row?.waiting ?? 0) > 0;
    });
    expect(done).toBe(false);
    stored();
    await storing;
    const res = await moving;
    expect(res.statusCode).toBe(409);
    expect(codeOf(res)).toBe('PROVIDER_IN_USE_BY_SUPPLY');
    const provider = { where: { id: SYNTHETIC_PROVIDER.id } };
    const { baseUrl } = await s.h.prisma.gatewayProvider.findUniqueOrThrow(provider);
    expect(baseUrl).toBe(s.supplier.url);
  });
});
