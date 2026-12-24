// The inventory with the real capacity and economics areas behind it: nothing replaced.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  SUPPLY_CONNECTION_PORT,
  SUPPLY_COST_PORT,
  type SupplyAccountDto,
  type SupplyConnectionPort,
  type SupplyCostPort,
  type SupplyTermDto,
} from '@muxai/contracts';
import { QuotaSyncService } from '../../../src/domains/supply/capacity/quota-sync.service.ts';
import {
  createUser,
  login,
  startTestApp,
  type SessionClient,
  type TestApp,
} from '../../identity/helpers.ts';
import { apiKey, BASE, DAY } from './harness.ts';

describe('inventory with the real ports', () => {
  let t: TestApp;
  let operator: SessionClient;
  beforeAll(async () => {
    t = await startTestApp();
    operator = await login(t, await createUser(t, { isPlatformOperator: true }));
  });
  afterAll(async () => {
    await t.app.close();
  });
  const ok = async <T>(method: 'POST' | 'PUT' | 'GET', path: string, body?: object) => {
    const res = await operator.request(method, `${BASE}${path}`, body);
    expect([200, 201], `${method} ${path}: ${res.body}`).toContain(res.statusCode);
    return res.json<{ data: T }>().data;
  };
  const at = (days: number) => new Date(Date.now() + days * DAY).toISOString();

  it('books the expenses of a term once and archives a free account', async () => {
    const supplier = await ok<{ id: string }>('POST', '/suppliers', {
      name: `Real ${randomUUID()}`,
      billingCurrency: 'EUR',
    });
    const agreement = await ok<{ id: string }>('POST', '/agreements', {
      supplierId: supplier.id,
      name: 'Real',
    });
    const { id } = await ok<SupplyAccountDto>('POST', '/accounts', {
      displayName: 'Real',
      agreementId: agreement.id,
      providerId: `provider-${randomUUID()}`,
      supplyType: 'SUBSCRIPTION_CAPACITY',
    });
    await ok('PUT', `/accounts/${id}/credential`, apiKey());
    const term = await ok<SupplyTermDto>('POST', `/accounts/${id}/terms`, {
      startsAt: at(-1),
      endsAt: at(29),
      purchasedAt: at(-1),
      currency: 'EUR',
      rateToUsd: '1.1',
      price: '20',
      procurementTax: '2',
      initialVerification: '1',
      repeatedVerification: '1',
    });
    // (20 + 2 + 1 + 1) EUR at 1.1
    expect(term.landedCost).toBe('26.400000000');
    const costs = t.app.get<SupplyCostPort>(SUPPLY_COST_PORT);
    expect((await costs.termLandedCosts([term.id])).get(term.id)).toBe(26_400_000_000n);
    const archived = await ok<SupplyAccountDto>('POST', `/accounts/${id}/archive`, {
      reason: 'test over',
    });
    expect(archived.state).toBe('ARCHIVED');
    expect((await costs.termLandedCosts([term.id])).get(term.id)).toBe(26_400_000_000n);
  });

  it('shows a synchronization that the job has made, alone and in the list', async () => {
    const supplier = await ok<{ id: string }>('POST', '/suppliers', {
      name: `Synced ${randomUUID()}`,
      billingCurrency: 'EUR',
    });
    const agreement = await ok<{ id: string }>('POST', '/agreements', {
      supplierId: supplier.id,
      name: 'Synced',
    });
    const group = await ok<{ id: string }>('POST', '/quota-groups', {
      agreementId: agreement.id,
      name: 'Shared',
    });
    const account = (extra: object = {}) =>
      ok<SupplyAccountDto>('POST', '/accounts', {
        displayName: `Synced ${randomUUID()}`,
        agreementId: agreement.id,
        providerId: `provider-${randomUUID()}`,
        supplyType: 'SUBSCRIPTION_CAPACITY',
        ...extra,
      });
    const { id } = await account({ quotaGroupId: group.id });
    const { id: sibling } = await account({ quotaGroupId: group.id });
    const { id: apart } = await account();
    await t.db.supplyAccount.update({ where: { id }, data: { state: 'ACTIVE' } });
    await ok('POST', '/quota-definitions', {
      scope: 'QUOTA_GROUP',
      scopeId: group.id,
      unit: 'REQUESTS',
      window: { kind: 'FIXED', seconds: 86_400 * 365 },
      allowance: '1000',
      supplierKey: 'shared',
      syncExpected: true,
      staleAfterSeconds: 3_600,
    });
    const syncs = async (accountId: string) => {
      const one = await ok<SupplyAccountDto>('GET', `/accounts/${accountId}`);
      const list = await ok<SupplyAccountDto[]>('GET', `/accounts?agreementId=${agreement.id}`);
      const listed = list.find((entry) => entry.id === accountId);
      expect(listed?.lastSyncAt).toBe(one.lastSyncAt);
      return [one.lastQuotaSyncAt, one.lastSyncAt];
    };
    expect(await syncs(id)).toEqual([null, null]);

    const reportedAt = t.clock.now().toISOString();
    Object.assign(t.app.get<SupplyConnectionPort>(SUPPLY_CONNECTION_PORT), {
      fetchQuota: (asked: string) =>
        Promise.resolve(
          asked === id
            ? {
                supported: true,
                value: {
                  source: 'supplier',
                  reportedAt,
                  windows: [
                    {
                      key: 'shared',
                      unit: 'REQUESTS',
                      shared: true,
                      consumed: 3n,
                      allowance: 1_000n,
                      resetsAt: null,
                    },
                  ],
                },
              }
            : { supported: false, reason: 'no report' },
        ),
    });
    await t.app.get(QuotaSyncService).run();
    expect(await syncs(id)).toEqual([reportedAt, reportedAt]);
    // The limit is shared, and so is what is known about it.
    expect(await syncs(sibling)).toEqual([reportedAt, reportedAt]);
    expect(await syncs(apart)).toEqual([null, null]);
  });
});
