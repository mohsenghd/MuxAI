import { describe, expect, it } from 'vitest';
import { DEFAULT_ROUTING_WEIGHTS, EMPTY_SNAPSHOT, rankRoutes, scoreRoutes } from '../src/index.ts';
import type { RankOptions, RouteCandidate, RouteSnapshot } from '../src/index.ts';
import { COSTS, route } from './helpers.ts';

const options = (
  snapshots: Record<string, Partial<RouteSnapshot>> = {},
  extra: Partial<RankOptions> = {},
): RankOptions => ({
  weights: DEFAULT_ROUTING_WEIGHTS,
  snapshots: new Map(Object.entries(snapshots).map(([id, s]) => [id, { ...EMPTY_SNAPSHOT, ...s }])),
  estimate: { inputTokens: 1_000, maxOutputTokens: 1_000 },
  random: () => 0.5,
  ...extra,
});
const ids = (routes: RouteCandidate[]) => routes.map((r) => r.routeId);
const cheap = { ...COSTS, input: 50n, output: 200n };

describe('ranking', () => {
  it('prefers the cheaper route, whatever the priority', () => {
    expect(
      ids(
        rankRoutes(
          [route('a', { priority: 1 }), route('b', { landedUnitCosts: cheap })],
          options(),
        ),
      ),
    ).toEqual(['b', 'a']);
  });

  it('blends costs by the expected token mix', () => {
    const inputHeavy = route('in', { landedUnitCosts: { ...COSTS, input: 10n, output: 900n } });
    const outputHeavy = route('out', { landedUnitCosts: { ...COSTS, input: 300n, output: 100n } });
    const rank = (inputTokens: number, maxOutputTokens: number) =>
      ids(
        rankRoutes(
          [inputHeavy, outputHeavy],
          options({}, { estimate: { inputTokens, maxOutputTokens } }),
        ),
      );
    expect(rank(100_000, 100)[0]).toBe('in');
    expect(rank(100, 100_000)[0]).toBe('out');
  });

  it('demotes unreliable, slow and busy routes', () => {
    const pair = [route('a', { maxConcurrency: 10 }), route('b', { maxConcurrency: 10 })];
    const first = (snapshot: Partial<RouteSnapshot>, other: Partial<RouteSnapshot> = {}) =>
      ids(rankRoutes(pair, options({ a: snapshot, b: other })))[0];
    expect(first({ samples: 20, failures: 9 }, { samples: 20 })).toBe('b');
    expect(first({ latencyMs: 4_000 }, { latencyMs: 300 })).toBe('b');
    expect(first({ inFlight: 9 })).toBe('b');
  });

  it('uses priority between near-equal routes and spreads equal ones', () => {
    expect(
      ids(rankRoutes([route('a', { priority: 2 }), route('b', { priority: 1 })], options())),
    ).toEqual(['b', 'a']);
    const counts = { a: 0, b: 0 };
    for (let i = 0; i < 400; i += 1) {
      const [best] = rankRoutes([route('a'), route('b')], options({}, { random: Math.random }));
      counts[best?.routeId as 'a' | 'b'] += 1;
    }
    expect(Math.min(counts.a, counts.b)).toBeGreaterThan(120);
  });

  it('ranks an unknown cost as the dearest and tolerates zero weights', () => {
    const routes = [
      route('unknown', { landedUnitCosts: null }),
      route('known', { landedUnitCosts: cheap }),
      route('dear'),
    ];
    expect(ids(rankRoutes(routes, options()))[0]).toBe('known');
    const zero = {
      costWeight: 0,
      reliabilityWeight: 0,
      latencyWeight: 0,
      capacityWeight: 0,
      balanceTolerance: 0,
    };
    expect([...scoreRoutes(routes, options({}, { weights: zero })).values()]).toEqual([0, 0, 0]);
  });
});
