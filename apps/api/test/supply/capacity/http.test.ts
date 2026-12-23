// The operator API of the capacity engine: access, validation, and labels on every figure.
import { describe, expect, it } from 'vitest';
import type {
  AccountQuotaDto,
  QuotaDefinitionDto,
  SessionPrincipal,
  SupplyHoldDto,
} from '@muxai/contracts';
import {
  accountQuotaSchema,
  quotaDefinitionSchema,
  quotaReconciliationSchema,
  quotaSnapshotSchema,
  supplyHoldSchema,
} from '@muxai/contracts';
import { MINUTE, serve, START, uid, usage, useEngine } from './harness.ts';

const { world, engine } = useEngine();
const BASE = '/api/admin/supply';

const person = (over: Partial<SessionPrincipal> = {}): SessionPrincipal => ({
  kind: 'session',
  userId: 'someone',
  sessionId: 'session',
  workspaceId: 'ws',
  role: 'ADMIN',
  isPlatformOperator: false,
  workspaceIsReseller: false,
  ...over,
});
const operator = person({ userId: 'op', isPlatformOperator: true });

type Method = 'GET' | 'POST' | 'PATCH';
async function call<T = unknown>(
  method: Method,
  url: string,
  payload?: object,
  principal: SessionPrincipal | null = operator,
) {
  const res = await engine().app.inject({
    method,
    url: `${BASE}/${url}`,
    headers: principal ? { 'x-test-principal': JSON.stringify(principal) } : {},
    ...(payload ? { payload } : {}),
  });
  const body = res.json<{ data: T; nextCursor?: string | null; error?: { code: string } }>();
  return { status: res.statusCode, data: body.data, code: body.error?.code, next: body.nextCursor };
}
const minute = (scopeId: string, over: object = {}) => ({
  scope: 'ACCOUNT',
  scopeId,
  unit: 'REQUESTS',
  window: { kind: 'FIXED', seconds: 60 },
  allowance: '100',
  ...over,
});

const ROUTES: [Method, string][] = [
  ['GET', 'quota-definitions'],
  ['POST', 'quota-definitions'],
  ['GET', 'quota-definitions/x'],
  ['PATCH', 'quota-definitions/x'],
  ['POST', 'quota-definitions/x/archive'],
  ['GET', 'accounts/x/quota'],
  ['GET', 'accounts/x/snapshots'],
  ['POST', 'accounts/x/snapshots'],
  ['GET', 'reconciliations'],
  ['GET', 'holds'],
  ['POST', 'holds'],
  ['POST', 'holds/x/lift'],
  ['GET', 'capacity/invariants'],
  ['GET', 'quota-summaries'],
  ['GET', 'usage'],
  ['GET', 'capacity/reservations'],
  ['POST', 'capacity/reservations/x/resolve'],
];

describe('access', () => {
  it.each(ROUTES)('%s %s is for operators only', async (method, url) => {
    const body = method === 'GET' ? undefined : {};
    expect((await call(method, url, body, null)).status).toBe(401);
    for (const who of [
      person(),
      person({ role: 'MEMBER' }),
      person({ workspaceIsReseller: true }),
    ]) {
      expect((await call(method, url, body, who)).status).toBe(403);
    }
    expect([200, 400, 404]).toContain((await call(method, url, body)).status);
  });
});

