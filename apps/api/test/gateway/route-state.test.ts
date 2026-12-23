import { Redis } from 'ioredis';
import { afterAll, describe, expect, it } from 'vitest';
import { loadEnv } from '@muxai/config';
import { routeStateContract } from '../../../../packages/gateway/test/route-state.contract.ts';
import { GatewayRedis } from '../../src/domains/gateway/state/gateway-redis.ts';
import { RouteStateService } from '../../src/domains/gateway/state/route-state.service.ts';

const redis = new Redis(loadEnv().REDIS_URL, {
  keyPrefix: process.env.REDIS_KEY_PREFIX ?? 'nova:',
  maxRetriesPerRequest: 2,
});
afterAll(() => redis.disconnect());

routeStateContract(
  'Redis',
  (now) => new RouteStateService(new GatewayRedis(redis), { now: () => new Date(now()) }),
);

describe('route state without Redis', () => {
  it('falls back to process memory with the same rules', async () => {
    // Nothing listens on this port.
    const down = new Redis('redis://127.0.0.1:4119', {
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
    });
    down.on('error', () => undefined);
    const store = new RouteStateService(new GatewayRedis(down), { now: () => new Date() });
    const lease = { routeId: 'r', leaseId: 'a', maxConcurrency: 1, ttlMs: 60_000 };
    expect(await store.acquire(lease)).toBe('admitted');
    expect(await store.acquire({ ...lease, leaseId: 'b' })).toBe('capacity');
    await store.release(lease, { kind: 'success', latencyMs: 5 });
    expect((await store.snapshot(['r'])).get('r')).toMatchObject({ inFlight: 0, samples: 1 });
    down.disconnect();
  });
});
