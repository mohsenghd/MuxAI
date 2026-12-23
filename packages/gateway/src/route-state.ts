// Shared per-route runtime state: circuit breaker, upstream rate-limit pauses, concurrency leases
// and rolling reliability. This file holds the contract, the thresholds and the per-process
// implementation; the API adds a Redis implementation with the same behaviour.

export const BREAKER = {
  /** Open after this many failures in a row... */
  consecutiveFailures: 5,
  /** ...or when at least `minimumSamples` recent attempts failed at `failureRatioPercent` or more. */
  minimumSamples: 20,
  failureRatioPercent: 50,
  /** Rolling window: this many one-minute buckets. */
  windowMinutes: 5,
  /** First cooldown; doubles with every failed probe, up to the maximum. */
  cooldownMs: 30_000,
  maxCooldownMs: 480_000,
  /** How long a half-open probe may stay undecided before another one is let through. */
  probeLeaseMs: 60_000,
} as const;

export type BreakerState = 'closed' | 'open' | 'half_open';

export interface RouteSnapshot {
  breaker: BreakerState;
  /** Epoch ms until which the breaker or an upstream rate limit pauses the route. */
  pausedUntil: number | null;
  /** Attempts and failures in the rolling window. */
  samples: number;
  failures: number;
  /** Smoothed time to first content. */
  latencyMs: number | null;
  inFlight: number;
}

export const EMPTY_SNAPSHOT: RouteSnapshot = {
  breaker: 'closed',
  pausedUntil: null,
  samples: 0,
  failures: 0,
  latencyMs: null,
  inFlight: 0,
};

export interface RouteLease {
  routeId: string;
  leaseId: string;
  maxConcurrency: number | null;
  /** Upper bound of the attempt; a lease lost in a crash frees itself after it. */
  ttlMs: number;
}

export type RouteOutcome =
  | { kind: 'success'; latencyMs: number }
  | { kind: 'failure' }
  | { kind: 'rate_limited'; pauseMs: number }
  /** Says nothing about the route: client abort, invalid request. */
  | { kind: 'neutral' };

export interface RouteStateStore {
  snapshot(routeIds: readonly string[]): Promise<Map<string, RouteSnapshot>>;
  /** Atomically admits one attempt. `paused` = breaker open or upstream rate limit. */
  acquire(lease: RouteLease): Promise<'admitted' | 'paused' | 'capacity'>;
  /** Must be called once for every admitted attempt. */
  release(lease: RouteLease, outcome: RouteOutcome): Promise<void>;
}

interface Entry {
  consecutive: number;
  openUntil: number;
  opens: number;
  probeUntil: number;
  limitedUntil: number;
  latencyMs: number | null;
  buckets: Map<number, { samples: number; failures: number }>;
  leases: Map<string, number>;
}

export class MemoryRouteStateStore implements RouteStateStore {
  private readonly entries = new Map<string, Entry>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  async snapshot(routeIds: readonly string[]): Promise<Map<string, RouteSnapshot>> {
    const now = this.now();
    return new Map(
      routeIds.map((routeId) => {
        const entry = this.entries.get(routeId);
        if (!entry) return [routeId, EMPTY_SNAPSHOT];
        this.expire(entry, now);
        const { samples, failures } = totals(entry);
        const pausedUntil = Math.max(entry.openUntil, entry.limitedUntil);
        return [
          routeId,
          {
            breaker:
              entry.openUntil === 0 ? 'closed' : entry.openUntil > now ? 'open' : 'half_open',
            pausedUntil: pausedUntil > now ? pausedUntil : null,
            samples,
            failures,
            latencyMs: entry.latencyMs,
            inFlight: entry.leases.size,
          },
        ];
      }),
    );
  }

  async acquire(lease: RouteLease): Promise<'admitted' | 'paused' | 'capacity'> {
    const now = this.now();
    const entry = this.entry(lease.routeId);
    this.expire(entry, now);
    if (entry.openUntil > now || entry.limitedUntil > now) return 'paused';
    const probing = entry.openUntil > 0;
    if (probing && entry.probeUntil > now) return 'paused';
    if (lease.maxConcurrency !== null && entry.leases.size >= lease.maxConcurrency)
      return 'capacity';
    if (probing) entry.probeUntil = now + BREAKER.probeLeaseMs;
    entry.leases.set(lease.leaseId, now + lease.ttlMs);
    return 'admitted';
  }

  async release(lease: RouteLease, outcome: RouteOutcome): Promise<void> {
    const now = this.now();
    const entry = this.entry(lease.routeId);
    this.expire(entry, now);
    entry.leases.delete(lease.leaseId);
    const halfOpen = entry.openUntil > 0 && entry.openUntil <= now;
    if (halfOpen) entry.probeUntil = 0;

    if (outcome.kind === 'rate_limited')
      entry.limitedUntil = Math.max(entry.limitedUntil, now + outcome.pauseMs);
    if (outcome.kind === 'success') {
      entry.latencyMs =
        entry.latencyMs === null
          ? outcome.latencyMs
          : Math.floor((entry.latencyMs * 4 + outcome.latencyMs) / 5);
      if (halfOpen) {
        entry.openUntil = 0;
        entry.opens = 0;
        entry.buckets.clear();
      }
      entry.consecutive = 0;
      this.count(entry, now, false);
    }
    if (outcome.kind === 'failure') {
      entry.consecutive += 1;
      this.count(entry, now, true);
      const { samples, failures } = totals(entry);
      const trip =
        entry.consecutive >= BREAKER.consecutiveFailures ||
        (samples >= BREAKER.minimumSamples &&
          failures * 100 >= samples * BREAKER.failureRatioPercent);
      if (halfOpen || (entry.openUntil === 0 && trip)) {
        entry.openUntil =
          now + Math.min(BREAKER.cooldownMs * 2 ** entry.opens, BREAKER.maxCooldownMs);
        entry.opens += 1;
      }
    }
  }

  private count(entry: Entry, now: number, failed: boolean): void {
    const minute = Math.floor(now / 60_000);
    const bucket = entry.buckets.get(minute) ?? { samples: 0, failures: 0 };
    bucket.samples += 1;
    if (failed) bucket.failures += 1;
    entry.buckets.set(minute, bucket);
  }

  private expire(entry: Entry, now: number): void {
    const oldest = Math.floor(now / 60_000) - BREAKER.windowMinutes;
    for (const minute of entry.buckets.keys()) if (minute <= oldest) entry.buckets.delete(minute);
    for (const [id, until] of entry.leases) if (until <= now) entry.leases.delete(id);
  }

  private entry(routeId: string): Entry {
    let entry = this.entries.get(routeId);
    if (!entry) {
      entry = {
        consecutive: 0,
        openUntil: 0,
        opens: 0,
        probeUntil: 0,
        limitedUntil: 0,
        latencyMs: null,
        buckets: new Map(),
        leases: new Map(),
      };
      this.entries.set(routeId, entry);
    }
    return entry;
  }
}

function totals(entry: Entry): { samples: number; failures: number } {
  let samples = 0;
  let failures = 0;
  for (const bucket of entry.buckets.values()) {
    samples += bucket.samples;
    failures += bucket.failures;
  }
  return { samples, failures };
}
