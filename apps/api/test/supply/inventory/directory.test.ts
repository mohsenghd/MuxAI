import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  SupplyPoolDto,
  SupplyQuotaGroupDto,
  SupplyWorkspaceProfileDto,
} from '@muxai/contracts';
import { createUser, createWorkspaceWith } from '../../identity/helpers.ts';
import { listRoutes } from '../../isolation/route-map.ts';
import {
  activeAccount,
  approved,
  BASE,
  newAccount,
  newSupplier,
  startInventory,
  unique,
  type Inventory,
} from './harness.ts';

const summary = (
  { id, name }: SupplyPoolDto,
  status: string,
  dedicatedWorkspaceId: string | null,
  memberCount: number,
) => ({ id, name, status, dedicatedWorkspaceId, memberCount });

describe('supply directory, pools and quota groups', () => {
  let i: Inventory;
  let workspaceId: string;
  beforeAll(async () => {
    i = await startInventory();
    workspaceId = await createWorkspaceWith(i.t, await createUser(i.t));
  });
  afterAll(async () => {
    await i.t.app.close();
  });
  const sources = (providerId: string, modelId = 'model-a', accountIds?: string[]) =>
    i.directory.sourcesFor({
      providerIds: [providerId],
      modelId,
      workspaceId,
      surface: 'api',
      at: i.t.clock.now(),
      ...(accountIds ? { accountIds } : {}),
    });
  const pool = (extra: object = {}) =>
    i.ok<SupplyPoolDto>('POST', '/pools', { name: unique('Pool'), ...extra });
  const group = (agreementId: string, extra: object = {}) =>
    i.ok<SupplyQuotaGroupDto>('POST', '/quota-groups', {
      agreementId,
      name: unique('G'),
      ...extra,
    });

  it('serves operators only, on every route', () => {
    const supply = listRoutes(i.t).filter((route) => route.path.startsWith(BASE));
    expect(supply.length).toBeGreaterThanOrEqual(40);
    expect(supply.filter((route) => route.access !== 'operator')).toEqual([]);
  });

  it('takes a member with weight 0 as standby, which is not switched off', async () => {
    const { id: agreementId } = await approved(i);
    const { id: accountId } = await newAccount(i, agreementId);
    const { id: poolId } = await pool();
    const path = `/pools/${poolId}/members/${accountId}`;
    expect(await i.ok('PUT', path, { weight: 0 })).toMatchObject({
      weight: 0,
      standby: true,
      enabled: true,
    });
    for (const weight of [-1, 0.5, 10_001]) await i.fails(400, 'PUT', path, { weight });
    expect(await i.ok('GET', `/pools/${poolId}/members`)).toMatchObject([
      { accountId, weight: 0, standby: true },
    ]);
    expect(await i.ok('PUT', path, { weight: 1 })).toMatchObject({ weight: 1, standby: false });
    const bulk = { action: 'add_to_pool', accountIds: [accountId], poolId };
    await i.fails(400, 'POST', '/accounts/bulk', { ...bulk, weight: -1 });
    expect(await i.ok('POST', '/accounts/bulk', { ...bulk, weight: 0 })).toMatchObject({
      succeeded: 1,
    });
    await expect(
      i.t.db.supplyPoolMember.updateMany({ where: { poolId }, data: { weight: -1 } }),
    ).rejects.toThrow(/supply_pool_members_weight/);
    expect(await i.ok('GET', `/pools/${poolId}/members`)).toMatchObject([{ standby: true }]);
  });

  it('reports every membership with the facts routing needs', async () => {
    const agreement = await approved(i);
    const outer = await group(agreement.id, { maxConcurrency: 9 });
    const inner = await group(agreement.id, { parentGroupId: outer.id });
    const providerId = `provider-${randomUUID()}`;
    const account = await activeAccount(i, agreement.id, {
      providerId,
      quotaGroupId: inner.id,
      maxConcurrency: 3,
      supportedModelIds: ['model-a'],
    });
    await i.ok('POST', `/accounts/${account.id}/routing`, { enabled: true });
    const open = await pool({ priority: 1 });
    const narrow = await pool({
      priority: 2,
      maxConcurrency: 6,
      authorizedWorkspaceIds: [workspaceId],
      modelIds: ['model-a'],
    });
    await i.ok('PUT', `/pools/${open.id}/members/${account.id}`, { weight: 7, priority: 3 });
    await i.ok('PUT', `/pools/${narrow.id}/members/${account.id}`, {});

    const result = await sources(providerId);
    expect(result.workspace).toEqual({
      workspaceId,
      segment: null,
      dataTags: [],
      dedicatedMode: 'SHARED_ONLY',
    });
    expect(result.sources.map((s) => s.pool.poolId)).toEqual([open.id, narrow.id]);
    expect(result.sources[0]).toMatchObject({
      accountId: account.id,
      accountState: 'ACTIVE',
      routingEnabled: true,
      hasCredential: true,
      quotaGroupIds: [inner.id, outer.id],
      agreement: { id: agreement.id, status: 'APPROVED', approvedBy: i.actor.userId },
      pool: { weight: 7, memberPriority: 3, authorizedWorkspaceIds: null, modelIds: null },
    });
    expect(result.sources[0]?.termEndsAt).toBe(account.currentTerm?.endsAt);
    expect(result.sources[1]?.pool.authorizedWorkspaceIds).toEqual([workspaceId]);
    expect((await sources(providerId, 'model-b')).sources).toEqual([]);
    expect((await sources('unknown')).sources).toEqual([]);
    const other = await activeAccount(i, agreement.id, { providerId });
    await i.ok('PUT', `/pools/${open.id}/members/${other.id}`, {});
    const only = async (accountIds?: string[]) =>
      (await sources(providerId, 'model-a', accountIds)).sources.map((s) => s.accountId);
    expect(new Set(await only())).toEqual(new Set([account.id, other.id]));
    expect(await only([other.id])).toEqual([other.id]);
    expect(await only([account.id])).toEqual([account.id, account.id]);
    expect(await only([])).toEqual([]);

    // Facts, not decisions: a paused pool and a suspended agreement are still reported.
    await i.ok('PATCH', `/pools/${open.id}`, { status: 'PAUSED' });
    await i.ok('POST', `/agreements/${agreement.id}/suspend`, { reason: 'under review' });
    const [first] = (await sources(providerId)).sources;
    expect(first).toMatchObject({
      agreement: { status: 'SUSPENDED', approvedBy: null },
      pool: { poolStatus: 'PAUSED' },
    });

    expect(await i.directory.capacityScopes(account.id)).toEqual({
      accountId: account.id,
      agreementId: agreement.id,
      quotaGroupIds: [inner.id, outer.id],
      accountMaxConcurrency: 3,
      groupMaxConcurrency: { [inner.id]: null, [outer.id]: 9 },
      poolMaxConcurrency: { [open.id]: null, [narrow.id]: 6 },
      termEndsAt: account.currentTerm?.endsAt,
      overage: null, // no supplier profile
    });
    expect(await i.directory.capacityScopes('missing')).toBeNull();

    const routing = async () =>
      (await i.directory.accountSummaries([account.id]))[0]?.routingEnabled;
    expect(await routing()).toBe(true);
    await i.ok('POST', `/accounts/${account.id}/routing`, { enabled: false });
    expect(await routing()).toBe(false);
    // Before any account belongs to it, too.
    expect(await i.directory.quotaGroupExists((await group(agreement.id)).id)).toBe(true);
    expect(await i.directory.quotaGroupExists('missing')).toBe(false);
  });

  it('summarizes pools, with members of any state', async () => {
    const agreement = await approved(i);
    const [full, empty, closed] = [
      await pool(),
      await pool({ dedicatedWorkspaceId: workspaceId }),
      await pool(),
    ];
    for (const enabled of [true, false]) {
      const { id } = await newAccount(i, agreement.id);
      await i.ok('PUT', `/pools/${full.id}/members/${id}`, { enabled });
    }
    await i.ok('PATCH', `/pools/${empty.id}`, { status: 'PAUSED' });
    await i.ok('PATCH', `/pools/${closed.id}`, { status: 'ARCHIVED' });
    const named = await i.directory.pools([full.id, empty.id, closed.id, 'missing']);
    expect(new Map(named.map((row) => [row.id, row]))).toEqual(
      new Map([
        [full.id, summary(full, 'ACTIVE', null, 2)],
        [empty.id, summary(empty, 'PAUSED', workspaceId, 0)],
        [closed.id, summary(closed, 'ARCHIVED', null, 0)],
      ]),
    );
    const all = (await i.directory.pools()).map((row) => row.id);
    expect(all).toEqual(expect.arrayContaining([full.id, empty.id]));
    expect(all).not.toContain(closed.id);
    expect(await i.directory.pools([])).toEqual([]);
  });

  it('counts what depends on a connection', async () => {
    const providerId = `provider-${randomUUID()}`;
    expect(await i.directory.providerUsage(providerId)).toEqual({ accounts: 0, credentials: 0 });
    const agreement = await approved(i);
    const account = await activeAccount(i, agreement.id, { providerId });
    await newAccount(i, agreement.id, { providerId });
    expect(await i.directory.providerUsage(providerId)).toEqual({ accounts: 2, credentials: 1 });
    // The key of an archived account is still a key.
    await i.ok('POST', `/accounts/${account.id}/archive`, { reason: 'finished' });
    expect(await i.directory.providerUsage(providerId)).toEqual({ accounts: 1, credentials: 1 });
  });

  it('passes on the routing strategies an agreement permits', async () => {
    const any = await approved(i);
    const some = await approved(i, { permittedRoutingStrategies: ['PRIORITY', 'WEIGHTED'] });
    expect((await i.directory.agreement(any.id))?.permittedRoutingStrategies).toBeNull();
    expect((await i.directory.agreement(some.id))?.permittedRoutingStrategies).toEqual([
      'PRIORITY',
      'WEIGHTED',
    ]);
  });

  it('keeps quota groups inside one agreement and free of cycles', async () => {
    const [a, b] = [await approved(i), await approved(i)];
    const root = await group(a.id);
    const child = await group(a.id, { parentGroupId: root.id });
    const loop = await i.fails(400, 'PATCH', `/quota-groups/${root.id}`, {
      parentGroupId: child.id,
    });
    expect(loop.code).toBe('QUOTA_GROUP_CYCLE');
    await i.fails(400, 'PATCH', `/quota-groups/${root.id}`, { parentGroupId: root.id });
    await i.fails(400, 'POST', '/quota-groups', {
      agreementId: b.id,
      name: 'x',
      parentGroupId: root.id,
    });
    await expect(
      i.t.db
        .$executeRaw`UPDATE supply_quota_groups SET agreement_id = ${b.id} WHERE id = ${child.id}`,
    ).rejects.toThrow();
  });

  it('refuses members a pool must not have', async () => {
    const agreement = await approved(i);
    const account = await newAccount(i, agreement.id, { dedicatedWorkspaceId: workspaceId });
    const other = await createWorkspaceWith(i.t, await createUser(i.t));
    const put = (poolId: string) =>
      i.fails(409, 'PUT', `/pools/${poolId}/members/${account.id}`, {});
    const foreignSupplier = await newSupplier(i);
    expect((await put((await pool({ eligibleSupplierIds: [foreignSupplier.id] })).id)).code).toBe(
      'POOL_SUPPLIER',
    );
    expect((await put((await pool({ dedicatedWorkspaceId: other })).id)).code).toBe(
      'POOL_WORKSPACE',
    );
    const closed = await pool();
    await i.ok('PATCH', `/pools/${closed.id}`, { status: 'ARCHIVED' });
    expect((await put(closed.id)).code).toBe('POOL_CLOSED');
    await i.fails(400, 'POST', '/pools', { name: unique('P'), authorizedWorkspaceIds: ['nobody'] });
  });

  it('classifies a workspace', async () => {
    const before = await i.ok<SupplyWorkspaceProfileDto>(
      'GET',
      `/workspace-profiles/${workspaceId}`,
    );
    expect(before).toMatchObject({ segment: null, updatedAt: null });
    const input = { segment: 'enterprise', dataTags: ['eu'], dedicatedMode: 'DEDICATED_ONLY' };
    await i.ok('PUT', `/workspace-profiles/${workspaceId}`, input);
    expect(await i.directory.workspaceProfile(workspaceId)).toEqual({ workspaceId, ...input });
    await i.fails(404, 'PUT', '/workspace-profiles/nobody', input);
  });
});
