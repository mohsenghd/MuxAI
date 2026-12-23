// Behaviour every RouteStateStore must have. Run here for the in-memory store and in
// apps/api/test/gateway for the Redis store.
import { describe, expect, it } from 'vitest';
import { BREAKER } from '../src/index.ts';
import type { RouteOutcome, RouteStateStore } from '../src/index.ts';

export function routeStateContract(
  name: string,
  create: (now: () => number) => RouteStateStore,
): void {
  describe(`route state: ${name}`, () => {
    let sequence = 0;
    function setup() {
      let now = 1_800_000_000_000;
      const store = create(() => now);
      const routeId = `r-${Date.now()}-${(sequence += 1)}`;
      const lease = (leaseId: string, maxConcurrency: number | null = null, ttlMs = 60_000) => ({
        routeId,
        leaseId,
        maxConcurrency,
        ttlMs,
      });
      return {
        advance: (ms: number) => {
          now += ms;
        },
        now: () => now,
        acquire: (id = 'x', max: number | null = null, ttl?: number) =>
          store.acquire(lease(id, max, ttl)),
        attempt: async (outcome: RouteOutcome, id = 'x') => {
          const result = await store.acquire(lease(id));
          if (result === 'admitted') await store.release(lease(id), outcome);
          return result;
        },
        release: (outcome: RouteOutcome, id = 'x') => store.release(lease(id), outcome),
        look: async () => {
          const found = (await store.snapshot([routeId])).get(routeId);
          if (!found) throw new Error('no snapshot');
          return found;
        },
      };
    }
    const failure: RouteOutcome = { kind: 'failure' };
    const success: RouteOutcome = { kind: 'success', latencyMs: 100 };

    it('starts closed and tracks samples and latency', async () => {
      const t = setup();
      expect(await t.look()).toEqual({
        breaker: 'closed',
        pausedUntil: null,
        samples: 0,
        failures: 0,
        latencyMs: null,
        inFlight: 0,
      });
      await t.attempt(success);
      await t.attempt({ kind: 'success', latencyMs: 200 });
      await t.attempt(failure);
      await t.attempt({ kind: 'neutral' });
      expect(await t.look()).toMatchObject({ samples: 3, failures: 1, latencyMs: 120 });
      t.advance(BREAKER.windowMinutes * 60_000);
      expect(await t.look()).toMatchObject({ samples: 0, failures: 0 });
    });

    it('opens after consecutive failures, admits one probe, closes on success', async () => {
      const t = setup();
      for (let i = 0; i < BREAKER.consecutiveFailures; i += 1) await t.attempt(failure);
      expect(await t.look()).toMatchObject({
        breaker: 'open',
        pausedUntil: t.now() + BREAKER.cooldownMs,
      });
      expect(await t.acquire()).toBe('paused');
      t.advance(BREAKER.cooldownMs);
      expect((await t.look()).breaker).toBe('half_open');
      expect(await t.acquire('probe')).toBe('admitted');
      expect(await t.acquire('second')).toBe('paused');
      await t.release(success, 'probe');
      expect(await t.look()).toMatchObject({ breaker: 'closed', failures: 0 });
      expect(await t.acquire()).toBe('admitted');
    });

    it('doubles the cooldown after a failed probe', async () => {
      const t = setup();
      for (let i = 0; i < BREAKER.consecutiveFailures; i += 1) await t.attempt(failure);
      t.advance(BREAKER.cooldownMs);
      expect(await t.attempt(failure)).toBe('admitted');
      expect((await t.look()).pausedUntil).toBe(t.now() + 2 * BREAKER.cooldownMs);
    });

    it('opens on the rolling failure ratio without a run of failures', async () => {
      const t = setup();
      for (let i = 0; i < BREAKER.minimumSamples; i += 1) {
        await t.attempt(i % 2 === 0 ? success : failure);
      }
      expect((await t.look()).breaker).toBe('open');
    });

    it('pauses for an upstream rate limit without counting a failure', async () => {
      const t = setup();
      await t.attempt({ kind: 'rate_limited', pauseMs: 2_000 });
      expect(await t.look()).toMatchObject({
        breaker: 'closed',
        failures: 0,
        pausedUntil: t.now() + 2_000,
      });
      expect(await t.acquire()).toBe('paused');
      t.advance(2_000);
      expect(await t.acquire()).toBe('admitted');
    });

    it('enforces the concurrency limit under parallel acquisition and expires lost leases', async () => {
      const t = setup();
      const results = await Promise.all(
        Array.from({ length: 10 }, (_, i) => t.acquire(`l${i}`, 3, 1_000)),
      );
      expect(results.filter((r) => r === 'admitted')).toHaveLength(3);
      expect(results.filter((r) => r === 'capacity')).toHaveLength(7);
      expect((await t.look()).inFlight).toBe(3);
      t.advance(1_000);
      expect(await t.acquire('late', 3)).toBe('admitted');
      expect((await t.look()).inFlight).toBe(1);
    });
  });
}
