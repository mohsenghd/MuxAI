// D2: no edit takes an account out from under a limit or a supplier's decision that applies now.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  SUPPLY_CAPACITY_PORT,
  type SupplyAccountDto,
  type SupplyCapacityPort,
  type SupplyQuotaGroupDto,
} from '@muxai/contracts';
import { activeAccount, approved, startInventory, unique, type Inventory } from './harness.ts';

describe('limits in force', () => {
  let i: Inventory;
  let agreementId: string;
  let providerId: string;
  beforeAll(async () => {
    i = await startInventory();
    agreementId = (await approved(i)).id;
    providerId = `provider-${randomUUID()}`;
  });
  afterAll(async () => {
    await i.t.app.close();
  });
  const capacity = () => i.t.app.get<SupplyCapacityPort>(SUPPLY_CAPACITY_PORT);
  const group = (parentGroupId?: string) =>
    i.ok<SupplyQuotaGroupDto>('POST', '/quota-groups', {
      agreementId,
      name: unique('G'),
      ...(parentGroupId ? { parentGroupId } : {}),
    });
  const limit = (scope: string, scopeId: string, allowance = '10') =>
    i.ok('POST', '/quota-definitions', {
      scope,
      scopeId,
      unit: 'REQUESTS',
      window: { kind: 'FIXED', seconds: 3600 },
      allowance,
    });
  const hold = (scope: string, scopeId: string) =>
    i.ok<{ id: string }>('POST', '/holds', {
      scope,
      scopeId,
      detail: 'restricted by the supplier',
    });
  const member = (quotaGroupId: string | null) =>
    activeAccount(i, agreementId, { providerId, quotaGroupId });
  const reserve = async (accountId: string) => {
    const result = await capacity().reserve({
      source: {
        routeId: 'route',
        providerId,
        accountId,
        poolId: null,
        agreementId,
        supplyType: 'SUBSCRIPTION_CAPACITY',
        costBasis: 'FIXED_CAPACITY',
      },
      requestId: randomUUID(),
      attempt: 1,
      modelId: 'model-a',
      workspaceId: 'workspace',
      estimate: { requests: 1, inputTokens: 1, maxOutputTokens: 1 },
      holdForMs: 60_000,
    });
    if (!result.ok) throw new Error(`not reserved: ${JSON.stringify(result)}`);
    return result.reservationId;
  };
  const use = async (accountId: string) => {
    const reservationId = await reserve(accountId);
    await capacity().markDispatched(reservationId);
    await capacity().settle({
      reservationId,
      reachedProvider: true,
      definitiveError: false,
      usage: null,
    });
  };
  const move = (id: string, quotaGroupId: string | null) =>
    i.operator.request('PATCH', `/api/admin/supply/accounts/${id}`, { quotaGroupId });
  const reasonOf = (res: {
    statusCode: number;
    json: () => { error?: { code: string; details: { reason: { code: string } } } };
  }) => [res.statusCode, res.json().error?.details.reason.code];
  const current = async (id: string) =>
    (await i.ok<SupplyAccountDto>('GET', `/accounts/${id}`)).quotaGroupId;

  it('refuses to leave a held group or to leave with an own hold, until the hold is lifted', async () => {
    const [held, free] = [await group(), await group()];
    const account = await member(held.id);
    for (const [scope, scopeId] of [
      ['QUOTA_GROUP', held.id],
      ['ACCOUNT', account.id],
    ] as const) {
      const { id } = await hold(scope, scopeId);
      for (const to of [null, free.id])
        expect(reasonOf(await move(account.id, to))).toEqual([409, 'ENFORCEMENT_HOLD']);
      expect(await current(account.id)).toBe(held.id);
      // Everything else about the account stays editable, the unchanged group included.
      await i.ok('PATCH', `/accounts/${account.id}`, {
        quotaGroupId: held.id,
        notes: 'under review',
      });
      await i.ok('POST', `/holds/${id}/lift`, { reason: 'reviewed' });
    }
    expect((await move(account.id, free.id)).statusCode).toBe(200);
  });

  it('refuses while the group has usage in its window or running requests, by any account', async () => {
    const shared = await group();
    await limit('QUOTA_GROUP', shared.id);
    const [busy, idle] = [await member(shared.id), await member(shared.id)];
    expect((await move(idle.id, null)).statusCode).toBe(200);
    // Joining only adds limits.
    expect((await move(idle.id, shared.id)).statusCode).toBe(200);
    const running = await reserve(busy.id);
    expect(reasonOf(await move(idle.id, null))).toEqual([409, 'LIMIT_IN_USE']);
    await capacity().release(running, 'test');
    expect((await move(idle.id, null)).statusCode).toBe(200);
    expect((await move(idle.id, shared.id)).statusCode).toBe(200);
    await use(busy.id);
    for (const { id } of [busy, idle])
      expect(reasonOf(await move(id, null))).toEqual([409, 'LIMIT_IN_USE']);
    // A subgroup keeps the limit; coming back out of it does, too.
    const inner = await group(shared.id);
    expect((await move(busy.id, inner.id)).statusCode).toBe(200);
    expect((await move(busy.id, shared.id)).statusCode).toBe(200);
    await i.advance(3_600_000);
    expect((await move(busy.id, null)).statusCode).toBe(200);
  });

  it('refuses running requests and a reported exhaustion without a definition of the group', async () => {
    const plain = await group();
    const account = await member(plain.id);
    await limit('ACCOUNT', account.id);
    const running = await reserve(account.id);
    expect(reasonOf(await move(account.id, null))).toEqual([409, 'REQUESTS_IN_FLIGHT']);
    await capacity().markDispatched(running);
    await capacity().settle({
      reservationId: running,
      reachedProvider: true,
      definitiveError: true,
      usage: null,
      failure: 'QUOTA_EXHAUSTED',
      quotaSignal: { scope: 'group', resetsAt: i.at(600_000) },
    });
    expect(reasonOf(await move(account.id, null))).toEqual([409, 'LIMIT_EXHAUSTED']);
    await i.advance(700_000);
    expect((await move(account.id, null)).statusCode).toBe(200);
  });

  it('lets a used-up limit of the account move with it, but not one of the group', async () => {
    const [top, free] = [await group(), await group()];
    const inner = await group(top.id);
    const account = await member(inner.id);
    const daily = { window: { kind: 'FIXED', seconds: 86_400 } };
    await limit('ACCOUNT', account.id);
    const { id: definitionId } = await i.ok<{ id: string }>('POST', '/quota-definitions', {
      scope: 'ACCOUNT',
      scopeId: account.id,
      unit: 'IMAGES',
      allowance: '1',
      ...daily,
    });
    const report = (id: string, consumed: bigint) =>
      capacity().recordSnapshot(account.id, {
        source: 'manual',
        definitionId: id,
        consumed,
        asOf: i.at(0),
        operatorUserId: i.actor.userId,
        reason: 'read from the portal',
      });
    await report(definitionId, 1n);
    const own = (await capacity().availability([account.id])).get(account.id);
    expect(own?.windows.find((w) => w.definitionId === definitionId)?.consumed).toBe(1n);
    // From a subgroup to its parent, out of both, and into another one.
    for (const to of [top.id, null, free.id])
      expect((await move(account.id, to)).statusCode).toBe(200);

    expect((await move(account.id, inner.id)).statusCode).toBe(200);
    const shared = await i.ok<{ id: string }>('POST', '/quota-definitions', {
      scope: 'QUOTA_GROUP',
      scopeId: top.id,
      unit: 'IMAGES',
      allowance: '1',
      ...daily,
    });
    await report(shared.id, 1n);
    for (const to of [null, free.id]) {
      const [status, code] = reasonOf(await move(account.id, to));
      expect(status).toBe(409);
      expect(['LIMIT_EXHAUSTED', 'LIMIT_IN_USE']).toContain(code);
    }
    // The parent stays above the account.
    expect((await move(account.id, top.id)).statusCode).toBe(200);
  });

  it('refuses to take a group away from a parent whose limit applies', async () => {
    const top = await group();
    const inner = await group(top.id);
    const reparent = (parentGroupId: string | null) =>
      i.operator.request('PATCH', `/api/admin/supply/quota-groups/${inner.id}`, { parentGroupId });
    const { id } = await hold('QUOTA_GROUP', top.id);
    // Nobody is in it: nothing gets away.
    expect((await reparent(null)).statusCode).toBe(200);
    expect((await reparent(top.id)).statusCode).toBe(200);
    const account = await member(inner.id);
    expect(reasonOf(await reparent(null))).toEqual([409, 'ENFORCEMENT_HOLD']);
    expect(reasonOf(await move(account.id, null))).toEqual([409, 'ENFORCEMENT_HOLD']);
    await i.ok('PATCH', `/quota-groups/${inner.id}`, { notes: 'renamed only' });
    await i.ok('POST', `/holds/${id}/lift`, { reason: 'reviewed' });
    expect((await reparent(null)).statusCode).toBe(200);
  });

  it('keeps the groups of an archived account in place while its reference could be taken over', async () => {
    const top = await group();
    const inner = await group(top.id);
    const reparent = (parentGroupId: string | null) =>
      i.operator.request('PATCH', `/api/admin/supply/quota-groups/${inner.id}`, { parentGroupId });
    const reference = unique('ref');
    const former = await activeAccount(i, agreementId, {
      providerId,
      quotaGroupId: inner.id,
      supplierAccountReference: reference,
    });
    await i.ok('PATCH', `/accounts/${former.id}`, { supplierAccountReference: null });
    await limit('QUOTA_GROUP', top.id);
    await i.ok('POST', `/accounts/${former.id}/archive`, { reason: 'filed wrongly' });
    // Nothing stands against it: an archived account alone blocks no edit.
    expect((await reparent(null)).statusCode).toBe(200);
    expect((await reparent(top.id)).statusCode).toBe(200);

    const next = await member(null);
    const claim = () =>
      i.operator.request('PATCH', `/api/admin/supply/accounts/${next.id}`, {
        supplierAccountReference: reference,
      });
    const { id } = await hold('QUOTA_GROUP', top.id);
    expect(reasonOf(await reparent(null))).toEqual([409, 'ENFORCEMENT_HOLD']);
    expect(reasonOf(await claim())).toEqual([409, 'ENFORCEMENT_HOLD']);
    await i.ok('POST', `/holds/${id}/lift`, { reason: 'reviewed' });

    await use((await member(top.id)).id);
    expect(reasonOf(await reparent(null))).toEqual([409, 'LIMIT_IN_USE']);
    expect(reasonOf(await claim())).toEqual([409, 'LIMIT_IN_USE']);
    // Another group below the same limit takes nothing away.
    expect((await reparent((await group(top.id)).id)).statusCode).toBe(200);
    expect(reasonOf(await claim())).toEqual([409, 'LIMIT_IN_USE']);
  });

  it('does not restructure a group while any of its accounts or subgroups is held', async () => {
    const top = await group();
    const middle = await group(top.id);
    const inner = await group(middle.id);
    const other = await group(top.id);
    const reparent = (parentGroupId: string | null) =>
      i.operator.request('PATCH', `/api/admin/supply/quota-groups/${middle.id}`, { parentGroupId });
    const members = [
      await member(middle.id),
      await member(inner.id),
      await member(inner.id),
    ] as const;
    await i.ok('POST', `/accounts/${members[2].id}/archive`, { reason: 'filed wrongly' });
    const beside = await member(other.id);
    const elsewhere = await hold('ACCOUNT', beside.id);
    for (const [scope, scopeId] of [
      ...members.map(({ id }) => ['ACCOUNT', id] as const),
      ['QUOTA_GROUP', inner.id],
      ['QUOTA_GROUP', middle.id],
      ['QUOTA_GROUP', top.id],
      ['AGREEMENT', agreementId],
    ] as const) {
      const { id } = await hold(scope, scopeId);
      // Also a change that would only add a limit.
      for (const to of [null, other.id])
        expect(reasonOf(await reparent(to)), scope).toEqual([409, 'ENFORCEMENT_HOLD']);
      // The parent it has is no change.
      expect((await reparent(top.id)).statusCode).toBe(200);
      await i.ok('POST', `/holds/${id}/lift`, { reason: 'reviewed' });
    }
    // A hold beside the group is none of its business.
    expect((await reparent(null)).statusCode).toBe(200);
    await i.ok('POST', `/holds/${elsewhere.id}/lift`, { reason: 'reviewed' });
  });
});
