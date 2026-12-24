// The engine on a pool of one connection. A query inside a transaction that goes around its handle
// waits for the connection the transaction holds: it stalls here every time, and in production as
// soon as enough requests do it at once.
import { describe, expect, it } from 'vitest';
import type { SessionPrincipal } from '@muxai/contracts';
import {
  admitted,
  define,
  held,
  inParallel,
  MINUTE,
  request,
  serve,
  success,
  uid,
  useEngine,
  windowOf,
} from './harness.ts';

const { world, engine } = useEngine({ singleConnection: true });
const operator: SessionPrincipal = {
  kind: 'session',
  userId: 'op',
  sessionId: 's',
  workspaceId: 'ws',
  role: 'ADMIN',
  isPlatformOperator: true,
  workspaceIsReseller: false,
};
async function call<T = { id: string }>(
  method: 'GET' | 'POST' | 'PATCH',
  url: string,
  payload?: object,
): Promise<T> {
  const res = await engine().app.inject({
    method,
    url: `/api/admin/supply/${url}`,
    headers: { 'x-test-principal': JSON.stringify(operator) },
    ...(payload ? { payload } : {}),
  });
  expect([200, 201], `${method} ${url}: ${res.body}`).toContain(res.statusCode);
  return res.json<{ data: T }>().data;
}

/** An account in a group, with a limit on every scope. */
async function limited() {
  const group = uid('grp');
  const accountId = world.account({ quotaGroupIds: [group], accountMaxConcurrency: 50 });
  const { agreementId } = world.scopes(accountId);
  const own = await define(engine().db, { scopeId: accountId });
  await define(engine().db, { scope: 'QUOTA_GROUP', scopeId: group });
  await define(engine().db, { scope: 'AGREEMENT', scopeId: agreementId });
  return { accountId, group, agreementId, own };
}
const refusedBy = (failure: 'QUOTA_EXHAUSTED' | 'AUTHENTICATION' | 'POLICY_RESTRICTION') => ({
  definitiveError: true,
  usage: null,
  failure,
});

it('this harness does notice a query that goes around the transaction', async () => {
  const { accountId } = await limited();
  const { capacity, db } = engine();
  await expect(
    db.$transaction(() => capacity.heldCount(accountId), { timeout: 300 }),
  ).rejects.toMatchObject({ code: 'P2028' });
  await expect(
    db.$transaction(() => world.directory.capacityScopes!(accountId), { timeout: 300 }),
  ).rejects.toMatchObject({ code: 'P2028' });
});

describe('a request', () => {
  it('is reserved, marked, settled and released, also with others at the same moment', async () => {
    const { accountId } = await limited();
    const { capacity } = engine();
    expect(await capacity.reserve(request(accountId, { dryRun: true }))).toMatchObject({
      ok: true,
    });
    const ids = admitted(await inParallel(12, () => capacity.reserve(request(accountId))));
    expect(ids).toHaveLength(12);
    await Promise.all(
      ids.map(async (id, i) => {
        if (i % 2) return capacity.release(id, 'not needed');
        expect(await capacity.markDispatched(id)).toBe(true);
        return capacity.settle(success(id));
      }),
    );
    expect(await capacity.heldCount(accountId)).toBe(0);
  });

  it('is the same one when it is reserved twice at once', async () => {
    const { accountId } = await limited();
    const twice = request(accountId);
    const results = await inParallel(2, () => engine().capacity.reserve(twice));
    expect(new Set(admitted(results)).size).toBe(1);
  });

  it('that the supplier refuses is recorded, shown and announced', async () => {
    const { capacity } = engine();
    for (const failure of ['QUOTA_EXHAUSTED', 'AUTHENTICATION', 'POLICY_RESTRICTION'] as const) {
      const { accountId } = await limited();
      const reservationId = held(await capacity.reserve(request(accountId)));
      await capacity.markDispatched(reservationId);
      await capacity.settle({ ...success(reservationId), ...refusedBy(failure) });
      expect(await capacity.reserve(request(accountId))).toMatchObject({ ok: false });
      if (failure === 'QUOTA_EXHAUSTED') expect(world.stateOf(accountId)).toBe('QUOTA_EXHAUSTED');
    }
    expect(world.events).toHaveLength(1);
    expect(world.audits.length).toBeGreaterThan(1);
  });

  it('whose result was lost is recovered by the sweeper and closed by an operator', async () => {
    const { accountId } = await limited();
    const { capacity } = engine();
    const ids: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const id = held(await capacity.reserve(request(accountId)));
      if (i > 0) await capacity.markDispatched(id);
      ids.push(id);
    }
    world.advance(3 * MINUTE);
    await world.jobs.get('supply.capacity-sweep')!({ id: 'x', data: {} } as never);
    const reason = 'checked with the supplier';
    await call('POST', `capacity/reservations/${ids[1]}/resolve`, { outcome: 'NOT_SENT', reason });
    await call('POST', `capacity/reservations/${ids[2]}/resolve`, {
      outcome: 'KEEP_ESTIMATE',
      reason,
    });
    await capacity.settle(success(ids[3]!));
    const rows = await engine().db.supplyCapacityReservation.findMany({ where: { accountId } });
    expect(rows.map((row) => row.state).sort()).toEqual([
      'RELEASED',
      'RELEASED',
      'SETTLED',
      'SETTLED',
    ]);
  });
});

