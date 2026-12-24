// How an attempt ends: the settle table, crash recovery (C7, C8), late results, dry run.
import { describe, expect, it } from 'vitest';
import type { CapacitySettleInput, SupplyFailureClass } from '@muxai/contracts';
import {
  CAPACITY_SWEEP_JOB,
  BALANCE_SYNC_JOB,
  QUOTA_SYNC_JOB,
} from '../../../src/domains/supply/jobs/capacity/capacity-jobs.ts';
import {
  define,
  HOUR,
  held,
  MINUTE,
  request,
  serve,
  startEngine,
  success,
  usage,
  useEngine,
  windowOf,
} from './harness.ts';

const { world, engine } = useEngine();

async function tokenAccount(allowance = 1_000n) {
  const account = world.account();
  const { db } = engine();
  const tokens = await define(db, {
    scopeId: account,
    unit: 'TOKENS_TOTAL',
    allowance,
    windowSeconds: 86_400,
  });
  const requests = await define(db, { scopeId: account, windowSeconds: 86_400 });
  return { account, tokens, requests };
}

describe('settle', () => {
  const cases: [string, Partial<CapacitySettleInput>, bigint, bigint, object][] = [
    [
      'usage in the response',
      { usage: usage({ inputTokens: 7, cachedInputTokens: 2, outputTokens: 30 }) },
      39n,
      1n,
      { state: 'SETTLED', usageSource: 'MEASURED', confidence: 'HIGH' },
    ],
    [
      'usage counted by the gateway',
      { usage: { ...usage({ inputTokens: 10, outputTokens: 20 }), source: 'estimated' } },
      30n,
      1n,
      { state: 'SETTLED', usageSource: 'ESTIMATED', confidence: 'LOW' },
    ],
    [
      'a definitive error: the input',
      { usage: null, definitiveError: true, failure: 'TEMPORARY_UPSTREAM' },
      10n,
      1n,
      { state: 'SETTLED', usageSource: 'ESTIMATED', confidence: 'LOW' },
    ],
    [
      'a timeout: the whole hold',
      { usage: null, failure: 'NETWORK_TIMEOUT' },
      100n,
      1n,
      { state: 'SETTLED', usageSource: 'ESTIMATED', confidence: 'LOW' },
    ],
    [
      'a cut stream whose content the gateway counted: the count',
      {
        usage: { ...usage({ inputTokens: 10, outputTokens: 5 }), source: 'estimated' },
        failure: 'TEMPORARY_UPSTREAM',
      },
      15n,
      1n,
      { usageSource: 'ESTIMATED', confidence: 'LOW' },
    ],
    [
      'reported usage of a failed attempt wins',
      { usage: usage({ inputTokens: 10, outputTokens: 5 }), failure: 'NETWORK_TIMEOUT' },
      15n,
      1n,
      { usageSource: 'MEASURED' },
    ],
    [
      'more than was held',
      { usage: usage({ inputTokens: 900, outputTokens: 900 }) },
      1_800n,
      1n,
      { state: 'SETTLED' },
    ],
    [
      'never reached: nothing',
      { reachedProvider: false, usage: null, failure: 'NETWORK_TIMEOUT' },
      0n,
      0n,
      { state: 'RELEASED', usageSource: null, confidence: null },
    ],
  ];
  it.each(cases)('%s', async (_name, input, tokens, requests, result) => {
    const { capacity, db } = engine();
    const a = await tokenAccount();
    const id = held(await capacity.reserve(request(a.account)));
    expect((await windowOf(capacity, a.account, a.tokens.id)).reserved).toBe(100n);
    await capacity.markDispatched(id);
    const settle = { ...success(id), ...input };
    expect(await capacity.settle(settle)).toMatchObject(result);
    const after = await windowOf(capacity, a.account, a.tokens.id);
    expect(after).toMatchObject({ consumed: tokens, reserved: 0n });
    expect(after.available).toBe(tokens > 1_000n ? 0n : 1_000n - tokens);
    expect((await windowOf(capacity, a.account, a.requests.id)).consumed).toBe(requests);

    // Again, and with a different story: the first settlement stands.
    expect(await capacity.settle({ ...settle, reachedProvider: false })).toMatchObject(result);
    expect(await windowOf(capacity, a.account, a.tokens.id)).toEqual(after);
    expect(await db.supplyUsageEvent.count()).toBe(Number(requests));
  });

  it('counts custom units by coefficient and model multiplier, rounded up', async () => {
    const { capacity, db } = engine();
    const account = world.account();
    const quota = await define(db, {
      scopeId: account,
      unit: 'CREDITS',
      coefficients: { inputTokens: '1000', cachedInputTokens: '100', outputTokens: '5000' },
      modelMultipliers: { 'model-b': '2500000' },
    });
    const used = usage({ inputTokens: 1_000, cachedInputTokens: 1_000, outputTokens: 1_000 });
    await serve(capacity, account, used); // 1 + 0.1 + 5 = 6.1 -> 7
    expect((await windowOf(capacity, account, quota.id)).consumed).toBe(7n);
    await serve(capacity, account, used, { modelId: 'model-b' }); // 15.25 -> 16
    expect((await windowOf(capacity, account, quota.id)).consumed).toBe(23n);
  });

  it('counts media time in milliseconds, rounded up', async () => {
    const { capacity, db } = engine();
    const account = world.account();
    const quota = await define(db, { scopeId: account, unit: 'AUDIO_MS', allowance: 10_000n });
    const estimate = { requests: 1, inputTokens: 0, maxOutputTokens: 0, audioMs: 5_000 };
    await serve(capacity, account, usage({ audioSeconds: 1.2345 }), { estimate });
    expect((await windowOf(capacity, account, quota.id)).consumed).toBe(1_235n);
  });

  it('rolls everything back when the database fails in the middle', async () => {
    const { capacity, db } = engine();
    const a = await tokenAccount();
    const id = held(await capacity.reserve(request(a.account)));
    await capacity.markDispatched(id);
    world.auditFails = true; // the hold is written last
    const input = {
      ...success(id, null),
      definitiveError: true,
      failure: 'AUTHENTICATION' as const,
    };
    await expect(capacity.settle(input)).rejects.toThrow('audit store is down');
    expect(await windowOf(capacity, a.account, a.tokens.id)).toMatchObject({
      consumed: 0n,
      reserved: 100n,
    });
    world.auditFails = false;
    await capacity.settle(input);
    expect(await db.supplyEnforcementHold.count()).toBe(1);
    expect((await windowOf(capacity, a.account, a.tokens.id)).consumed).toBe(10n);
  });
});