describe('quota definitions', () => {
  it('creates, lists, changes and archives, with an audit entry each', async () => {
    const account = world.account();
    const created = await call<QuotaDefinitionDto>('POST', 'quota-definitions', minute(account));
    expect(created.status).toBe(201);
    expect(quotaDefinitionSchema.parse(created.data)).toMatchObject({
      allowance: '100',
      stalePolicy: 'REDUCE_WHEN_STALE',
      safetyMarginBps: 2_000,
    });
    const path = `quota-definitions/${created.data.id}`;
    await serve(engine().capacity, account);
    const changed = await call<QuotaDefinitionDto>('PATCH', path, { allowance: '5' });
    expect(changed.data.allowance).toBe('5');
    expect((await call('PATCH', path, { unit: 'IMAGES' })).status).toBe(400);
    const quota = await call<AccountQuotaDto>('GET', `accounts/${account}/quota`);
    expect(accountQuotaSchema.parse(quota.data).windows).toMatchObject([
      {
        allowance: '5',
        consumed: '1',
        available: '4',
        usageSource: 'MEASURED',
        confidence: 'HIGH',
      },
    ]);

    expect(
      (await call<QuotaDefinitionDto>('POST', `${path}/archive`)).data.archivedAt,
    ).not.toBeNull();
    expect(await call('PATCH', path, { allowance: '6' })).toMatchObject({
      status: 409,
      code: 'QUOTA_ARCHIVED',
    });
    expect((await call('GET', 'quota-definitions')).data).toEqual([]);
    expect((await call('GET', 'quota-definitions?includeArchived=true')).data).toHaveLength(1);
    expect(world.audits.map((a) => a.action)).toEqual([
      'supply.quota_definition_created',
      'supply.quota_definition_updated',
      'supply.quota_definition_archived',
    ]);
  });

  it('pages through definitions', async () => {
    const account = world.account();
    for (let i = 0; i < 5; i += 1) {
      await call('POST', 'quota-definitions', minute(account, { label: `n${i}` }));
      world.advance(1);
    }
    const labels: (string | null)[] = [];
    let cursor = '';
    for (;;) {
      const page = await call<QuotaDefinitionDto[]>('GET', `quota-definitions?limit=2${cursor}`);
      labels.push(...page.data.map((d) => d.label));
      if (!page.next) break;
      cursor = `&cursor=${page.next}`;
    }
    expect(labels).toEqual(['n4', 'n3', 'n2', 'n1', 'n0']);
  });

  it.each<[string, object]>([
    ['an unknown account', { scopeId: 'nobody' }],
    ['an unknown group', { scope: 'QUOTA_GROUP', scopeId: 'nothing' }],
    ['an unknown time zone', { window: { kind: 'CALENDAR', unit: 'DAY', timeZone: 'Mars/Base' } }],
    ['weekday 8', { window: { kind: 'CALENDAR', unit: 'WEEK', timeZone: 'UTC', anchorDay: 8 } }],
    [
      'a bucket longer than the window',
      { window: { kind: 'ROLLING', seconds: 5, bucketSeconds: 6 } },
    ],
    ['a negative allowance', { allowance: '-1' }],
    ['a fractional allowance', { allowance: '1.5' }],
    ['credits without coefficients', { unit: 'CREDITS' }],
    ['credits that cost nothing', { unit: 'CREDITS', coefficients: { requests: '0' } }],
    ['coefficients on requests', { coefficients: { requests: '1' } }],
    ['expected reports without an age limit', { syncExpected: true }],
    [
      'a reset in the past',
      { window: { kind: 'SUPPLIER_SCHEDULE', nextResetAt: START.toISOString() } },
    ],
    ['an unknown field', { colour: 'red' }],
  ])('refuses %s', async (_name, over) => {
    const account = world.account();
    world.advance(MINUTE);
    expect((await call('POST', 'quota-definitions', minute(account, over))).status).toBe(400);
    expect(await engine().db.supplyQuotaDefinition.count()).toBe(0);
  });

  it('an operator states the next reset of a supplier schedule', async () => {
    const account = world.account();
    const window = { kind: 'SUPPLIER_SCHEDULE' };
    const { data } = await call<QuotaDefinitionDto>(
      'POST',
      'quota-definitions',
      minute(account, { window }),
    );
    const view = async () =>
      (await call<AccountQuotaDto>('GET', `accounts/${account}/quota`)).data.windows[0];
    expect(await view()).toMatchObject({ stale: true, usableAllowance: '80' });
    await serve(engine().capacity, account);
    const nextResetAt = '2026-03-01T06:00:00.000Z';
    await call('PATCH', `quota-definitions/${data.id}`, { nextResetAt });
    expect(await view()).toMatchObject({ stale: false, windowEnd: nextResetAt, consumed: '1' });
  });
});

describe('confirmations and history', () => {
  it('records who confirmed what, and shows it as confirmed', async () => {
    const account = world.account();
    const { data } = await call<QuotaDefinitionDto>('POST', 'quota-definitions', minute(account));
    await serve(engine().capacity, account, usage());
    world.advance(1);
    const confirmation = {
      definitionId: data.id,
      consumed: '30',
      asOf: world.now.toISOString(),
      reason: 'read in the portal',
    };
    expect((await call('POST', `accounts/${account}/snapshots`, confirmation)).status).toBe(200);
    const snapshots = await call<unknown[]>('GET', `accounts/${account}/snapshots`);
    expect(snapshots.data.map((s) => quotaSnapshotSchema.parse(s))).toMatchObject([
      { usageSource: 'MANUALLY_CONFIRMED', confidence: 'CONFIRMED', operatorUserId: 'op' },
    ]);
    const entries = await call<unknown[]>('GET', `reconciliations?accountId=${account}`);
    expect(entries.data.map((r) => quotaReconciliationSchema.parse(r))).toMatchObject([
      { kind: 'MANUAL', previousConsumed: '1', difference: '29', previousUsageSource: 'MEASURED' },
    ]);
    expect(world.audits.at(-1)).toMatchObject({
      principal: { userId: 'op' },
      action: 'supply.quota_confirmed',
    });
  });

  it('history cannot be rewritten', async () => {
    const { db, capacity } = engine();
    const account = world.account();
    await call('POST', 'quota-definitions', minute(account));
    await serve(capacity, account);
    await expect(db.supplyUsageEvent.updateMany({ data: { requests: 0n } })).rejects.toThrow();
    await expect(db.supplyUsageEvent.deleteMany()).rejects.toThrow();
    await expect(
      db.supplyQuotaDefinition.updateMany({ data: { unit: 'IMAGES' } }),
    ).rejects.toThrow();
    await expect(
      db.supplyQuotaWindow.updateMany({ data: { reserved: { decrement: 1n } } }),
    ).rejects.toThrow();
  });
});

