// Every write of the inventory on a pool of one connection: inside a transaction nothing may ask
// for a second one. The capacity and economics areas are the real ones.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  EVENT_BUS,
  SUPPLY_CAPACITY_PORT,
  type SupplierAgreementDto,
  type SupplyAccountDto,
  type SupplyBulkResultDto,
  type SupplyCapacityPort,
  type SupplyConnectionDto,
  type SupplyImportResultDto,
  type SupplyPlanDto,
  type SupplyPoolDto,
  type SupplyQuotaGroupDto,
} from '@muxai/contracts';
import type { InProcessEventBus } from '../../../src/common/events/in-process-event-bus.ts';
import { AccountsService } from '../../../src/domains/supply/inventory/accounts.service.ts';
import * as connections from '../../../src/domains/supply/inventory/connections.controller.ts';
import * as controllers from '../../../src/domains/supply/inventory/inventory.controller.ts';
import { SupplyExpiryJob } from '../../../src/domains/supply/jobs/inventory/expiry.job.ts';
import { SupplyIdentityJob } from '../../../src/domains/supply/jobs/inventory/identity.job.ts';
import { createWorkspaceWith } from '../../identity/helpers.ts';
import { unservedWrites } from '../../single-connection.ts';
import {
  activeAccount,
  apiKey,
  approved,
  DAY,
  newAccount,
  newAgreement,
  newSupplier,
  startInventory,
  term,
  unique,
  type Inventory,
} from './harness.ts';

const reason = 'reviewed by an operator';
const takeOver = { reason: 'the subscription continues here' };

