// Between the supply types of one model: which comes first, and which limits a source must keep.
// Pure. Eligibility is decided before; nothing here makes a refused source usable.
import type { HybridPolicy, UnitPrices } from '@muxai/contracts';
import type { RouteCandidate, RouteRejection } from '../router.ts';
import { marginUnitCosts, UNIT_KEYS } from '../router.ts';
import { compositeScores, failureShare, NO_FACTS } from './strategies.ts';
import type { CompositeWeights, MemberFacts } from './strategies.ts';

export const DEFAULT_HYBRID_POLICY: HybridPolicy = 'SUBSCRIPTION_PREFERRED';

export interface HybridSource<R extends RouteCandidate = RouteCandidate> {
  route: R;
  facts: MemberFacts;
  /** Weight zero beside others in its pool: no measure moves it ahead of them. */
  standby?: boolean;
}

export interface HybridOptions {
  now: number;
  weights?: CompositeWeights;
  /** Points within which BALANCED keeps the order it was given. */
  tolerance?: number;
  /** false = the type that is not preferred is never used. Only for the two `*_PREFERRED`. */
  allowFallback?: boolean;
  /** The workspace's own capacity stays in front of everything shared. */
  dedicatedFirst?: boolean;
}

const isCapacity = ({ route }: HybridSource): boolean =>
  route.source?.costBasis === 'FIXED_CAPACITY';

/**
 * `capacity` and `metered` come in the order of their own strategy. That order is kept wherever the
 * policy sees two sources as equal.
 */
export function orderHybrid<R extends RouteCandidate>(
  policy: HybridPolicy,
  capacity: readonly HybridSource<R>[],
  metered: readonly HybridSource<R>[],
  options: HybridOptions,
): HybridSource<R>[] {
  const fallback = options.allowFallback ?? true;
  if (policy === 'API_PREFERRED') return [...metered, ...(fallback ? capacity : [])];
  if (policy === 'SUBSCRIPTION_PREFERRED') return [...capacity, ...(fallback ? metered : [])];
  if (policy === 'DEDICATED_ONLY') return capacity.filter(({ facts }) => facts.dedicated);

  const all = [...capacity, ...metered];
  const own = options.dedicatedFirst ? all.filter(({ facts }) => facts.dedicated) : [];
  const shared = all.filter((source) => !own.includes(source) && !source.standby);
  const last = all.filter((source) => !own.includes(source) && source.standby);
  switch (policy) {
    case 'LOWEST_PREDICTED_COST':
      return [...own, ...sortBy(shared, ({ facts }) => facts.cost ?? Infinity), ...last];
    case 'HIGHEST_RELIABILITY':
      return [...own, ...sortBy(shared, ({ facts }) => failureShare(facts)), ...last];
    case 'BALANCED':
      return [...own, ...balanced(shared, options), ...last];
  }
}

function sortBy<T>(items: readonly T[], measure: (item: T) => number | bigint): T[] {
  return items
    .map((item) => ({ item, value: measure(item) }))
    .sort((a, b) => (a.value < b.value ? -1 : a.value > b.value ? 1 : 0))
    .map(({ item }) => item);
}

function balanced<R extends RouteCandidate>(
  sources: readonly HybridSource<R>[],
  { now, weights, tolerance = 5 }: HybridOptions,
): HybridSource<R>[] {
  const scores = compositeScores(
    sources.map(({ facts }, i) => ({ id: String(i), weight: 1, priority: 0, facts })),
    { now, ...(weights ? { weights } : {}) },
  );
  const total = (i: number): number => scores.get(String(i))?.total ?? 100;
  const remaining = sources.map((_, i) => i).sort((a, b) => total(a) - total(b) || a - b);
  const ordered: number[] = [];
  while (remaining[0] !== undefined) {
    const limit = total(remaining[0]) + tolerance;
    const size = remaining.findIndex((i) => total(i) > limit);
    const group = remaining.splice(0, size === -1 ? remaining.length : size);
    // The given order: capacity before metered, each by its own strategy.
    ordered.push(...group.sort((a, b) => a - b));
  }
  return ordered.flatMap((i) => sources[i] ?? []);
}

export interface RoutingConstraints {
  /** Share of the customer's price that must remain, on top of the platform's own margin guard. */
  minMarginBps?: number | null;
  /** Percent of recent attempts, once there are enough to judge. */
  maxErrorRatePct?: number | null;
  maxLatencyMs?: number | null;
  /** Share of every quota window that the pool leaves unused. Capacity sources only. */
  capacityReserveBps?: number | null;
}

/** Fewer recent attempts than this say nothing about a source's error rate. */
export const MIN_SAMPLES = 10;

/** `unitPrices`: what the customer pays; `null` = not known yet, then the margin is not checked. */
export function constraintRejection(
  source: HybridSource,
  constraints: RoutingConstraints,
  unitPrices: UnitPrices | null,
): Extract<RouteRejection, 'margin' | 'cost_unknown' | 'unhealthy' | 'capacity'> | null {
  const facts = source.facts ?? NO_FACTS;
  const { minMarginBps, maxErrorRatePct, maxLatencyMs, capacityReserveBps } = constraints;
  if (minMarginBps && unitPrices) {
    const costs = marginUnitCosts(source.route);
    if (!costs) return 'cost_unknown';
    const keeps = UNIT_KEYS.every(
      (key) =>
        (costs[key] ?? 0n) * 10_000n <= (unitPrices[key] ?? 0n) * BigInt(10_000 - minMarginBps),
    );
    if (!keeps) return 'margin';
  }
  if (
    maxErrorRatePct !== null &&
    maxErrorRatePct !== undefined &&
    facts.samples >= MIN_SAMPLES &&
    facts.failures * 100 > facts.samples * maxErrorRatePct
  ) {
    return 'unhealthy';
  }
  if (maxLatencyMs && facts.latencyMs !== null && facts.latencyMs > maxLatencyMs)
    return 'unhealthy';
  if (capacityReserveBps && isCapacity(source)) {
    // A reserve that cannot be measured is not known to be kept.
    const used = facts.utilizationBps;
    if (used === null || used + facts.requestBps > 10_000 - capacityReserveBps) return 'capacity';
  }
  return null;
}