describe('holds', () => {
  it('an operator stops a whole agreement and lifts it again', async () => {
    const agreementId = uid('agr');
    const account = world.account({ agreementId });
    await call('POST', 'quota-definitions', minute(account));
    const placed = await call<SupplyHoldDto>('POST', 'holds', {
      scope: 'AGREEMENT',
      scopeId: agreementId,
      detail: 'supplier asked us to pause',
    });
    expect(placed.status).toBe(201);
    supplyHoldSchema.parse(placed.data);
    const quota = await call<AccountQuotaDto>('GET', `accounts/${account}/quota`);
    expect(accountQuotaSchema.parse(quota.data)).toMatchObject({
      admits: false,
      refusal: { reason: { code: 'enforcement_hold', params: { scope: 'AGREEMENT' } } },
      openHoldIds: [placed.data.id],
    });
    const lift = `holds/${placed.data.id}/lift`;
    expect((await call('POST', lift, {})).status).toBe(400);
    const lifted = await call<SupplyHoldDto>('POST', lift, { reason: 'cleared in writing' });
    expect(lifted.data).toMatchObject({
      liftedByUserId: 'op',
      allowedActions: [{ action: 'lift', allowed: false }],
    });
    expect(await call('POST', lift, { reason: 'again' })).toMatchObject({
      status: 409,
      code: 'HOLD_ALREADY_LIFTED',
    });
    expect((await call('GET', 'holds')).data).toEqual([]);
    expect((await call('GET', 'holds?includeLifted=true')).data).toHaveLength(1);
  });
});

describe('invariants', () => {
  it('names a counter that drifted', async () => {
    const { db, capacity } = engine();
    const account = world.account();
    await call('POST', 'quota-definitions', minute(account));
    await serve(capacity, account);
    expect((await call('GET', 'capacity/invariants')).data).toEqual([]);
    await db.supplyCapacityScopeState.updateMany({ data: { inFlight: 2 } });
    await db.supplyQuotaWindow.updateMany({ data: { reserved: 7n } });
    expect((await call('GET', 'capacity/invariants')).data).toMatchObject([
      { invariant: 1, expected: '0', actual: '7' },
      { invariant: 2, subject: `ACCOUNT ${account}`, expected: '0', actual: '2' },
    ]);
    await db.supplyCapacityScopeState.updateMany({ data: { inFlight: 0 } });
    await db.supplyQuotaWindow.updateMany({ data: { reserved: 0n } });
  });

  it('misses the attempt of a request, unless it was given up before anything was sent', async () => {
    const { db, capacity } = engine();
    const account = world.account();
    await call('POST', 'quota-definitions', minute(account));
    const id = await serve(capacity, account);
    const { requestId } = await db.supplyCapacityReservation.findUniqueOrThrow({ where: { id } });
    const abandoned = { status: 'FAILED', errorCode: 'abandoned', dispatchedAt: null } as const;
    const kept = { stateReason: 'RESOLVED_BY_OPERATOR', usageSource: 'ESTIMATED' } as const;
    await db.gatewayRequest.create({
      data: {
        ...abandoned,
        id: requestId,
        workspaceId: 'ws',
        principalKind: 'session',
        modelId: 'model',
        dialect: 'internal',
        surface: 'API',
        funding: 'WALLET',
        stream: false,
        createdAt: START,
        completedAt: START,
      },
    });
    const missed = async (request: object, reservation: object) => {
      await db.gatewayRequest.update({
        where: { id: requestId },
        data: { ...abandoned, ...request },
      });
      await db.supplyCapacityReservation.update({
        where: { id },
        data: { ...kept, ...reservation },
      });
      const rows = await capacity.invariants();
      return rows.filter((row) => row.subject === `reservation ${id}`).length;
    };
    try {
      expect(await missed({}, {})).toBe(0);
      // Sent, or settled by a living request, or with usage that somebody knows of.
      expect(await missed({ dispatchedAt: START }, {})).toBe(1);
      expect(await missed({ status: 'COMPLETED' }, {})).toBe(1);
      expect(await missed({ errorCode: 'upstream_error' }, {})).toBe(1);
      expect(await missed({ errorCode: null }, {})).toBe(1);
      expect(await missed({}, { stateReason: null })).toBe(1);
      expect(await missed({}, { stateReason: 'SETTLED_LATE' })).toBe(1);
      expect(await missed({}, { usageSource: 'MEASURED' })).toBe(1);
      expect(await missed({}, { usageSource: 'MANUALLY_CONFIRMED' })).toBe(1);
    } finally {
      await db.gatewayRequest.delete({ where: { id: requestId } });
    }
  });
});