describe('release and dispatch', () => {
  it('releases once and refuses to release what was dispatched', async () => {
    const { capacity } = engine();
    const a = await tokenAccount();
    const first = held(await capacity.reserve(request(a.account)));
    await capacity.release(first, 'route busy');
    await capacity.release(first, 'route busy');
    expect(await capacity.markDispatched(first)).toBe(false);
    expect((await windowOf(capacity, a.account, a.tokens.id)).available).toBe(1_000n);

    const second = held(await capacity.reserve(request(a.account)));
    expect(await capacity.markDispatched(second)).toBe(true);
    await expect(capacity.release(second, 'x')).rejects.toMatchObject({
      code: 'CAPACITY_ALREADY_DISPATCHED',
    });
    expect(await capacity.heldCount(a.account)).toBe(1);
  });

  it('never uses an attempt number for a second reservation', async () => {
    const { capacity } = engine();
    const a = await tokenAccount();
    const input = request(a.account);
    const id = held(await capacity.reserve(input));
    await capacity.release(id, 'x');
    await expect(capacity.reserve(input)).rejects.toMatchObject({
      code: 'CAPACITY_ATTEMPT_REUSED',
    });
    held(await capacity.reserve({ ...input, attempt: 1 }));
  });

  it('counts usage even when the hold was released by mistake', async () => {
    const { capacity } = engine();
    const a = await tokenAccount();
    const id = held(await capacity.reserve(request(a.account)));
    await capacity.release(id, 'x');
    await capacity.settle(success(id, usage({ inputTokens: 5 })));
    expect(await windowOf(capacity, a.account, a.tokens.id)).toMatchObject({
      consumed: 5n,
      reserved: 0n,
    });
  });
});

