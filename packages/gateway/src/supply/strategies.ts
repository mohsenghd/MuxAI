// Order of the members of one pool. Pure: the caller supplies the cursor, a number that grows by one
// with every request on the same set of members.

import type { RoutingStrategy } from '@muxai/contracts';

export interface StrategyMember {
  /** Supply account. */
  id: string;
  /** Whole number, zero or more. Zero = standby in every strategy: see `orderMembers`. */
  weight: number;
  /** Lower number first. */
  priority: number;
  /** What the measuring strategies compare; absent = nothing is known. */
  facts?: MemberFacts;
}

/** `null` = unknown, never zero. */
export interface MemberFacts {
  /** Used share of the tightest quota window, 0 to 10,000. */
  utilizationBps: number | null;
  /** How many requests like this one the tightest window still has room for. */
  remainingRequests: number | null;
  /** Serves on beyond a used-up bundle, at the seller's metered rate. */
  overflows?: boolean;
  /** Share of the tightest window that one request like this one takes, in basis points. */
  requestBps: number;
  inFlight: number;
  /** Predicted cost of the request at the planning rate plus fees; comparable, not an amount. */
  cost: bigint | null;
  latencyMs: number | null;
  samples: number;
  failures: number;
  /** Epoch ms. */
  termEndsAt: number | null;
  /** Reserved for the requesting workspace. */
  dedicated: boolean;
}

export const NO_FACTS: MemberFacts = {
  utilizationBps: null,
  remainingRequests: null,
  requestBps: 0,
  inFlight: 0,
  cost: null,
  latencyMs: null,
  samples: 0,
  failures: 0,
  termEndsAt: null,
  dedicated: false,
};

export interface CompositeWeights {
  capacity: number;
  cost: number;
  reliability: number;
  latency: number;
  expiry: number;
}
export const DEFAULT_COMPOSITE_WEIGHTS: CompositeWeights = {
  capacity: 30,
  cost: 25,
  reliability: 20,
  latency: 15,
  expiry: 10,
};
/** Points (0 to 100) within which sources count as equal. */
export const DEFAULT_TOLERANCE = 5;

export interface StrategyOptions {
  /** Grows by one with every request on the same set of members. */
  cursor: number;
  now: number;
  weights?: CompositeWeights;
  tolerance?: number;
}

/** 0 (best) to 1 (worst) per criterion, and the weighted total from 0 to 100. */
export interface CompositeScore extends CompositeWeights {
  total: number;
}

const byId = (a: StrategyMember, b: StrategyMember): number =>
  a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
const remainder = (value: number, size: number): number => ((value % size) + size) % size;

/** The first member moves on by one with every request; failover continues around the circle. */
export function roundRobin<T extends StrategyMember>(members: readonly T[], cursor: number): T[] {
  if (members.length === 0) return [];
  const sorted = [...members].sort(byId);
  const start = remainder(cursor, sorted.length);
  return [...sorted.slice(start), ...sorted.slice(0, start)];
}

/** Member priority, then the heavier weight. */
export function byPriority<T extends StrategyMember>(members: readonly T[]): T[] {
  return [...members].sort((a, b) => a.priority - b.priority || b.weight - a.weight || byId(a, b));
}

/**
 * Smooth weighted round robin. The sequence repeats after (sum of weights ÷ their common divisor)
 * requests and contains every member exactly in proportion, evenly interleaved. Failover goes to
 * the heaviest remaining member.
 */
export function weighted<T extends StrategyMember>(members: readonly T[], cursor: number): T[] {
  const sorted = [...members].sort(byId);
  const heavy = sorted.filter((member) => member.weight > 0);
  if (heavy.length === 0) return roundRobin(sorted, cursor);
  const sequence = smoothSequence(heavy.map((member) => member.weight));
  const first = heavy[sequence[remainder(cursor, sequence.length)] ?? 0] as T;
  const rest = sorted
    .filter((member) => member !== first)
    .sort((a, b) => b.weight - a.weight || byId(a, b));
  return [first, ...rest];
}

/**
 * Every strategy is a pure function of the members and the cursor. Members that are equal by the
 * strategy's own measure take turns. DEDICATED keeps only the workspace's own members.
 *
 * A member of weight zero is not switched off, it stands by: every other member goes first, whatever
 * the strategy measures, so it serves only what all of them refused. Members that all have weight
 * zero are ordered like any others.
 */
