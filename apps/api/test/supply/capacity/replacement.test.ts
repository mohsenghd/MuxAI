// Replacing a limit is an edit, not a reset: what was used stays used, and a limit the supplier
// called used up cannot be taken away until it resets.
import { describe, expect, it } from 'vitest';
import {
  createQuotaDefinitionSchema,
  type CapacitySettleInput,
  type Principal,
  type QuotaWindowView,
} from '@muxai/contracts';
import { QuotaDefinitionsService } from '../../../src/domains/supply/capacity/quota-definitions.service.ts';
import {
  held,
  HOUR,
  MINUTE,
  MODEL,
  request,
  SECOND,
  serve,
  success,
  uid,
  usage,
  useEngine,
  windowOf,
} from './harness.ts';

const { world, engine } = useEngine();
const operator = { kind: 'session', userId: 'op', workspaceId: '' } as unknown as Principal;
const HOURLY = { kind: 'FIXED', seconds: 3_600 };
const service = () => engine().app.get(QuotaDefinitionsService);

const create = (scopeId: string, over: object = {}) =>
  service().create(
    operator,
    createQuotaDefinitionSchema.parse({
      scope: 'ACCOUNT',
      scopeId,
      unit: 'REQUESTS',
      window: HOURLY,
      allowance: '10',
      ...over,
    }),
  );
