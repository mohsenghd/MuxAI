// The concurrency limit of a pool, counted over all of its members.
import { describe, expect, it } from 'vitest';
import type { CapacityReserveInput } from '@muxai/contracts';
import {
  admitted,
  define,
  held,
  inParallel,
  request,
  startEngine,
  success,
  uid,
  useEngine,
} from './harness.ts';

const { world, engine } = useEngine();

const through = (accountId: string, poolId: string, over: Partial<CapacityReserveInput> = {}) => {
  const input = request(accountId, over);
  return { ...input, source: { ...input.source, poolId } };
};
async function members(n: number, poolMaxConcurrency: Record<string, number | null>) {
  const accounts = Array.from({ length: n }, () => world.account({ poolMaxConcurrency }));
  for (const scopeId of accounts) await define(engine().db, { scopeId, allowance: 1_000n });
  return accounts;
}

describe('pool concurrency', () => {
  it('counts every member, names the pool, and frees a place on settle and release', async () => {
    const { capacity } = engine();
    const pool = uid('pool');
    const [a, b, c] = await members(3, { [pool]: 2 });
    const first = held(await capacity.reserve(through(a!, pool)));
    const second = held(await capacity.reserve(through(b!, pool)));
    const full = {
      ok: false,
      reason: 'concurrency',
      limitedBy: { kind: 'concurrency', scope: 'POOL', scopeId: pool, limit: 2 },
    };
    expect(await capacity.reserve(through(c!, pool))).toMatchObject(full);
    expect(await capacity.reserve(through(c!, pool, { dryRun: true }))).toMatchObject(full);
    await capacity.release(first, 'not needed');
    const third = held(await capacity.reserve(through(c!, pool)));
    expect(await capacity.reserve(through(a!, pool))).toMatchObject(full);
    await capacity.markDispatched(second);
    await capacity.settle(success(second));
    held(await capacity.reserve(through(a!, pool)));
    await capacity.release(third, 'not needed');
  });

  it('limits only requests through that pool, and pools without a limit not at all', async () => {
    const { capacity } = engine();
    const [narrow, wide] = [uid('pool'), uid('pool')];
    const [a] = await members(1, { [narrow]: 1, [wide]: null });
    held(await capacity.reserve(through(a!, narrow)));
    expect((await capacity.reserve(through(a!, narrow))).ok).toBe(false);
    for (let i = 0; i < 3; i += 1) held(await capacity.reserve(through(a!, wide)));
    held(await capacity.reserve(request(a!)));
  });

  it('a limit set later counts the requests already running', async () => {
    const { capacity } = engine();
    const pool = uid('pool');
    const limits: Record<string, number | null> = { [pool]: null };
    const [a, b] = await members(2, limits);
    held(await capacity.reserve(through(a!, pool)));
    held(await capacity.reserve(through(a!, pool)));
    limits[pool] = 2;
    expect((await capacity.reserve(through(b!, pool))).ok).toBe(false);
  });

  it('holds under parallel reserves from two processes', { timeout: 60_000 }, async () => {
    const other = await startEngine(world, 'api');
    try {
      for (let round = 0; round < 5; round += 1) {
        const pool = uid('pool');
        const accounts = await members(5, { [pool]: 7 });
        const results = await inParallel(60, (i) =>
          (i % 2 ? engine() : other).capacity.reserve(through(accounts[i % 5]!, pool)),
        );
        expect(admitted(results)).toHaveLength(7);
      }
    } finally {
      await other.app.close();
    }
  });
});
