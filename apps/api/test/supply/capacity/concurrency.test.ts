// Tests 4, 5 and 6; vectors C1 and C2. Parallel transactions from two processes, repeated.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CapacityReserveResult } from '@muxai/contracts';
import { lockCountersOf } from '../../../src/domains/supply/capacity/scope-state.ts';
import {
  admitted,
  define,
  held,
  inParallel,
  request,
  serve,
  startEngine,
  success,
  uid,
  usage,
  useEngine,
  windowOf,
  type Engine,
} from './harness.ts';

const ROUNDS = 5;
const { world, engine } = useEngine();
let other: Engine;
beforeAll(async () => {
  other = await startEngine(world, 'api');
});
afterAll(() => other.app.close());

/** Alternates between the two processes. */
const port = (i: number) => (i % 2 === 0 ? engine() : other).capacity;
const tokens = (n: number) => ({ requests: 1, inputTokens: n, maxOutputTokens: 0 });

describe('Test 4: individual quota', () => {
  it('admits nothing beyond the quota, one request after the other', async () => {
    const account = world.account();
    const quota = await define(engine().db, { scopeId: account, allowance: 3n });
    for (let i = 0; i < 3; i += 1) await serve(port(i), account);
    expect(await port(0).reserve(request(account))).toEqual({
      ok: false,
      reason: 'capacity',
      limitedBy: {
        kind: 'quota',
        definitionId: quota.id,
        scope: 'ACCOUNT',
        scopeId: account,
        unit: 'REQUESTS',
        windowKind: 'FIXED',
      },
      resetsAt: '2026-03-01T00:01:00.000Z',
    });
    expect(await windowOf(port(0), account, quota.id)).toMatchObject({
      consumed: 3n,
      reserved: 0n,
      available: 0n,
    });
    const refused = await engine().db.supplyCapacityReservation.count({ where: { state: 'HELD' } });
    expect(refused).toBe(0);
  });
});

describe('Test 6: parallel consumption', () => {
  it.each(Array.from({ length: ROUNDS }, (_, i) => i + 1))(
    'C1: 150 parallel reserves against 100 admit exactly 100 (round %i)',
    async () => {
      const account = world.account();
      const quota = await define(engine().db, { scopeId: account, allowance: 100n });
      const results = await inParallel(150, (i) => port(i).reserve(request(account)));
      const ids = admitted(results);
      expect(ids).toHaveLength(100);
      expect(results.filter((r) => !r.ok).every((r) => !r.ok && r.reason === 'capacity')).toBe(
        true,
      );
      expect(await windowOf(port(0), account, quota.id)).toMatchObject({
        reserved: 100n,
        available: 0n,
      });

      // Each hold is settled by two processes at once; it counts once.
      await inParallel(200, (i) => port(i).settle(success(ids[i % 100] ?? '')));
      expect(await windowOf(port(0), account, quota.id)).toMatchObject({
        consumed: 100n,
        reserved: 0n,
        available: 0n,
      });
      expect(await engine().db.supplyUsageEvent.count()).toBe(100);
    },
  );

  it.each([1, 2, 3])('mixes reserve, settle and release without drift (round %i)', async () => {
    const account = world.account();
    const quota = await define(engine().db, { scopeId: account, allowance: 40n });
    let peak = 0n;
    const outcomes = await inParallel(200, async (i) => {
      const result = await port(i).reserve(request(account));
      const { consumed, reserved, available } = await windowOf(port(i), account, quota.id);
      expect(available).toBeGreaterThanOrEqual(0n);
      if (consumed + reserved > peak) peak = consumed + reserved;
      if (!result.ok) return 'refused';
      if (i % 3 === 0) {
        await port(i + 1).release(result.reservationId, 'test');
        return 'released';
      }
      await port(i + 1).settle(success(result.reservationId));
      return 'settled';
    });
    const settled = outcomes.filter((o) => o === 'settled').length;
    expect(settled).toBeLessThanOrEqual(40);
    expect(peak).toBeLessThanOrEqual(40n);
    expect((await windowOf(port(0), account, quota.id)).consumed).toBe(BigInt(settled));
  });

  it('reserves an attempt once, however often it is asked in parallel', async () => {
    const account = world.account();
    const quota = await define(engine().db, { scopeId: account });
    const input = request(account);
    const ids = admitted(await inParallel(20, (i) => port(i).reserve(input)));
    expect(new Set(ids).size).toBe(1);
    expect(ids).toHaveLength(20);
    expect((await windowOf(port(0), account, quota.id)).reserved).toBe(1n);
  });

  it('keeps a concurrency limit of an account and of its group', async () => {
    const group = uid('grp');
    const agreementId = uid('agr');
    const accounts = [4, 4, 4].map((accountMaxConcurrency) =>
      world.account({
        agreementId,
        quotaGroupIds: [group],
        accountMaxConcurrency,
        groupMaxConcurrency: { [group]: 10 },
      }),
    );
    for (const scopeId of accounts) await define(engine().db, { scopeId });
    const pick = (i: number) => accounts[i % 3] ?? '';
    const results = await inParallel(60, (i) => port(i).reserve(request(pick(i))));
    const ids = admitted(results);
    expect(ids).toHaveLength(10);
    for (const account of accounts) {
      expect(await port(0).heldCount(account)).toBeLessThanOrEqual(4);
    }
    const refused = results.find((r) => !r.ok) as Extract<CapacityReserveResult, { ok: false }>;
    expect(refused).toMatchObject({ reason: 'concurrency', limitedBy: { kind: 'concurrency' } });

    await port(0).settle(success(ids[0] ?? ''));
    const next = await inParallel(6, (i) => port(i).reserve(request(pick(i))));
    expect(admitted(next)).toHaveLength(1);
  });
});

