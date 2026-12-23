// QUOTA_EXHAUSTED follows what the supplier said. The stored block decides; the state shows it.
import { describe, expect, it } from 'vitest';
import type { CapacitySettleInput, SupplyAccountState } from '@muxai/contracts';
import {
  define,
  held,
  HOUR,
  MINUTE,
  MODEL,
  request,
  SECOND,
  uid,
  useEngine,
  windowOf,
} from './harness.ts';

const { world, engine } = useEngine();
const HOURLY = { windowSeconds: 3_600, supplierKey: 'hour' };
const sweep = () => world.jobs.get('supply.capacity-sweep')!({ id: 'x', data: {} } as never);

async function exhaust(
  accountId: string,
  over: Partial<CapacitySettleInput> = {},
  modelId = MODEL,
) {
  const { capacity } = engine();
  const id = held(await capacity.reserve(request(accountId, { modelId })));
  await capacity.markDispatched(id);
  await capacity.settle({
    reservationId: id,
    reachedProvider: true,
    definitiveError: true,
    usage: null,
    failure: 'QUOTA_EXHAUSTED',
    ...over,
  });
}
const report = (consumed: bigint) => ({
  source: 'supplier' as const,
  reportedAt: world.now.toISOString(),
  windows: [
    {
      key: 'hour',
      unit: 'REQUESTS' as const,
      allowance: null,
      consumed,
      resetsAt: null,
      shared: false,
    },
  ],
});

describe('a supplier-reported exhaustion', () => {
  it('is shown and announced once, and ends with the window', async () => {
    const account = world.account();
    const quota = await define(engine().db, { scopeId: account, ...HOURLY });
    world.advance(10 * MINUTE);
    const running = held(await engine().capacity.reserve(request(account)));
    await exhaust(account);
    expect(world.stateOf(account)).toBe('QUOTA_EXHAUSTED');
    const event = {
      type: 'supply.quota_exhausted',
      accountId: account,
      definitionId: quota.id,
      scope: 'ACCOUNT',
      resetsAt: '2026-03-01T01:00:00.000Z',
    };
    expect(world.events).toMatchObject([event]);
    // A second refusal of a request that was already on its way is not news.
    await engine().capacity.markDispatched(running);
    await engine().capacity.settle({
      reservationId: running,
      reachedProvider: true,
      definitiveError: true,
      usage: null,
      failure: 'QUOTA_EXHAUSTED',
    });
    expect(world.events).toHaveLength(1);

    world.advance(49 * MINUTE);
    await sweep();
    expect(world.stateOf(account)).toBe('QUOTA_EXHAUSTED');
    world.advance(MINUTE);
    await sweep();
    expect(world.stateOf(account)).toBe('ACTIVE');
    expect(world.moves).toEqual(['ACTIVE>QUOTA_EXHAUSTED quota', 'QUOTA_EXHAUSTED>ACTIVE quota']);
    held(await engine().capacity.reserve(request(account)));
  });

  it('ends early when a newer report shows room', async () => {
    const account = world.account();
    await define(engine().db, { scopeId: account, ...HOURLY });
    await exhaust(account);
    world.advance(SECOND);
    await engine().capacity.recordSnapshot(account, report(100n));
    expect(world.stateOf(account)).toBe('QUOTA_EXHAUSTED');
    world.advance(SECOND);
    await engine().capacity.recordSnapshot(account, report(40n));
    expect(world.stateOf(account)).toBe('ACTIVE');
    held(await engine().capacity.reserve(request(account)));
  });

  it('of a shared limit is shown on every member and on nobody else', async () => {
    const group = uid('grp');
    const [a, b] = [0, 1].map(() => world.account({ quotaGroupIds: [group] }));
    const outsider = world.account();
    await define(engine().db, { scope: 'QUOTA_GROUP', scopeId: group, ...HOURLY });
    await exhaust(a!, { quotaSignal: { scope: 'group', resetsAt: null } });
    expect([a!, b!, outsider].map((id) => world.stateOf(id))).toEqual([
      'QUOTA_EXHAUSTED',
      'QUOTA_EXHAUSTED',
      'ACTIVE',
    ]);
    world.advance(HOUR);
    await sweep();
    expect([a!, b!].map((id) => world.stateOf(id))).toEqual(['ACTIVE', 'ACTIVE']);
  });

  it('of one model or of images leaves the account in service', async () => {
    const { db, capacity } = engine();
    const account = world.account();
    await define(db, { scopeId: account, ...HOURLY });
    await define(db, { scopeId: account, ...HOURLY, modelIds: [MODEL], supplierKey: 'model' });
    const signal = { scope: 'account' as const, resetsAt: null, key: 'model' };
    await exhaust(account, { quotaSignal: signal });
    expect(world.events).toHaveLength(1);
    expect(world.stateOf(account)).toBe('ACTIVE');
    expect((await capacity.reserve(request(account))).ok).toBe(false);
    held(await capacity.reserve(request(account, { modelId: 'model-b' })));
  });

  it.each<SupplyAccountState>(['SUSPENDED', 'EXPIRED', 'DISABLED', 'MAINTENANCE'])(
    'does not touch an account that is %s',
    async (state) => {
      const account = world.account();
      await define(engine().db, { scopeId: account, ...HOURLY });
      world.states.set(account, state);
      await exhaust(account);
      world.advance(HOUR);
      await sweep();
      expect(world.moves).toEqual([]);
      expect(world.stateOf(account)).toBe(state);
    },
  );

  it('leaves an account DEGRADED: nobody would restore that, and a pool may exclude it', async () => {
    const { db, capacity } = engine();
    const account = world.account();
    await define(db, { scopeId: account, ...HOURLY });
    world.states.set(account, 'DEGRADED');
    await exhaust(account);
    expect((await capacity.reserve(request(account))).ok).toBe(false);
    world.advance(HOUR);
    await sweep();
    expect(world.moves).toEqual([]);
    expect(world.stateOf(account)).toBe('DEGRADED');
  });

  it('does not return an account that is held or whose term has ended', async () => {
    const { db, capacity } = engine();
    const [stopped, ended] = [world.account(), world.account()];
    for (const scopeId of [stopped, ended]) {
      await define(db, { scopeId, ...HOURLY });
      await exhaust(scopeId);
    }
    await capacity.placeHold({
      scope: 'AGREEMENT',
      scopeId: world.scopes(stopped).agreementId,
      cause: 'OPERATOR',
      originAccountId: null,
      detail: 'under review',
    });
    world.scopes(ended).termEndsAt = null;
    world.advance(HOUR);
    await sweep();
    expect([stopped, ended].map((id) => world.stateOf(id))).toEqual([
      'QUOTA_EXHAUSTED',
      'QUOTA_EXHAUSTED',
    ]);
  });

  it('blocks although the state could not be changed, and the sweep makes up for it', async () => {
    const { capacity, db } = engine();
    const account = world.account();
    const quota = await define(db, { scopeId: account, ...HOURLY });
    world.transitionFails = true;
    await exhaust(account);
    expect(world.stateOf(account)).toBe('ACTIVE');
    expect((await capacity.reserve(request(account))).ok).toBe(false);
    expect((await windowOf(capacity, account, quota.id)).exhaustedUntil).not.toBeNull();
    await expect(sweep()).rejects.toThrow('account states');
    world.transitionFails = false;
    await sweep();
    expect(world.stateOf(account)).toBe('QUOTA_EXHAUSTED');
  });
});
