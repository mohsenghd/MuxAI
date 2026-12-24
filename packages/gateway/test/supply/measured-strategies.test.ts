import { describe, expect, it } from 'vitest';
import { ROUTING_STRATEGIES } from '@muxai/contracts';
import {
  compositeScores,
  groupByPool,
  NO_FACTS,
  orderMembers,
  orderPool,
  predictDistribution,
  type MemberFacts,
  type StrategyMember,
} from '../../src/index.ts';
import { source } from './fixtures.ts';

const NOW = 1_000_000;
const member = (id: string, facts: Partial<MemberFacts> = {}, weight = 1): StrategyMember => ({
  id,
  weight,
  priority: 100,
  facts: { ...NO_FACTS, ...facts },
});
const order = (
  strategy: (typeof ROUTING_STRATEGIES)[number],
  members: StrategyMember[],
  cursor = 0,
  extra: object = {},
) => orderMembers(strategy, members, { cursor, now: NOW, ...extra }).map((m) => m.id);
const tally = (ids: (string | undefined)[]) =>
  ids.reduce<Record<string, number>>(
    (sum, id) => (id ? { ...sum, [id]: (sum[id] ?? 0) + 1 } : sum),
    {},
  );

describe('measuring strategies', () => {
  it.each([
    ['LEAST_UTILIZATION', { utilizationBps: 100 }, { utilizationBps: 9_000 }, {}],
    ['LEAST_ACTIVE', { inFlight: 0 }, { inFlight: 2 }, { inFlight: 9 }],
    ['LOWEST_EFFECTIVE_COST', { cost: 10n }, { cost: 10n ** 20n }, {}],
    ['LOWEST_LATENCY', { latencyMs: 10 }, { latencyMs: 20 }, { latencyMs: 30 }],
    [
      'HIGHEST_RELIABILITY',
      { samples: 100, failures: 0 },
      { samples: 100, failures: 5 },
      { samples: 10, failures: 5 },
    ],
    ['CAPACITY_AWARE', { remainingRequests: 900 }, { remainingRequests: 5 }, {}],
    ['EXPIRY_AWARE', { termEndsAt: NOW + 1 }, { termEndsAt: NOW + 2 }, {}],
  ] as const)('%s prefers the best and puts the unknown last', (strategy, best, middle, worst) => {
    const members = [member('a', worst), member('b', middle), member('c', best)];
    for (const cursor of [0, 1, 2, 77])
      expect(order(strategy, members, cursor)).toEqual(['c', 'b', 'a']);
  });

  it('tries a source without a measured latency first, so that it gets one', () => {
    expect(order('LOWEST_LATENCY', [member('a', { latencyMs: 5 }), member('b')])).toEqual([
      'b',
      'a',
    ]);
  });

  it('DEDICATED leaves out every source that is not the workspace’s own', () => {
    const members = [member('a'), member('b', { dedicated: true }), member('c')];
    expect(order('DEDICATED', members)).toEqual(['b']);
    expect(order('DEDICATED', [member('a')])).toEqual([]);
  });

  it.each(ROUTING_STRATEGIES.filter((s) => s !== 'PRIORITY'))(
    '%s lets equal members take turns, evenly and repeatably',
    (strategy) => {
      const members = ['a', 'b', 'c', 'd'].map((id) => member(id, { dedicated: true }));
      const firsts = () => Array.from({ length: 40 }, (_, i) => order(strategy, members, i)[0]);
      expect(tally(firsts())).toEqual({ a: 10, b: 10, c: 10, d: 10 });
      expect(firsts()).toEqual(firsts());
    },
  );

  it.each(ROUTING_STRATEGIES)('%s keeps a member of weight zero standing by', (strategy) => {
    const best = { utilizationBps: 0, remainingRequests: 999, cost: 0n, latencyMs: 1, samples: 99 };
    const facts = { utilizationBps: 9_000, remainingRequests: 1, cost: 9n, latencyMs: 9 };
    const standby = {
      ...member('a', { ...best, termEndsAt: NOW, dedicated: true }, 0),
      priority: 0,
    };
    const others = ['b', 'c'].map((id) => member(id, { ...facts, dedicated: true }));
    for (let cursor = 0; cursor < 12; cursor += 1) {
      const all = order(strategy, [standby, ...others], cursor);
      // Behind the others, and still there for what they refuse.
      expect(all).toHaveLength(3);
      expect(all.at(-1)).toBe('a');
    }
    // Nobody to stand by for.
    expect(order(strategy, [standby])).toEqual(['a']);
  });

  it('predicts the use beyond a bundle after everything that is prepaid', () => {
    const members = [
      member('hybrid', { remainingRequests: 0, utilizationBps: 10_000, overflows: true }),
      member('bundle', { remainingRequests: 3, utilizationBps: 0, requestBps: 1 }),
      member('empty', { remainingRequests: 0, utilizationBps: 10_000 }),
    ];
    const { counts, refused } = predictDistribution(
      members,
      'CAPACITY_AWARE',
      { cursor: 0, now: NOW },
      10,
    );
    expect(Object.fromEntries(counts)).toEqual({ hybrid: 7, bundle: 3, empty: 0 });
    expect(refused).toBe(0);
  });

  it.each(ROUTING_STRATEGIES)('%s accepts an empty pool and members without facts', (strategy) => {
    expect(order(strategy, [])).toEqual([]);
    const bare = [{ id: 'a', weight: 1, priority: 1 }];
    expect(orderMembers(strategy, bare, { cursor: 3, now: NOW })).toHaveLength(
      strategy === 'DEDICATED' ? 0 : 1,
    );
  });
});