/** Archive, then the same limit again. */
async function replace(id: string, scopeId: string, over: object = {}): Promise<QuotaWindowView> {
  await service().archive(operator, id);
  const { id: next } = await create(scopeId, over);
  return windowOf(engine().capacity, scopeId, next);
}
async function refuse(accountId: string, over: Partial<CapacitySettleInput> = {}): Promise<void> {
  const { capacity } = engine();
  const id = held(await capacity.reserve(request(accountId)));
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

describe('a limit the supplier called used up', () => {
  it('cannot be archived before it resets, and no edit gives it room', async () => {
    const account = world.account();
    const quota = await create(account);
    await refuse(account);
    await expect(service().archive(operator, quota.id)).rejects.toMatchObject({
      status: 409,
      code: 'LIMIT_EXHAUSTED',
      details: { until: '2026-03-01T01:00:00.000Z' },
    });
    await service().update(operator, quota.id, { allowance: '1000000' });
    // A second limit beside it takes nothing away either.
    await create(account, { allowance: '1000000' });
    expect((await engine().capacity.reserve(request(account))).ok).toBe(false);
    world.advance(HOUR);
    held(await engine().capacity.reserve(request(account)));
    await service().archive(operator, quota.id);
  });

  it('stays used up when the supplier schedule is moved', async () => {
    const account = world.account();
    const nextResetAt = new Date(world.now.getTime() + HOUR).toISOString();
    const quota = await create(account, { window: { kind: 'SUPPLIER_SCHEDULE', nextResetAt } });
    await refuse(account);
    const sooner = new Date(world.now.getTime() + MINUTE).toISOString();
    await service().update(operator, quota.id, { nextResetAt: sooner });
    world.advance(2 * MINUTE);
    expect((await engine().capacity.reserve(request(account))).ok).toBe(false);
  });
});

describe('a new limit starts with what was already used in its window', () => {
  it('fixed: this window only, and only its models', async () => {
    const account = world.account();
    const quota = await create(account);
    await serve(engine().capacity, account);
    world.advance(HOUR);
    for (let i = 0; i < 4; i += 1) await serve(engine().capacity, account);
    await serve(engine().capacity, account, usage(), { modelId: 'model-b' });
    expect(await replace(quota.id, account)).toMatchObject({
      consumed: 5n,
      usageSource: 'MEASURED',
    });
    const other = await create(account, { modelIds: ['model-b'] });
    expect((await windowOf(engine().capacity, account, other.id)).consumed).toBe(1n);
    for (let i = 0; i < 5; i += 1) await serve(engine().capacity, account);
    expect((await engine().capacity.reserve(request(account))).ok).toBe(false);
  });

  it('rolling: at the time of the use', async () => {
    const account = world.account();
    const window = { kind: 'ROLLING', seconds: 3_600, bucketSeconds: 60 };
    const quota = await create(account, { window });
    await serve(engine().capacity, account);
    world.advance(30 * MINUTE);
    await serve(engine().capacity, account);
    expect((await replace(quota.id, account, { window })).consumed).toBe(2n);
    world.advance(32 * MINUTE);
    const [next] = (await engine().capacity.availability([account])).get(account)!.windows;
    expect(next!.consumed).toBe(1n);
  });

  it('shared: of every member, and an estimate that was taken back does not count', async () => {
    const { capacity, sweep } = engine();
    const group = uid('grp');
    const [a, b] = [0, 1].map(() => world.account({ quotaGroupIds: [group] })) as [string, string];
    const outsider = world.account();
    const shared = { scope: 'QUOTA_GROUP', unit: 'TOKENS_TOTAL', allowance: '1000' };
    for (const id of [a, b, outsider]) {
      await create(id, { unit: 'REQUESTS' });
      await serve(capacity, id, usage({ inputTokens: 10, outputTokens: 5 }));
    }
    const lost = held(await capacity.reserve(request(a)));
    await capacity.markDispatched(lost);
    world.advance(3 * MINUTE);
    await sweep();
    const first = await create(group, shared);
    // 2 x 15 measured and the whole hold of the attempt nobody reported.
    expect(await windowOf(capacity, a, first.id)).toMatchObject({
      consumed: 130n,
      usageSource: 'ESTIMATED',
    });
    await capacity.settle(success(lost, usage({ inputTokens: 10, outputTokens: 1 })));
    const second = await create(group, { ...shared, modelIds: [MODEL] });
    expect(await windowOf(capacity, a, second.id)).toMatchObject({
      consumed: 41n,
      usageSource: 'MEASURED',
    });
  });

  it("the supplier's higher figure survives a replacement", async () => {
    const { capacity } = engine();
    const account = world.account();
    const quota = await create(account, { supplierKey: 'hour' });
    await serve(capacity, account);
    world.advance(SECOND);
    await capacity.recordSnapshot(account, {
      source: 'supplier',
      reportedAt: world.now.toISOString(),
      windows: [
        {
          key: 'hour',
          unit: 'REQUESTS',
          allowance: null,
          consumed: 9n,
          resetsAt: null,
          shared: false,
        },
      ],
    });
    expect(await replace(quota.id, account, { supplierKey: 'hour' })).toMatchObject({
      consumed: 9n,
      usageSource: 'SUPPLIER_REPORTED',
    });
  });

  it('supplier schedule: since the start of the window that is still open', async () => {
    const { capacity } = engine();
    const account = world.account();
    const nextResetAt = new Date(world.now.getTime() + HOUR).toISOString();
    const window = { kind: 'SUPPLIER_SCHEDULE', nextResetAt };
    const quota = await create(account, { window });
    await serve(capacity, account);
    world.advance(MINUTE);
    expect((await replace(quota.id, account, { window })).consumed).toBe(1n);
  });

  it('units with rates: never less than was counted', async () => {
    const { capacity } = engine();
    const account = world.account();
    const unit = {
      unit: 'CREDITS',
      coefficients: { requests: '100000', outputTokens: '7' },
      allowance: '1000',
    };
    const quota = await create(account, unit);
    for (let i = 0; i < 6; i += 1) await serve(capacity, account, usage({ outputTokens: i }));
    const before = await windowOf(capacity, account, quota.id);
    expect(before.consumed).toBe(6n);
    expect((await replace(quota.id, account, unit)).consumed).toBeGreaterThanOrEqual(6n);
  });
});

describe('a running request', () => {
  it('counts in the limit that replaced the one it was reserved on', async () => {
    const { capacity } = engine();
    const account = world.account();
    const quota = await create(account);
    const running = held(await capacity.reserve(request(account)));
    await capacity.markDispatched(running);
    expect((await replace(quota.id, account)).consumed).toBe(0n);
    await capacity.settle(success(running));
    const windows = (await capacity.availability([account])).get(account)!.windows;
    expect(windows.map((w) => [w.consumed, w.reserved])).toEqual([[1n, 0n]]);
  });
});
