// Order of the members of one pool. Pure: the caller supplies the cursor, a number that grows by one
// with every request on the same set of members.

export interface StrategyMember {
  /** Supply account. */
  id: string;
  /** Whole number, zero or more. Zero = only when nothing else is left. */
  weight: number;
  /** Lower number first. */
  priority: number;
}

/** The strategies that need no measurements. The others follow with the routing policies. */
export const BASIC_STRATEGIES = ['ROUND_ROBIN', 'WEIGHTED', 'PRIORITY'] as const;
export type BasicStrategy = (typeof BASIC_STRATEGIES)[number];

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

export function orderMembers<T extends StrategyMember>(
  strategy: BasicStrategy,
  members: readonly T[],
  cursor: number,
): T[] {
  switch (strategy) {
    case 'ROUND_ROBIN':
      return roundRobin(members, cursor);
    case 'WEIGHTED':
      return weighted(members, cursor);
    case 'PRIORITY':
      return byPriority(members);
  }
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
