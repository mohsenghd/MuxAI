// What operators read and decide: usage, quota summaries, attempts whose result was lost.
import { beforeEach, describe, expect, it } from 'vitest';
import type {
  AccountQuotaSummaryDto,
  CapacityReservationDto,
  SessionPrincipal,
  SupplyUsageDto,
} from '@muxai/contracts';
import {
  accountQuotaSummarySchema,
  capacityReservationSchema,
  quotaReconciliationSchema,
  supplyUsageSchema,
} from '@muxai/contracts';
import {
  define,
  held,
  HOUR,
  inParallel,
  MINUTE,
  request,
  serve,
  START,
  success,
  uid,
  usage,
  useEngine,
  windowOf,
} from './harness.ts';

const { world, engine } = useEngine();
const operator: SessionPrincipal = {
  kind: 'session',
  userId: 'op',
  sessionId: 's',
  workspaceId: 'ws',
  role: 'ADMIN',
  isPlatformOperator: true,
  workspaceIsReseller: false,
};
async function call<T>(method: 'GET' | 'POST', url: string, payload?: object) {
  const res = await engine().app.inject({
    method,
    url: `/api/admin/supply/${url}`,
    headers: { 'x-test-principal': JSON.stringify(operator) },
    ...(payload ? { payload } : {}),
  });
  const body = res.json<{ data: T; error?: { code: string } }>();
  return { status: res.statusCode, data: body.data, code: body.error?.code };
}

/** An attempt that was dispatched and never settled: 10 input and 90 output tokens held. */
async function lost(account: string): Promise<string> {
  const id = held(await engine().capacity.reserve(request(account)));
  await engine().capacity.markDispatched(id);
  world.advance(3 * MINUTE);
  expect(await engine().sweep()).toMatchObject({ reconciled: 1 });
  return id;
}