describe('crash recovery', () => {
  const crash = async (dispatched: boolean) => {
    const { capacity } = engine();
    const a = await tokenAccount();
    const id = held(await capacity.reserve(request(a.account, { holdForMs: MINUTE })));
    if (dispatched) await capacity.markDispatched(id);
    return { ...a, id };
  };

  it('C8: releases an expired hold that was never dispatched', async () => {
    const { capacity, sweep } = engine();
    const { account, tokens, id } = await crash(false);
    world.advance(2 * MINUTE - 1);
    expect(await sweep()).toEqual({ released: 0, reconciled: 0, failed: 0 });
    world.advance(1);
    expect(await capacity.markDispatched(id)).toBe(false);
    expect(await sweep()).toEqual({ released: 1, reconciled: 0, failed: 0 });
    expect(await windowOf(capacity, account, tokens.id)).toMatchObject({
      consumed: 0n,
      reserved: 0n,
    });
  });

  it('C7: counts an expired hold that was dispatched as an estimate', async () => {
    const { capacity, sweep, db } = engine();
    const { account, tokens, id } = await crash(true);
    world.advance(2 * MINUTE);
    expect(await sweep()).toEqual({ released: 0, reconciled: 1, failed: 0 });
    expect(await windowOf(capacity, account, tokens.id)).toMatchObject({
      consumed: 100n,
      reserved: 0n,
      usageSource: 'ESTIMATED',
      confidence: 'LOW',
    });
    const row = await db.supplyCapacityReservation.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ state: 'RECONCILE', usageSource: 'ESTIMATED' });
    expect(await capacity.heldCount(account)).toBe(0);
    expect(await sweep()).toEqual({ released: 0, reconciled: 0, failed: 0 });
  });

  it.each([
    ['less', usage({ inputTokens: 20 }), 20n],
    ['more', usage({ inputTokens: 130 }), 130n],
    ['nothing', null, 0n],
  ])('a late result with %s replaces the estimate once', async (_name, used, expected) => {
    const { capacity, sweep, db } = engine();
    const { account, tokens, id } = await crash(true);
    world.advance(2 * MINUTE);
    await sweep();
    const late = { ...success(id, used), reachedProvider: used !== null };
    for (let i = 0; i < 2; i += 1) {
      expect((await capacity.settle(late)).state).toBe(used ? 'SETTLED' : 'RELEASED');
    }
    expect((await windowOf(capacity, account, tokens.id)).consumed).toBe(expected);
    const [entry] = await db.supplyReconciliation.findMany({ where: { definitionId: tokens.id } });
    expect(entry).toMatchObject({
      kind: 'LATE_SETTLEMENT',
      previousConsumed: 100n,
      resultingConsumed: expected,
    });
    const net = await db.supplyUsageEvent.aggregate({
      _sum: { inputTokens: true, outputTokens: true },
    });
    expect((net._sum.inputTokens ?? 0n) + (net._sum.outputTokens ?? 0n)).toBe(expected);
  });

  it('a late result does not lower what the supplier has reported since', async () => {
    const { capacity, sweep, db } = engine();
    const { account, tokens, id } = await crash(true);
    world.advance(2 * MINUTE);
    await sweep();
    world.advance(MINUTE);
    await capacity.recordSnapshot(account, {
      source: 'manual',
      definitionId: tokens.id,
      consumed: 25n,
      asOf: world.now.toISOString(),
      operatorUserId: 'op',
      reason: 'read in the portal',
    });
    await capacity.settle(success(id, usage({ inputTokens: 20 })));
    expect((await windowOf(capacity, account, tokens.id)).consumed).toBe(25n);
    const late = await db.supplyReconciliation.findFirst({
      where: { kind: 'LATE_SETTLEMENT', definitionId: tokens.id },
    });
    expect(late?.adopted).toBe(false);
  });

  it('settling and sweeping the same hold at once closes it once', async () => {
    const { capacity, sweep, db } = engine();
    const a = await tokenAccount(100_000n);
    const ids: string[] = [];
    for (let i = 0; i < 30; i += 1) {
      const id = held(await capacity.reserve(request(a.account, { holdForMs: MINUTE })));
      await capacity.markDispatched(id);
      ids.push(id);
    }
    world.advance(2 * MINUTE);
    await Promise.all([
      sweep(),
      sweep(),
      ...ids.map((id) => capacity.settle(success(id, usage({ inputTokens: 20 })))),
    ]);
    expect((await windowOf(capacity, a.account, a.tokens.id)).consumed).toBe(600n);
    expect(await db.supplyCapacityReservation.count({ where: { state: 'SETTLED' } })).toBe(30);
  });

  it('dispatching and sweeping at once never releases a dispatched request', async () => {
    const { capacity, sweep, db } = engine();
    const a = await tokenAccount(100_000n);
    const ids: string[] = [];
    for (let i = 0; i < 30; i += 1) {
      ids.push(held(await capacity.reserve(request(a.account, { holdForMs: MINUTE }))));
    }
    // The dispatching process reads its clock just before the hold expires.
    world.advance(2 * MINUTE - 1);
    const dispatching = ids.map((id) => capacity.markDispatched(id));
    world.advance(1);
    const [marks] = await Promise.all([Promise.all(dispatching), sweep(), sweep()]);
    const rows = await db.supplyCapacityReservation.findMany({ where: { id: { in: ids } } });
    for (const [i, id] of ids.entries()) {
      const state = rows.find((r) => r.id === id)?.state;
      expect(state).toBe(marks[i] ? 'RECONCILE' : 'RELEASED');
    }
  });

  it('runs as a scheduled job in the worker only', async () => {
    const { capacity } = engine();
    const { account, tokens } = await crash(false);
    expect(world.schedules.get(CAPACITY_SWEEP_JOB)).toBeGreaterThan(0);
    world.advance(HOUR);
    await world.jobs.get(CAPACITY_SWEEP_JOB)?.({ workspaceId: null, payload: {} });
    expect((await windowOf(capacity, account, tokens.id)).reserved).toBe(0n);

    world.jobs.clear();
    const api = await startEngine(world, 'api');
    await api.app.close();
    expect(world.jobs.size).toBe(0);
    const worker = await startEngine(world, 'worker');
    await worker.app.close();
    expect([...world.jobs.keys()]).toEqual([CAPACITY_SWEEP_JOB, QUOTA_SYNC_JOB, BALANCE_SYNC_JOB]);
  });
});

