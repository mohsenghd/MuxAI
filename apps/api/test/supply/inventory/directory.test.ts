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
  const sources = (providerId: string, modelId = 'model-a') =>
    i.directory.sourcesFor({
      providerIds: [providerId],
      modelId,
      workspaceId,
      surface: 'api',
      at: i.t.clock.now(),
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
      termEndsAt: account.currentTerm?.endsAt,
    });
    expect(await i.directory.capacityScopes('missing')).toBeNull();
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
