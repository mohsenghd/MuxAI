// Orders eligible routes by weighted cost, reliability, latency and remaining capacity. Costs are
// compared as integers; the resulting scores only rank routes and never become an amount.
import type { UnitPrices, UsageEstimate } from '@muxai/contracts';
import { EMPTY_SNAPSHOT } from './route-state.ts';
import type { RouteSnapshot } from './route-state.ts';
import type { RouteCandidate } from './router.ts';

export interface RoutingWeights {
  costWeight: number;
  reliabilityWeight: number;
  latencyWeight: number;
  capacityWeight: number;
  /** Routes within this many points (0-100) of the best are considered equal. */
  balanceTolerance: number;
}

export const DEFAULT_ROUTING_WEIGHTS: RoutingWeights = {
  costWeight: 40,
  reliabilityWeight: 35,
  latencyWeight: 15,
  capacityWeight: 10,
  balanceTolerance: 5,
};

export interface RankOptions {
  weights: RoutingWeights;
  snapshots: ReadonlyMap<string, RouteSnapshot>;
  /** Expected token mix of the request; decides how input and output costs are blended. */
  estimate: UsageEstimate;
  /** 0 <= value < 1. Injectable for tests. */
  random?: () => number;
}

/** Virtual successes added to every route, so that a single early failure is not a 100 % error rate. */
const PRIOR_SAMPLES = 4;

/** Comparable figure, scaled by 1,000,000. Seconds are rounded up. */
export function expectedCost(costs: UnitPrices, estimate: UsageEstimate): bigint {
  const units =
    (costs.perRequest ?? 0n) +
    (costs.perImage ?? 0n) * BigInt(estimate.images ?? 0) +
    (costs.perAudioSecond ?? 0n) * BigInt(Math.ceil(estimate.audioSeconds ?? 0)) +
    (costs.perVideoSecond ?? 0n) * BigInt(Math.ceil(estimate.videoSeconds ?? 0));
  return (
    costs.input * BigInt(estimate.inputTokens) +
    costs.output * BigInt(estimate.maxOutputTokens) +
    units * 1_000_000n
  );
}

/** 0 (best) to 100 (worst) for each route. */
export function scoreRoutes(
  routes: readonly RouteCandidate[],
  options: RankOptions,
): Map<string, number> {
  const { weights, snapshots, estimate } = options;
  const blended = routes.map((route) =>
    route.landedUnitCosts ? expectedCost(route.landedUnitCosts, estimate) : null,
  );
  const dearest = blended.reduce<bigint>(
    (max, cost) => (cost !== null && cost > max ? cost : max),
    0n,
  );
  const states = routes.map((route) => snapshots.get(route.routeId) ?? EMPTY_SNAPSHOT);
  const known = states.flatMap((state) => (state.latencyMs === null ? [] : [state.latencyMs]));
  const slowest = Math.max(1, ...known);
  const typical = known.length > 0 ? known.reduce((a, b) => a + b, 0) / known.length : 0;
  const totalWeight =
    weights.costWeight +
      weights.reliabilityWeight +
      weights.latencyWeight +
      weights.capacityWeight || 1;

  return new Map(
    routes.map((route, i) => {
      const cost = blended[i] ?? null;
      const state = states[i] ?? EMPTY_SNAPSHOT;
      // An unknown cost ranks as the dearest.
      const costPart =
        cost === null ? 1 : dearest === 0n ? 0 : Number((cost * 10_000n) / dearest) / 10_000;
      const errorPart = state.failures / (state.samples + PRIOR_SAMPLES);
      const latencyPart = (state.latencyMs ?? typical) / slowest;
      const loadPart = route.maxConcurrency
        ? Math.min(1, state.inFlight / route.maxConcurrency)
        : 0;
      const score =
        weights.costWeight * costPart +
        weights.reliabilityWeight * errorPart +
        weights.latencyWeight * latencyPart +
        weights.capacityWeight * loadPart;
      return [route.routeId, (score * 100) / totalWeight];
    }),
  );
}

/**
 * Best route first. Routes within the tolerance of the best remaining score form a group ordered
 * by priority; equal priorities are shuffled, which balances load between equivalent suppliers.
 */
export function rankRoutes(
  routes: readonly RouteCandidate[],
  options: RankOptions,
): RouteCandidate[] {
  const random = options.random ?? Math.random;
  const scores = scoreRoutes(routes, options);
  const score = (route: RouteCandidate): number => scores.get(route.routeId) ?? 100;
  const remaining = [...routes].sort((a, b) => score(a) - score(b));
  const ranked: RouteCandidate[] = [];
  while (remaining.length > 0) {
    const limit = score(remaining[0] as RouteCandidate) + options.weights.balanceTolerance;
    const size = remaining.findIndex((route) => score(route) > limit);
    const group = remaining.splice(0, size === -1 ? remaining.length : size);
    const order = new Map(group.map((route) => [route.routeId, random()]));
    group.sort(
      (a, b) =>
        a.priority - b.priority || (order.get(a.routeId) ?? 0) - (order.get(b.routeId) ?? 0),
    );
    ranked.push(...group);
  }
  return ranked;
}