export function orderMembers<T extends StrategyMember>(
  strategy: RoutingStrategy,
  members: readonly T[],
  options: StrategyOptions,
): T[] {
  const [active, standby] = splitStandby(members);
  return [
    ...orderEqualRank(strategy, active, options),
    ...orderEqualRank(strategy, standby, options),
  ];
}

export function splitStandby<T extends StrategyMember>(
  members: readonly T[],
): [active: readonly T[], standby: readonly T[]] {
  const active = members.filter(({ weight }) => weight > 0);
  if (active.length === 0 || active.length === members.length) return [members, []];
  return [active, members.filter(({ weight }) => weight === 0)];
}

function orderEqualRank<T extends StrategyMember>(
  strategy: RoutingStrategy,
  members: readonly T[],
  options: StrategyOptions,
): T[] {
  const { cursor } = options;
  const facts = (member: T): MemberFacts => member.facts ?? NO_FACTS;
  const by = (measure: (member: T) => number | bigint): T[] => ranked(members, cursor, measure);
  switch (strategy) {
    case 'ROUND_ROBIN':
      return withFairTail(members, cursor);
    case 'WEIGHTED':
      return weightedWithFairTail(members, cursor);
    case 'PRIORITY':
      return byPriority(members);
    case 'LEAST_UTILIZATION':
      return by((member) => facts(member).utilizationBps ?? Infinity);
    case 'LEAST_ACTIVE':
      return by((member) => facts(member).inFlight);
    case 'LOWEST_EFFECTIVE_COST':
      return by((member) => facts(member).cost ?? Infinity);
    case 'LOWEST_LATENCY':
      // One that was not measured yet goes first: otherwise it never would be.
      return by((member) => facts(member).latencyMs ?? 0);
    case 'HIGHEST_RELIABILITY':
      return by((member) => failureShare(facts(member)));
    case 'CAPACITY_AWARE':
      // Paid capacity that is left goes before use that costs extra: a used-up bundle has 0 left.
      return by((member) => -(facts(member).remainingRequests ?? -1));
    case 'EXPIRY_AWARE':
      return by((member) => facts(member).termEndsAt ?? Infinity);
    case 'DEDICATED':
      return withFairTail(
        members.filter((member) => facts(member).dedicated),
        cursor,
      );
    case 'SMART_COMPOSITE':
      return byComposite(members, options);
  }
}

/** Virtual successes, so that a single early failure is not an error rate of 100 %. */
const PRIOR_SAMPLES = 4;
export const failureShare = ({
  samples,
  failures,
}: Pick<MemberFacts, 'samples' | 'failures'>): number => failures / (samples + PRIOR_SAMPLES);

/** Smallest measure first; equal ones rotate with the cursor. */
function ranked<T extends StrategyMember>(
  members: readonly T[],
  cursor: number,
  measure: (member: T) => number | bigint,
): T[] {
  return roundRobin(members, cursor)
    .map((member) => ({ member, value: measure(member) }))
    .sort((a, b) => (a.value < b.value ? -1 : a.value > b.value ? 1 : 0))
    .map(({ member }) => member);
}

/**
 * Round robin whose second choice rotates too. When a member refuses, its turns are shared by all
 * the others instead of always going to its neighbour.
 */
function withFairTail<T extends StrategyMember>(members: readonly T[], cursor: number): T[] {
  const [first, ...rest] = roundRobin(members, cursor);
  if (!first) return [];
  const own = rest.findIndex((member) => byId(member, first) < 0);
  const sorted = own === -1 ? rest : [...rest.slice(own), ...rest.slice(0, own)];
  // Where the plain circle would go on, moved by one each time the circle has come round.
  const next = own === -1 ? 0 : sorted.length - own;
  return [first, ...rotated(sorted, next + Math.floor(cursor / members.length))];
}

const rotated = <T>(items: readonly T[], by: number): T[] => {
  if (items.length === 0) return [];
  const start = remainder(by, items.length);
  return [...items.slice(start), ...items.slice(0, start)];
};

/** The turns of a member that refuses are shared by the others in proportion to their weights. */
function weightedWithFairTail<T extends StrategyMember>(
  members: readonly T[],
  cursor: number,
): T[] {
  const [first] = weighted(members, cursor);
  if (!first) return [];
  const heavy = [...members].sort(byId).filter((member) => member.weight > 0);
  if (heavy.length === 0) return withFairTail(members, cursor);
  const sequence = smoothSequence(heavy.map((member) => member.weight));
  const position = remainder(cursor, sequence.length);
  const index = heavy.indexOf(first);
  const inPeriod = sequence.filter((i) => i === index).length;
  const before = sequence.slice(0, position).filter((i) => i === index).length;
  // How often it was this member's turn so far: a cursor of its own for the others.
  const turns = Math.floor(cursor / sequence.length) * inPeriod + before;
  return [
    first,
    ...weighted(
      members.filter((member) => member !== first),
      turns,
    ),
  ];
}