describe('Test 5: shared contractual quota', () => {
  it.each(Array.from({ length: ROUNDS }, (_, i) => i + 1))(
    'C2: three accounts under one 1,000-token limit get 1,000 together (round %i)',
    async () => {
      const group = uid('grp');
      const agreementId = uid('agr');
      const accounts = [1, 2, 3].map(() => world.account({ agreementId, quotaGroupIds: [group] }));
      const shared = await define(engine().db, {
        scope: 'QUOTA_GROUP',
        scopeId: group,
        unit: 'TOKENS_TOTAL',
        allowance: 1_000n,
      });
      for (const scopeId of accounts) {
        await define(engine().db, { scopeId, unit: 'TOKENS_TOTAL', allowance: 600n });
      }
      const pick = (i: number) => accounts[i % 3] ?? '';
      const results = await inParallel(60, (i) =>
        port(i).reserve(request(pick(i), { estimate: tokens(100) })),
      );
      const ids = admitted(results);
      expect(ids).toHaveLength(10);
      await inParallel(10, (i) =>
        port(i).settle(success(ids[i] ?? '', usage({ inputTokens: 100 }))),
      );
      for (const account of accounts) {
        expect(await windowOf(port(0), account, shared.id)).toMatchObject({
          consumed: 1_000n,
          available: 0n,
        });
        expect(await port(0).reserve(request(account, { estimate: tokens(1) }))).toMatchObject({
          ok: false,
          reason: 'capacity',
          limitedBy: { definitionId: shared.id, scope: 'QUOTA_GROUP' },
        });
      }
    },
  );

  it('respects nested groups and the agreement; crossing orders do not deadlock', async () => {
    const agreementId = uid('agr');
    const [inner, outer] = [uid('grp'), uid('grp')];
    const a = world.account({ agreementId, quotaGroupIds: [inner, outer] });
    const b = world.account({ agreementId, quotaGroupIds: [outer] });
    const c = world.account({ agreementId });
    const { db } = engine();
    await define(db, { scope: 'QUOTA_GROUP', scopeId: inner, allowance: 20n });
    await define(db, { scope: 'QUOTA_GROUP', scopeId: outer, allowance: 30n });
    const total = await define(db, { scope: 'AGREEMENT', scopeId: agreementId, allowance: 50n });
    const accounts = [a, b, c];
    const results = await inParallel(200, (i) => port(i).reserve(request(accounts[i % 3] ?? '')));
    expect(admitted(results)).toHaveLength(50);
    expect(await port(0).heldCount(a)).toBeLessThanOrEqual(20);
    expect((await port(0).heldCount(a)) + (await port(0).heldCount(b))).toBeLessThanOrEqual(30);
    expect((await windowOf(port(0), c, total.id)).available).toBe(0n);
  });

  it('holds on every window or on none', async () => {
    const account = world.account();
    const { db } = engine();
    const wide = await define(db, { scopeId: account, allowance: 100n });
    await define(db, { scopeId: account, unit: 'TOKENS_TOTAL', allowance: 99n });
    expect(await port(0).reserve(request(account))).toMatchObject({ ok: false });
    expect((await windowOf(port(0), account, wide.id)).reserved).toBe(0n);
    expect(await port(0).heldCount(account)).toBe(0);
    held(
      await port(0).reserve(
        request(account, { estimate: { requests: 1, inputTokens: 9, maxOutputTokens: 90 } }),
      ),
    );
  });
});

it('a scope asked about for an edit stays as it was told until the edit is done', async () => {
  const group = uid('grp');
  const account = world.account({ quotaGroupIds: [group] });
  const neighbour = world.account({
    agreementId: world.scopes(account).agreementId,
    quotaGroupIds: [group],
  });
  await define(engine().db, { scope: 'QUOTA_GROUP', scopeId: group });
  const waiting = async (): Promise<number> => {
    const [row] = await other.db.$queryRaw<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    return row!.n;
  };
  for (const reserving of [account, neighbour]) {
    let answered = false;
    const { pending } = await engine().db.$transaction(async (transaction) => {
      const scopes = world.scopes(account);
      expect(await port(0).limitsInForce(scopes, { transaction })).toEqual([]);
      const reserved = port(1)
        .reserve(request(reserving))
        .finally(() => (answered = true));
      await expect.poll(async () => answered || (await waiting()) > 0).toBe(true);
      expect(answered).toBe(false);
      expect(await port(0).limitsInForce(scopes, { transaction })).toEqual([]);
      // In an object: the transaction would wait for a promise it returns.
      return { pending: reserved };
    });
    await port(0).release(held(await pending), 'not needed');
  }
});

it('the counters of several accounts are taken together, against requests on all of them', async () => {
  const group = uid('grp');
  const accounts = Array.from({ length: 4 }, () => world.account({ quotaGroupIds: [group] }));
  const { db } = engine();
  await define(db, { scope: 'QUOTA_GROUP', scopeId: group, allowance: 1_000n });
  const all = accounts.map((id) => world.scopes(id));
  const locking = inParallel(20, (i) =>
    db.$transaction(async (transaction) => {
      await lockCountersOf(transaction, i % 2 ? all : [...all].reverse());
      for (const scopes of all) await port(0).limitsInForce(scopes, { transaction });
    }),
  );
  const ids = admitted(
    await inParallel(60, (i) => port(1).reserve(request(accounts[i % 4] ?? ''))),
  );
  await locking;
  expect(ids).toHaveLength(60);
  await Promise.all(ids.map((id) => port(1).release(id, 'not needed')));
});