describe('admission', () => {
  it('a dry run answers and changes nothing', async () => {
    const { capacity, db } = engine();
    const a = await tokenAccount(150n);
    const dry = { dryRun: true };
    expect(await capacity.reserve(request(a.account, dry))).toMatchObject({ ok: true });
    expect(await db.supplyQuotaWindow.count()).toBe(0);
    expect(await db.supplyCapacityScopeState.count()).toBe(0);
    held(await capacity.reserve(request(a.account)));
    expect(await capacity.reserve(request(a.account, dry))).toMatchObject({
      ok: false,
      reason: 'capacity',
    });
    expect(await db.supplyCapacityReservation.count()).toBe(1);
  });

  it('refuses an account without a limit, without a term, or unknown', async () => {
    const { capacity, db } = engine();
    const refused = async (id: string) => {
      const result = await capacity.reserve(request(id));
      return result.ok ? null : result.reason;
    };
    expect(await refused('nobody')).toBe('no_quota_defined');
    const account = world.account();
    expect(await refused(account)).toBe('no_quota_defined');
    await define(db, { scopeId: account, modelIds: ['another-model'] });
    expect(await refused(account)).toBe('no_quota_defined');
    await define(db, { scopeId: account, unit: 'IMAGES' });
    expect(await refused(account)).toBe('no_quota_defined');
    await define(db, { scopeId: account });
    expect(await refused(account)).toBeNull();
    for (const termEndsAt of [null, world.now.toISOString()]) {
      const ended = world.account({ termEndsAt });
      await define(db, { scopeId: ended });
      expect(await refused(ended)).toBe('expired');
    }
  });

  it('shares a model quota between its models and leaves others alone', async () => {
    const { capacity, db } = engine();
    const account = world.account();
    await define(db, { scopeId: account });
    await define(db, { scopeId: account, modelIds: ['m1', 'm2'], allowance: 2n });
    await serve(capacity, account, usage(), { modelId: 'm1' });
    await serve(capacity, account, usage(), { modelId: 'm2' });
    expect(await capacity.reserve(request(account, { modelId: 'm1' }))).toMatchObject({
      ok: false,
    });
    await serve(capacity, account, usage(), { modelId: 'm3' });
  });

  it.each<[string, object]>([
    ['negative', { requests: 1, inputTokens: -5, maxOutputTokens: 0 }],
    ['fractional', { requests: 1, inputTokens: 1.5, maxOutputTokens: 0 }],
    ['not a number', { requests: NaN, inputTokens: 1, maxOutputTokens: 0 }],
  ])('rejects a %s estimate', async (_name, estimate) => {
    const a = await tokenAccount();
    await expect(
      engine().capacity.reserve(request(a.account, { estimate: estimate as never })),
    ).rejects.toMatchObject({ code: 'INVALID_ESTIMATE' });
  });
});