describe('inventory on a single database connection', () => {
  let i: Inventory;
  let agreement: SupplierAgreementDto;
  let workspaceId: string;
  const providerId = `provider-${randomUUID()}`;
  beforeAll(async () => {
    i = await startInventory({ singleConnection: true });
    agreement = await approved(i);
    workspaceId = await createWorkspaceWith(i.t, i.actor);
  });
  afterAll(async () => {
    await i.t.app.close();
  });
  const active = (extra: object = {}) => activeAccount(i, agreement.id, { providerId, ...extra });
  const patch = (id: string, body: object) =>
    i.ok<SupplyAccountDto>('PATCH', `/accounts/${id}`, body);
  const group = (extra: object = {}) =>
    i.ok<SupplyQuotaGroupDto>('POST', '/quota-groups', {
      agreementId: agreement.id,
      name: unique('G'),
      ...extra,
    });

  it('stalls on a query that goes past the open transaction', async () => {
    const { db } = i.t;
    const past = db.$transaction(() => db.supplier.count(), { timeout: 300 });
    await expect(past).rejects.toMatchObject({ code: 'P2028' });
    expect(await db.$transaction((tx) => tx.supplier.count())).toBeGreaterThan(0);
  });

  it('suppliers, plans, agreements', async () => {
    const supplier = await newSupplier(i);
    await i.ok('PATCH', `/suppliers/${supplier.id}`, { name: unique('Renamed') });
    const plan = await i.ok<SupplyPlanDto>('POST', '/plans', {
      supplierId: supplier.id,
      name: 'Plan',
      billingCycle: 'MONTHLY',
      currency: 'EUR',
    });
    await i.ok('PATCH', `/plans/${plan.id}`, { archived: true });
    const { id } = await newAgreement(i, { permittedWorkspaceIds: [workspaceId] }, supplier.id);
    const { version } = await i.ok<SupplierAgreementDto>('PATCH', `/agreements/${id}`, {
      name: unique('Renamed'),
    });
    await i.ok('POST', `/agreements/${id}/submit`);
    await i.ok('POST', `/agreements/${id}/approve`, {
      version,
      documentRef: 'DOC-2026-002',
      attestation: 'I read the signed contract and it covers this use.',
    });
    await i.ok('POST', `/agreements/${id}/suspend`, { reason });
    await i.ok('POST', `/agreements/${id}/terminate`, { reason });
  });

  it('accounts from the first entry to the archive', async () => {
    const plan = await i.ok<SupplyPlanDto>('POST', '/plans', {
      supplierId: agreement.supplierId,
      name: unique('Plan'),
      billingCycle: 'MONTHLY',
      currency: 'EUR',
    });
    const { id } = await active({
      planId: plan.id,
      quotaGroupId: (await group()).id,
      dedicatedWorkspaceId: workspaceId,
      supplierAccountReference: unique('ref'),
    });
    await patch(id, { supplierAccountReference: unique('ref'), notes: 'checked' });
    await i.ok('POST', `/accounts/${id}/routing`, { enabled: true });
    await i.ok('POST', `/accounts/${id}/verify`);
    Object.assign((i.t.app.get(AccountsService) as unknown as { connection: object }).connection, {
      fetchQuota: () =>
        Promise.resolve({
          supported: true,
          value: { source: 'supplier', reportedAt: i.at(0), windows: [] },
        }),
    });
    await i.ok('POST', `/accounts/${id}/refresh-quota`);
    await i.ok('POST', `/accounts/${id}/renewals`, {
      ...term(i),
      startsAt: undefined,
      endsAt: i.at(60 * DAY),
    });
    await i.ok('DELETE', `/accounts/${id}/credential`);
    await i.ok('POST', `/accounts/${id}/archive`, { reason });

    const moved = await newAccount(i, agreement.id);
    await i.ok('PUT', `/accounts/${moved.id}/credential`, apiKey());
    await patch(moved.id, { providerId });
  });

  it('takes over the key and the reference of a former account', async () => {
    const shared = (await group()).id;
    const [first, second] = [await active({ quotaGroupId: shared }), await active()];
    const reference = unique('ref');
    // Both had the reference, gave it up and are archived.
    await patch(first.id, { supplierAccountReference: reference });
    await patch(first.id, { supplierAccountReference: null });
    const key = apiKey();
    await i.ok('PUT', `/accounts/${first.id}/credential`, key);
    const { credentialId } = await i.t.db.supplyAccount.findUniqueOrThrow({
      where: { id: first.id },
    });
    await i.ok('POST', `/accounts/${first.id}/archive`, { reason });
    await patch(second.id, { quotaGroupId: shared, supplierAccountReference: reference });
    await patch(second.id, { supplierAccountReference: null });
    await i.ok('POST', `/accounts/${second.id}/archive`, { reason });

    const next = await newAccount(i, agreement.id, {
      providerId,
      supplierAccountReference: reference,
    });
    await i.ok('POST', `/accounts/${next.id}/credential/link`, { credentialId, takeOver });
    const other = await newAccount(i, agreement.id, { providerId });
    await patch(next.id, { supplierAccountReference: null });
    await i.ok('POST', `/accounts/${next.id}/archive`, { reason });
    await patch(other.id, { supplierAccountReference: reference });
    await i.ok('PUT', `/accounts/${other.id}/credential`, { ...key, takeOver });
  });

  it('changes the group, the connection and the reference of a former account in one edit', async () => {
    const top = (await group()).id;
    const [from, to] = [await group({ parentGroupId: top }), await group({ parentGroupId: top })];
    const reference = unique('ref');
    const former = await active({ quotaGroupId: from.id });
    await patch(former.id, { supplierAccountReference: reference });
    await patch(former.id, { supplierAccountReference: null });
    await i.ok('POST', `/accounts/${former.id}/archive`, { reason });
    const live = await active({ quotaGroupId: from.id, supplierAccountReference: unique('own') });
    const edit = { quotaGroupId: to.id, supplierAccountReference: reference };
    expect(await patch(live.id, edit)).toMatchObject(edit);

    // The same with a key: a new account under the group takes it over, then moves on.
    const key = apiKey();
    await i.ok('PUT', `/accounts/${live.id}/credential`, key);
    await patch(live.id, { supplierAccountReference: null });
    await i.ok('POST', `/accounts/${live.id}/archive`, { reason });
    const next = await newAccount(i, agreement.id, { quotaGroupId: from.id });
    await i.ok('PUT', `/accounts/${next.id}/credential`, { ...key, takeOver });
    const last = { quotaGroupId: null, supplierAccountReference: reference, providerId };
    expect(await patch(next.id, last)).toMatchObject({ ...last, credentialId: null });
  });

  it('moves out of a quota group while requests reserve on it', async () => {
    const top = await group();
    const inner = await group({ parentGroupId: top.id });
    await i.ok('PATCH', `/quota-groups/${inner.id}`, { parentGroupId: null });
    await i.ok('PATCH', `/quota-groups/${inner.id}`, { parentGroupId: top.id });
    const account = await active({ quotaGroupId: inner.id });
    await i.ok('POST', '/quota-definitions', {
      scope: 'ACCOUNT',
      scopeId: account.id,
      unit: 'REQUESTS',
      window: { kind: 'FIXED', seconds: 3600 },
      allowance: '1000',
    });
    const capacity = i.t.app.get<SupplyCapacityPort>(SUPPLY_CAPACITY_PORT);
    const request = async () => {
      const result = await capacity.reserve({
        source: {
          routeId: 'route',
          providerId,
          accountId: account.id,
          poolId: null,
          agreementId: agreement.id,
          supplyType: 'SUBSCRIPTION_CAPACITY',
          costBasis: 'FIXED_CAPACITY',
        },
        requestId: randomUUID(),
        attempt: 1,
        modelId: 'model-a',
        workspaceId,
        estimate: { requests: 1, inputTokens: 1, maxOutputTokens: 1 },
        holdForMs: 60_000,
      });
      if (!result.ok) throw new Error(`not reserved: ${JSON.stringify(result)}`);
      await capacity.release(result.reservationId, 'test');
    };
    const move = (path: string, body: object) =>
      i.operator.request('PATCH', `/api/admin/supply${path}`, body);
    const [, ...edits] = await Promise.all([
      Promise.all(Array.from({ length: 25 }, request)),
      move(`/quota-groups/${inner.id}`, { parentGroupId: null }),
      move(`/accounts/${account.id}`, { quotaGroupId: null }),
    ]);
    // Refused only for a request that runs at that moment.
    for (const { statusCode } of edits) expect([200, 409]).toContain(statusCode);
    await patch(account.id, { quotaGroupId: null });
    await i.ok('PATCH', `/quota-groups/${inner.id}`, { parentGroupId: null });
  });

  it('import, bulk, pools, profiles, settings', async () => {
    const quotaGroupId = (await group()).id;
    const row = {
      supplierAccountReference: unique('ref'),
      displayName: 'Imported',
      agreementId: agreement.id,
      providerId: 'provider-x',
      supplyType: 'SUBSCRIPTION_CAPACITY',
      quotaGroupId,
      dedicatedWorkspaceId: workspaceId,
      termStartsAt: i.at(-DAY),
      termEndsAt: i.at(20 * DAY),
      purchasedAt: i.at(-DAY),
      currency: 'EUR',
      rateToUsd: '1.1',
      price: '20',
    };
    const csv = [Object.keys(row), Object.values(row)].map((cells) => cells.join(',')).join('\n');
    for (const dryRun of [true, false]) {
      const { created, rows } = await i.ok<SupplyImportResultDto>('POST', '/accounts/import', {
        csv,
        dryRun,
      });
      expect(created, JSON.stringify(rows)).toBe(1);
    }

    const pool = await i.ok<SupplyPoolDto>('POST', '/pools', {
      name: unique('Pool'),
      authorizedWorkspaceIds: [workspaceId],
      eligibleSupplierIds: [agreement.supplierId],
    });
    await i.ok('PATCH', `/pools/${pool.id}`, { maxConcurrency: 5 });
    const { id } = await active();
    await i.ok('PUT', `/pools/${pool.id}/members/${id}`, { weight: 1, priority: 1, enabled: true });
    await i.ok('DELETE', `/pools/${pool.id}/members/${id}`);
    for (const action of [
      { action: 'add_to_pool', poolId: pool.id },
      { action: 'remove_from_pool', poolId: pool.id },
      { action: 'enable_routing' },
      { action: 'disable_routing' },
      { action: 'set_warning_days', warningDays: [40] },
      { action: 'transition', to: 'MAINTENANCE', reason },
      { action: 'archive', reason },
    ])
      expect(
        await i.ok<SupplyBulkResultDto>('POST', '/accounts/bulk', { ...action, accountIds: [id] }),
        action.action,
      ).toMatchObject({ succeeded: 1, failed: 0 });

    await i.ok('PUT', `/workspace-profiles/${workspaceId}`, {
      segment: 'enterprise',
      dataTags: ['eu'],
      dedicatedMode: 'SHARED_ONLY',
    });
    await i.ok('PUT', '/renewals/settings', { warningDays: [14, 7, 3, 1] });
  });

  it('jobs: expiry with its notices, identity backfill', async () => {
    const { id } = await active({ warningDays: [40] });
    await i.t.app.get(SupplyExpiryJob).run();
    expect((await i.ok<SupplyAccountDto>('GET', `/accounts/${id}`)).state).toBe('EXPIRING');
    expect(
      await i.t.db.supplyExpiryNotice.count({
        where: { term: { accountId: id }, announced: true, deliveredAt: null },
      }),
    ).toBe(0);
    await i.t.app.get(SupplyIdentityJob).run();
    await i.t.app.get<InProcessEventBus>(EVENT_BUS).drain();
  });

  it('connections, with an account behind them', async () => {
    const modelId = unique('synthetic-').replace(' ', '');
    await i.t.db.aiModel.create({
      data: { id: modelId, displayName: modelId, capabilities: {}, demo: true },
    });
    const { id: agreementId } = await approved(i, { overflowCap: '20' });
    const { id } = await i.ok<SupplyConnectionDto>('POST', '/connections', {
      name: unique('Connection'),
      agreementId,
      profileId: 'synthetic-contracted-bundle',
      profileVersion: 1,
      commercialMode: 'BUNDLE',
      accessMethod: 'PROGRAMMATIC_CREDENTIAL',
    });
    await i.ok('PATCH', `/connections/${id}`, { commercialMode: 'HYBRID' });
    await i.ok('PUT', `/connections/${id}/models`, {
      models: [{ modelId, upstreamModel: 'synthetic-bundle-chat', enabled: true }],
    });
    const account = await activeAccount(i, agreementId, {
      providerId: id,
      supplierAccountReference: unique('org'),
    });
    await i.ok('POST', `/accounts/${account.id}/routing`, { enabled: true });
    await i.ok('POST', `/connections/${id}/enabled`, { enabled: true });
    await i.ok('POST', `/agreements/${agreementId}/suspend`, { reason });
    await i.ok('GET', `/accounts/${account.id}/service`);
    await i.ok('POST', `/connections/${id}/enabled`, { enabled: false });
  });

  it('has covered every write the inventory offers', () => {
    expect(unservedWrites(i.t, Object.keys({ ...controllers, ...connections }))).toEqual([]);
  });
});