describe('an operator', () => {
  it('creates, changes, confirms and archives a limit', async () => {
    const { accountId } = await limited();
    await serve(engine().capacity, accountId);
    const { id } = await call('POST', 'quota-definitions', {
      scope: 'ACCOUNT',
      scopeId: accountId,
      unit: 'REQUESTS',
      window: { kind: 'SUPPLIER_SCHEDULE', nextResetAt: '2026-03-02T00:00:00.000Z' },
      allowance: '50',
    });
    await call('PATCH', `quota-definitions/${id}`, {
      allowance: '40',
      nextResetAt: '2026-03-03T00:00:00.000Z',
    });
    await call('POST', `accounts/${accountId}/snapshots`, {
      definitionId: id,
      consumed: '5',
      asOf: world.now.toISOString(),
      reason: 'the supplier portal',
    });
    expect((await windowOf(engine().capacity, accountId, id)).consumed).toBeGreaterThanOrEqual(5n);
    await call('POST', `quota-definitions/${id}/archive`);
    expect(world.audits).toHaveLength(4);
  });

  it('places and lifts holds on every scope', async () => {
    const { accountId, group, agreementId } = await limited();
    for (const [scope, scopeId] of [
      ['ACCOUNT', accountId],
      ['QUOTA_GROUP', group],
      ['AGREEMENT', agreementId],
    ]) {
      const { id } = await call('POST', 'holds', { scope, scopeId, detail: 'the supplier called' });
      expect(await engine().capacity.reserve(request(accountId))).toMatchObject({ ok: false });
      await call('POST', `holds/${id}/lift`, { reason: 'settled with the supplier' });
    }
    expect(await engine().capacity.reserve(request(accountId))).toMatchObject({ ok: true });
  });

  it('reads every page of the area', async () => {
    const { accountId } = await limited();
    await serve(engine().capacity, accountId);
    const from = new Date(world.now.getTime() - MINUTE).toISOString();
    world.advance(MINUTE);
    for (const url of [
      `accounts/${accountId}/quota`,
      `accounts/${accountId}/snapshots`,
      'quota-definitions',
      'reconciliations',
      'holds',
      `quota-summaries?accountIds=${accountId}`,
      `usage?from=${from}&groupBy=account`,
      `usage?from=${from}&groupBy=supplier`,
      'capacity/reservations',
      'capacity/invariants',
    ])
      await call('GET', url);
  });
});