describe('an attempt whose result was lost', () => {
  let account: string;
  let window: () => ReturnType<typeof windowOf>;
  beforeEach(async () => {
    account = world.account();
    const quota = await define(engine().db, {
      scopeId: account,
      unit: 'TOKENS_TOTAL',
      windowSeconds: 86_400,
      allowance: 1_000n,
    });
    window = () => windowOf(engine().capacity, account, quota.id);
  });
  const resolve = (id: string, body: object) =>
    call<CapacityReservationDto>('POST', `capacity/reservations/${id}/resolve`, {
      reason: 'checked with the supplier',
      ...body,
    });

  it('is listed with what an operator can do', async () => {
    const id = await lost(account);
    await serve(engine().capacity, account);
    const { data } = await call<unknown[]>('GET', 'capacity/reservations?state=RECONCILE');
    expect(data.map((r) => capacityReservationSchema.parse(r))).toMatchObject([
      { id, usageSource: 'ESTIMATED', confidence: 'LOW', allowedActions: [{ allowed: true }] },
    ]);
    const all = await call<unknown[]>('GET', `capacity/reservations?accountId=${account}`);
    expect(all.data).toHaveLength(2);
  });

  it.each([
    ['NOT_SENT', {}, 0n, 'RELEASED', null, 1],
    ['KEEP_ESTIMATE', {}, 100n, 'SETTLED', 'ESTIMATED', 0],
    [
      'CONFIRM_USAGE',
      { inputTokens: 10, outputTokens: 25 },
      35n,
      'SETTLED',
      'MANUALLY_CONFIRMED',
      1,
    ],
    [
      'CONFIRM_USAGE',
      { inputTokens: 10, outputTokens: 140 },
      150n,
      'SETTLED',
      'MANUALLY_CONFIRMED',
      1,
    ],
  ])('%s %j', async (outcome, figures, consumed, state, usageSource, differences) => {
    const id = await lost(account);
    expect((await window()).consumed).toBe(100n);
    const { status, data } = await resolve(id, { outcome, ...figures });
    expect(status).toBe(200);
    expect(data).toMatchObject({ state, usageSource, stateReason: 'RESOLVED_BY_OPERATOR' });
    expect((await window()).consumed).toBe(consumed);
    const rows = (await call<unknown[]>('GET', 'reconciliations')).data;
    expect(rows).toHaveLength(differences);
    for (const row of rows) {
      expect(quotaReconciliationSchema.parse(row)).toMatchObject({
        kind: 'MANUAL',
        reservationId: id,
        operatorUserId: 'op',
        reason: 'checked with the supplier',
      });
    }
    expect(world.audits).toMatchObject([
      {
        action: 'supply.capacity_resolved',
        targetId: id,
        metadata: { outcome, operatorUserId: 'op' },
      },
    ]);
    expect(await resolve(id, { outcome: 'NOT_SENT' })).toMatchObject({
      status: 409,
      code: 'CAPACITY_NOT_IN_RECONCILE',
    });
  });

  it('is decided once when two operators and the real result arrive together', async () => {
    for (let round = 0; round < 8; round += 1) {
      const id = await lost(account);
      const results = await Promise.all([
        ...(await inParallel(2, async () => resolve(id, { outcome: 'NOT_SENT' }))),
        engine().capacity.settle(success(id, usage({ inputTokens: 5 }))),
      ]);
      expect(results.filter((r) => 'status' in r && r.status === 200).length).toBeLessThanOrEqual(
        1,
      );
      const kinds = await engine().db.supplyUsageEvent.findMany({ where: { reservationId: id } });
      expect(kinds.filter((e) => e.kind === 'REVERSAL')).toHaveLength(1);
    }
    const expected = await engine().db.supplyUsageEvent.aggregate({
      _sum: { inputTokens: true, outputTokens: true },
    });
    expect((await window()).consumed).toBe(
      expected._sum.inputTokens! + expected._sum.outputTokens!,
    );
  });

  it('needs a reason, and nothing changes when the audit entry cannot be written', async () => {
    const id = await lost(account);
    expect((await resolve(id, { outcome: 'NOT_SENT', reason: ' ' })).status).toBe(400);
    expect((await resolve(id, { outcome: 'CONFIRM_USAGE' })).status).toBe(400);
    expect((await resolve('nothing', { outcome: 'NOT_SENT' })).status).toBe(404);
    world.auditFails = true;
    expect((await resolve(id, { outcome: 'NOT_SENT' })).status).toBe(500);
    world.auditFails = false;
    expect((await window()).consumed).toBe(100n);
    // The estimate still counts, and is still open.
    expect((await resolve(id, { outcome: 'KEEP_ESTIMATE' })).status).toBe(200);
  });
});