export function compositeScores(
  members: readonly StrategyMember[],
  { now, weights = DEFAULT_COMPOSITE_WEIGHTS }: Pick<StrategyOptions, 'now' | 'weights'>,
): Map<string, CompositeScore> {
  const all = members.map((member) => member.facts ?? NO_FACTS);
  const dearest = all.reduce((max, { cost }) => (cost !== null && cost > max ? cost : max), 0n);
  const latencies = all.flatMap(({ latencyMs }) => (latencyMs === null ? [] : [latencyMs]));
  const slowest = Math.max(1, ...latencies);
  const typical = latencies.reduce((sum, value) => sum + value, 0) / (latencies.length || 1);
  const left = ({ termEndsAt }: MemberFacts): number => Math.max(0, (termEndsAt ?? now) - now);
  const longest = Math.max(1, ...all.map(left));
  const sum =
    weights.capacity + weights.cost + weights.reliability + weights.latency + weights.expiry || 1;
  return new Map(
    members.map((member, i) => {
      const facts = all[i] ?? NO_FACTS;
      const parts: CompositeWeights = {
        // What is unknown counts as used up, and as the dearest.
        capacity: Math.min(1, (facts.utilizationBps ?? 10_000) / 10_000),
        cost:
          facts.cost === null
            ? 1
            : dearest === 0n
              ? 0
              : Number((facts.cost * 10_000n) / dearest) / 10_000,
        reliability: failureShare(facts),
        latency: (facts.latencyMs ?? typical) / slowest,
        // Paid capacity that ends soon is lost unless it is used first.
        expiry: facts.termEndsAt === null ? 1 : left(facts) / longest,
      };
      const total =
        weights.capacity * parts.capacity +
        weights.cost * parts.cost +
        weights.reliability * parts.reliability +
        weights.latency * parts.latency +
        weights.expiry * parts.expiry;
      return [member.id, { ...parts, total: (total * 100) / sum }];
    }),
  );
}

/**
 * Sources within the tolerance of the best remaining one form a group and take turns in it, so a
 * small change of a measurement does not move all the traffic from one source to another.
 */
function byComposite<T extends StrategyMember>(
  members: readonly T[],
  options: StrategyOptions,
): T[] {
  const scores = compositeScores(members, options);
  const score = (member: T): number => scores.get(member.id)?.total ?? 100;
  const remaining = [...members].sort((a, b) => score(a) - score(b) || byId(a, b));
  const ordered: T[] = [];
  while (remaining[0]) {
    const limit = score(remaining[0]) + (options.tolerance ?? DEFAULT_TOLERANCE);
    const size = remaining.findIndex((member) => score(member) > limit);
    const group = remaining.splice(0, size === -1 ? remaining.length : size);
    ordered.push(...withFairTail(group, options.cursor));
  }
  return ordered;
}

/** Longest sequence that is computed exactly; larger weights are scaled down to about this sum. */
const MAX_PERIOD = 10_000;
const CACHE_SIZE = 200;
const cache = new Map<string, readonly number[]>();

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

/** Positions in `weights`, one per request, over a whole period. */
function smoothSequence(weights: readonly number[]): readonly number[] {
  const key = weights.join(',');
  const known = cache.get(key);
  if (known) return known;

  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const divisor = weights.reduce(gcd);
  const scaled =
    total / divisor <= MAX_PERIOD
      ? weights.map((weight) => weight / divisor)
      : weights.map((weight) => Math.max(1, Math.round((weight * MAX_PERIOD) / total)));
  const period = scaled.reduce((sum, weight) => sum + weight, 0);
  const current = scaled.map(() => 0);
  const sequence: number[] = [];
  for (let step = 0; step < period; step += 1) {
    let best = 0;
    for (let i = 0; i < scaled.length; i += 1) {
      current[i] = (current[i] ?? 0) + (scaled[i] ?? 0);
      if ((current[i] ?? 0) > (current[best] ?? 0)) best = i;
    }
    current[best] = (current[best] ?? 0) - period;
    sequence.push(best);
  }
  if (cache.size >= CACHE_SIZE) cache.delete(cache.keys().next().value ?? '');
  cache.set(key, sequence);
  return sequence;
}