describe('a member that refuses', () => {
  const servedBy = (ids: string[]) => ids.find((id) => id !== 'a');

  it('passes its round-robin turns to all the others alike', () => {
    const members = ['a', 'b', 'c', 'd'].map((id) => member(id));
    const served = Array.from({ length: 1_200 }, (_, i) =>
      servedBy(order('ROUND_ROBIN', members, i)),
    );
    expect(tally(served)).toEqual({ b: 400, c: 400, d: 400 });
  });

  it('passes its weighted turns on in proportion to the weights', () => {
    const members = [member('a', {}, 50), member('b', {}, 30), member('c', {}, 20)];
    const served = Array.from({ length: 1_000 }, (_, i) => servedBy(order('WEIGHTED', members, i)));
    expect(tally(served)).toEqual({ b: 600, c: 400 });
  });
});

describe('smart composite', () => {
  const good: Partial<MemberFacts> = {
    utilizationBps: 1_000,
    cost: 10n,
    samples: 50,
    latencyMs: 100,
    termEndsAt: NOW + 1_000,
  };

  it('scores each criterion between 0 and 1 and explains the total', () => {
    const scores = compositeScores([member('a', good), member('b', { ...good, cost: 40n })], {
      now: NOW,
    });
    expect(scores.get('a')).toEqual({
      capacity: 0.1,
      cost: 0.25,
      reliability: 0,
      latency: 1,
      expiry: 1,
      total: 30 * 0.1 + 25 * 0.25 + 15 + 10,
    });
    expect(scores.get('b')?.cost).toBe(1);
  });

  it('takes turns inside the tolerance and does not flap when a value moves a little', () => {
    const other = (utilizationBps: number) => member('b', { ...good, utilizationBps });
    const firsts = (b: StrategyMember) =>
      Array.from({ length: 10 }, (_, i) => order('SMART_COMPOSITE', [member('a', good), b], i)[0]);
    expect(firsts(other(1_100))).toEqual(firsts(other(900)));
    expect(tally(firsts(other(1_100)))).toEqual({ a: 5, b: 5 });
    expect(tally(firsts(other(9_000)))).toEqual({ a: 10 });
  });

  it('follows the configured weights and tolerance', () => {
    const cheap = member('cheap', { ...good, cost: 1n, latencyMs: 1_000 });
    const fast = member('fast', { ...good, cost: 100n, latencyMs: 10 });
    const only = (key: string) => ({
      weights: { capacity: 0, cost: 0, reliability: 0, latency: 0, expiry: 0, [key]: 1 },
      tolerance: 0,
    });
    for (const cursor of [0, 1]) {
      expect(order('SMART_COMPOSITE', [cheap, fast], cursor, only('cost'))[0]).toBe('cheap');
      expect(order('SMART_COMPOSITE', [cheap, fast], cursor, only('latency'))[0]).toBe('fast');
    }
  });

  it('counts what is unknown as used up and dearest', () => {
    expect(order('SMART_COMPOSITE', [member('a'), member('b', good)])[0]).toBe('b');
  });
});

describe('prediction', () => {
  it('follows the strategy and lets a full member drop out', () => {
    const full = { utilizationBps: 9_000, remainingRequests: 2, requestBps: 500 };
    const free = { utilizationBps: 0, remainingRequests: 100, requestBps: 100 };
    const members = [member('a', full), member('b', free)];
    const run = (strategy: 'ROUND_ROBIN' | 'LEAST_UTILIZATION', requests = 20) => {
      const { counts, refused } = predictDistribution(
        members,
        strategy,
        { cursor: 0, now: NOW },
        requests,
      );
      return { ...Object.fromEntries(counts), refused };
    };
    expect(run('ROUND_ROBIN')).toEqual({ a: 2, b: 18, refused: 0 });
    expect(run('LEAST_UTILIZATION')).toEqual({ a: 0, b: 20, refused: 0 });
    expect(run('ROUND_ROBIN', 110)).toEqual({ a: 2, b: 100, refused: 8 });
    expect(members[0]?.facts).toMatchObject(full);
  });
});

it('orders a pool by what was measured on its routes', () => {
  const routes = [source('a'), source('b')];
  const [pool] = groupByPool(routes, 'ws_1', (route) => ({
    ...NO_FACTS,
    inFlight: route.source?.accountId === 'a' ? 3 : 0,
  }));
  const ordered = orderPool(pool!, 'LEAST_ACTIVE', { cursor: 0, now: NOW });
  expect(ordered.map((r) => r.source?.accountId)).toEqual(['b', 'a']);
});