describe('usage', () => {
  const read = async (query: string) =>
    supplyUsageSchema.parse((await call<SupplyUsageDto>('GET', `usage?${query}`)).data);

  it('adds up per grouping, with the weakest source and the unknown attempts', async () => {
    const { capacity, db } = engine();
    const [inner, outer, agreementId] = [uid('grp'), uid('grp'), uid('agr')];
    const a = world.account({ quotaGroupIds: [inner, outer], agreementId });
    const b = world.account();
    for (const scopeId of [a, b]) await define(db, { scopeId, windowSeconds: 86_400 });
    const pooled = request(a);
    await serve(capacity, a, usage({ inputTokens: 100, cachedInputTokens: 20, outputTokens: 7 }), {
      source: { ...pooled.source, poolId: 'pool' },
    });
    await serve(capacity, b, usage({ inputTokens: 5, outputTokens: 1 }), { modelId: 'model-b' });
    await lost(b);
    world.advance(MINUTE);
    const from = `from=${START.toISOString()}`;

    const accounts = await read(`${from}&groupBy=account`);
    expect(accounts.totals).toEqual({
      requests: '3',
      inputTokens: '135',
      outputTokens: '98',
      unknownUsageAttempts: '1',
      usageSource: 'ESTIMATED',
      confidence: 'LOW',
    });
    expect(accounts.rows).toMatchObject([
      {
        key: b,
        label: `name of ${b}`,
        requests: '2',
        unknownUsageAttempts: '1',
        confidence: 'LOW',
      },
      {
        key: a,
        inputTokens: '120',
        outputTokens: '7',
        usageSource: 'MEASURED',
        confidence: 'HIGH',
      },
    ]);
    const total = accounts.series.reduce((sum, p) => sum + Number(p.tokens), 0);
    expect(total).toBe(233);
    expect(accounts.series.reduce((sum, p) => sum + Number(p.requests), 0)).toBe(3);

    const requests = async (groupBy: string) =>
      Object.fromEntries(
        (await read(`${from}&groupBy=${groupBy}`)).rows.map((r) => [r.key, r.requests]),
      );
    expect(await requests('pool')).toEqual({ pool: '1', null: '2' });
    expect(await requests('group')).toEqual({ [inner]: '1', [outer]: '1', null: '2' });
    expect(await requests('model')).toEqual({ 'model-a': '2', 'model-b': '1' });
    expect((await requests('agreement'))[agreementId]).toBe('1');
    expect((await requests('supplier'))[`sup_${agreementId}`]).toBe('1');
  });

  it('forgets an estimate once the real result is known', async () => {
    const account = world.account();
    await define(engine().db, { scopeId: account, windowSeconds: 86_400 });
    const id = await lost(account);
    await engine().capacity.settle(success(id, usage({ inputTokens: 4, outputTokens: 2 })));
    world.advance(MINUTE);
    expect((await read(`from=${START.toISOString()}`)).totals).toMatchObject({
      requests: '1',
      inputTokens: '4',
      outputTokens: '2',
      unknownUsageAttempts: '0',
      usageSource: 'MEASURED',
    });
  });

  it('respects the period, answers zero for nothing, and bounds the series', async () => {
    const account = world.account();
    await define(engine().db, { scopeId: account, windowSeconds: 86_400 });
    await serve(engine().capacity, account);
    world.advance(HOUR);
    await serve(engine().capacity, account);
    const at = (ms: number) => new Date(START.getTime() + ms).toISOString();
    expect((await read(`from=${at(0)}&to=${at(HOUR)}`)).totals.requests).toBe('1');
    const quiet = await read(`from=${at(1)}&to=${at(HOUR)}`);
    expect(quiet).toMatchObject({ rows: [], totals: { requests: '0', usageSource: 'MEASURED' } });
    for (const days of [0.003, 1, 30, 365]) {
      const { series } = await read(`from=${at(0)}&to=${at(days * 24 * HOUR)}`);
      expect(series.length).toBeGreaterThan(0);
      expect(series.length).toBeLessThanOrEqual(122);
    }
    for (const bad of ['', `from=${at(HOUR)}&to=${at(0)}`, `from=${at(0)}&groupBy=customer`]) {
      expect((await call('GET', `usage?${bad}`)).status).toBe(400);
    }
  });
});

describe('quota summaries', () => {
  it('give the tightest window of many accounts at once', async () => {
    const [a, b] = [world.account(), world.account()];
    await define(engine().db, { scopeId: a, allowance: 10n });
    const tight = await define(engine().db, { scopeId: a, allowance: 4n, windowSeconds: 3_600 });
    await serve(engine().capacity, a);
    const { data } = await call<AccountQuotaSummaryDto[]>(
      'GET',
      `quota-summaries?accountIds=${a},${b},x`,
    );
    expect(data.map((row) => accountQuotaSummarySchema.parse(row))).toMatchObject([
      {
        accountId: a,
        admits: true,
        tightest: {
          definitionId: tight.id,
          windowKind: 'FIXED',
          windowSeconds: 3_600,
          calendarUnit: null,
          available: '3',
          utilizationBps: 2_500,
        },
      },
      {
        accountId: b,
        admits: false,
        tightest: null,
        refusal: { reason: { code: 'no_quota_defined' } },
      },
    ]);
    expect((await call('GET', 'quota-summaries?accountIds=')).status).toBe(400);
  });
});
