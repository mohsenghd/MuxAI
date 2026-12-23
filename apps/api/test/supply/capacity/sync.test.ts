// Usage reports fetched by the worker, and what happens while the supplier does not answer (Test 14).
import { describe, expect, it } from 'vitest';
import { define, MINUTE, serve, uid, useEngine, windowOf } from './harness.ts';

const { world, engine } = useEngine();
const EXPECTED = {
  windowSeconds: 86_400,
  supplierKey: 'day',
  syncExpected: true,
  staleAfterSeconds: 600,
};
const sync = () => world.jobs.get('supply.quota-sync')!({ id: 'x', data: {} } as never);
const answer = (accountId: string, consumed: bigint, shared = false) =>
  world.supplierReports.set(accountId, {
    supported: true,
    value: {
      source: 'supplier',
      reportedAt: world.now.toISOString(),
      windows: [
        { key: 'day', unit: 'REQUESTS', allowance: null, consumed, resetsAt: null, shared },
      ],
    },
  });

describe('usage reports', () => {
  it('are fetched before they go stale, and not more often', async () => {
    const account = world.account();
    const plain = world.account();
    const quota = await define(engine().db, { scopeId: account, ...EXPECTED });
    await define(engine().db, { scopeId: plain });
    answer(account, 7n);
    await sync();
    const window = () => windowOf(engine().capacity, account, quota.id);
    expect(await window()).toMatchObject({ consumed: 7n, confidence: 'CONFIRMED', stale: false });
    world.advance(4 * MINUTE);
    await sync();
    expect(world.asked).toEqual([account]);
    world.advance(MINUTE);
    answer(account, 9n);
    await sync();
    expect(world.asked).toEqual([account, account]);
    expect((await window()).consumed).toBe(9n);
  });

  it('that fail to arrive leave less capacity and a low confidence, and recover', async () => {
    const { capacity, db } = engine();
    const account = world.account();
    const quota = await define(db, { scopeId: account, ...EXPECTED });
    answer(account, 0n);
    await sync();
    world.supplierReports.clear();
    for (let i = 0; i < 30; i += 1) await serve(capacity, account);
    world.advance(11 * MINUTE);
    await sync();
    const window = () => windowOf(capacity, account, quota.id);
    expect(await window()).toMatchObject({
      allowance: 100n,
      usableAllowance: 80n,
      available: 50n,
      stale: true,
      confidence: 'LOW',
    });
    answer(account, 30n);
    await sync();
    expect(await window()).toMatchObject({ available: 70n, stale: false, confidence: 'CONFIRMED' });
  });

  it('of a shared limit come from one member; another is asked when it does not answer', async () => {
    const group = uid('grp');
    const [a, b, c] = [0, 1, 2].map(() => world.account({ quotaGroupIds: [group] }));
    await define(engine().db, { scope: 'QUOTA_GROUP', scopeId: group, ...EXPECTED });
    answer(b!, 12n, true);
    answer(c!, 12n, true);
    await sync();
    expect(world.asked).toEqual([a, b]);
    expect(await engine().db.supplyQuotaSnapshot.count()).toBe(1);
  });

  it('are not requested with an account that is held or out of service', async () => {
    const [held, suspended] = [world.account(), world.account()];
    for (const scopeId of [held, suspended]) await define(engine().db, { scopeId, ...EXPECTED });
    world.states.set(suspended, 'SUSPENDED');
    await engine().capacity.placeHold({
      scope: 'ACCOUNT',
      scopeId: held,
      cause: 'AUTHENTICATION',
      originAccountId: held,
      detail: 'refused',
    });
    await sync();
    expect(world.asked).toEqual([]);
  });
});