describe('supplier-reported exhaustion', () => {
  const refuse = async (
    account: string,
    signal: CapacitySettleInput['quotaSignal'],
    failure: SupplyFailureClass = 'QUOTA_EXHAUSTED',
  ) => {
    const { capacity } = engine();
    const id = held(await capacity.reserve(request(account)));
    await capacity.markDispatched(id);
    await capacity.settle({
      reservationId: id,
      reachedProvider: true,
      definitiveError: true,
      usage: null,
      failure,
      ...(signal ? { quotaSignal: signal } : {}),
    });
  };

  it('closes the shared window for every member until its reset', async () => {
    const { capacity, db } = engine();
    const agreementId = 'agr';
    const quotaGroupIds = ['grp'];
    const a = world.account({ agreementId, quotaGroupIds });
    const b = world.account({ agreementId, quotaGroupIds });
    const shared = await define(db, { scope: 'QUOTA_GROUP', scopeId: 'grp', windowSeconds: 3_600 });
    for (const scopeId of [a, b]) await define(db, { scopeId });
    const resetsAt = '2026-03-01T00:20:00.000Z';
    await refuse(a, { scope: 'group', resetsAt });
    expect(await capacity.reserve(request(b))).toMatchObject({
      ok: false,
      reason: 'capacity',
      limitedBy: { definitionId: shared.id },
      resetsAt,
    });
    expect(await windowOf(capacity, b, shared.id)).toMatchObject({
      available: 0n,
      exhaustedUntil: resetsAt,
    });
    world.now = new Date(resetsAt);
    await serve(capacity, b);
  });

  it('applies to the whole group also when no shared quota is defined', async () => {
    const { capacity, db } = engine();
    const scopes = { agreementId: 'agr', quotaGroupIds: ['grp'] };
    const [a, b, outsider] = [
      world.account(scopes),
      world.account(scopes),
      world.account({ agreementId: 'agr' }),
    ];
    for (const scopeId of [a, b, outsider]) await define(db, { scopeId });
    await refuse(a, { scope: 'group', resetsAt: null });
    expect(await capacity.reserve(request(b))).toMatchObject({
      ok: false,
      reason: 'capacity',
      resetsAt: '2026-03-01T01:00:00.000Z',
    });
    await serve(capacity, outsider);
  });

  it('outlives the window when the supplier resets later than MuxAI expected', async () => {
    const { capacity, db } = engine();
    const account = world.account();
    await define(db, { scopeId: account });
    await refuse(account, { scope: 'account', resetsAt: '2026-03-01T00:03:00Z' });
    world.advance(2 * MINUTE);
    expect(await capacity.reserve(request(account))).toMatchObject({ ok: false });
    world.advance(MINUTE);
    await serve(capacity, account);
  });
});