it('the worker fetches reports, and an account with room again returns to service', async () => {
  const accountId = world.account();
  await define(engine().db, {
    scopeId: accountId,
    windowSeconds: 86_400,
    supplierKey: 'day',
    syncExpected: true,
    staleAfterSeconds: 600,
  });
  const { capacity } = engine();
  const id = held(await capacity.reserve(request(accountId)));
  await capacity.markDispatched(id);
  await capacity.settle({ ...success(id), ...refusedBy('QUOTA_EXHAUSTED') });
  expect(world.stateOf(accountId)).toBe('QUOTA_EXHAUSTED');
  world.advance(MINUTE);
  world.supplierReports.set(accountId, {
    supported: true,
    value: {
      source: 'supplier',
      reportedAt: world.now.toISOString(),
      windows: [
        {
          key: 'day',
          unit: 'REQUESTS',
          allowance: null,
          consumed: 3n,
          resetsAt: null,
          shared: false,
        },
      ],
    },
  });
  await world.jobs.get('supply.quota-sync')!({ id: 'x', data: {} } as never);
  expect(world.asked).toEqual([accountId]);
  expect(world.stateOf(accountId)).toBe('ACTIVE');

  await engine().db.supplyBalanceThreshold.create({
    data: {
      accountId,
      currency: 'USD',
      threshold: '5',
      updatedByUserId: 'op',
      updatedAt: world.now,
    },
  });
  world.balances.set(accountId, {
    supported: true,
    value: {
      source: 'supplier',
      reportedAt: world.now.toISOString(),
      available: true,
      balances: [{ currency: 'USD', total: '4', granted: null, toppedUp: null }],
    },
  });
  await world.jobs.get('supply.balance-sync')!({ id: 'x', data: {} } as never);
  expect(world.events.filter(({ type }) => type === 'supply.balance_low')).toHaveLength(1);
});

describe('what the inventory asks inside its own transaction', () => {
  it('is read through that transaction, scope by scope, and only what stands', async () => {
    const { accountId, group, agreementId, own } = await limited();
    const { capacity, db } = engine();
    const scopes = world.scopes(accountId);
    const standing = () =>
      db.$transaction(async (transaction) => ({
        held: await capacity.heldCount(accountId, { transaction }),
        limits: await capacity.limitsInForce(scopes, { transaction }),
      }));
    expect(await standing()).toEqual({ held: 0, limits: [] });

    const id = held(await capacity.reserve(request(accountId)));
    const used = [expect.objectContaining({ reserved: 1n, consumed: 0n })];
    const nothing = { holds: [], exhaustedUntil: null };
    expect(await standing()).toEqual({
      held: 1,
      limits: [
        { ...nothing, scope: 'ACCOUNT', scopeId: accountId, usedWindows: used, inFlight: 1 },
        { ...nothing, scope: 'QUOTA_GROUP', scopeId: group, usedWindows: used, inFlight: 1 },
        { ...nothing, scope: 'AGREEMENT', scopeId: agreementId, usedWindows: used, inFlight: null },
      ],
    });

    await capacity.release(id, 'not needed');
    const holdId = await capacity.placeHold({
      scope: 'QUOTA_GROUP',
      scopeId: group,
      cause: 'OPERATOR',
      originAccountId: null,
      detail: 'the supplier called',
    });
    const until = new Date(world.now.getTime() + MINUTE / 2);
    await engine().db.supplyQuotaWindow.updateMany({
      where: { definitionId: own.id },
      data: { exhaustedAt: world.now, exhaustedUntil: until },
    });
    expect(await standing()).toEqual({
      held: 0,
      limits: [
        {
          scope: 'ACCOUNT',
          scopeId: accountId,
          holds: [],
          exhaustedUntil: until.toISOString(),
          usedWindows: [],
          inFlight: 0,
        },
        {
          ...nothing,
          scope: 'QUOTA_GROUP',
          scopeId: group,
          holds: [expect.objectContaining({ id: holdId })],
          usedWindows: [],
          inFlight: 0,
        },
      ],
    });
  });
});
