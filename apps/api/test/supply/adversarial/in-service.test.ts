// The overview says which accounts are in service, the router decides who serves. They read the same
// facts with different code: every combination of them has to come to the same answer, at the
// instant a term or an agreement begins or ends as well.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  AGREEMENT_STATUSES,
  SUPPLY_ACCOUNT_STATES,
  SUPPLY_DIRECTORY_PORT,
  SUPPLY_NO_RATE_MODEL_ID,
  type AgreementView,
  type SupplyAccountSummary,
  type SupplyDirectoryPort,
  type SupplyOverviewDto,
  type SupplySourceRef,
  type SupplySourceView,
  type SupplyWorkspaceProfile,
} from '@muxai/contracts';
import { supplyRejection } from '@muxai/gateway';
import { AccountStateService } from '../../../src/domains/supply/capacity/account-state.service.ts';
import { notInServiceReasons } from '../../../src/domains/supply/economics/in-service.ts';
import { ServiceFactsLookup } from '../../../src/domains/supply/economics/service-facts.ts';
import { at, MODEL, SMALL_MODEL, World, type Customer } from './world.ts';

const NOW = new Date('2026-06-15T12:00:00.000Z');
const near = [null, -1, 0, 1].map((ms) =>
  ms === null ? null : new Date(NOW.getTime() + ms).toISOString(),
);

it('comes to the same answer as the router for every combination of facts', () => {
  const source = { supplyType: 'SUBSCRIPTION_CAPACITY', accountId: 'a' } as SupplySourceRef;
  const workspace: SupplyWorkspaceProfile = {
    workspaceId: 'w',
    segment: null,
    dataTags: [],
    dedicatedMode: 'SHARED_ONLY',
  };
  const differ = new Set<string>();
  let compared = 0;
  let inService = 0;
  for (const status of AGREEMENT_STATUSES)
    for (const validFrom of near)
      for (const validTo of near)
        for (const state of SUPPLY_ACCOUNT_STATES)
          for (const routingEnabled of [true, false])
            // The directory names a term only while it runs.
            for (const termEndsAt of [null, near[3]!, '2027-01-01T00:00:00.000Z']) {
              const agreement = {
                id: 'g',
                status,
                validFrom,
                validTo,
                apiDistributionAllowed: true,
                studioUseAllowed: true,
                capacitySharing: 'UNRESTRICTED',
                customerScope: 'ANY',
                permittedSegments: [],
                permittedWorkspaceIds: [],
                dataRequirements: [],
                permittedRoutingStrategies: null,
                documentRef: 'DOC-1',
                approvedBy: 'operator',
                approvedAt: '2026-01-01T00:00:00.000Z',
              } as unknown as AgreementView;
              const facts = { routingEnabled, termEndsAt, dedicatedWorkspaceId: null };
              const refusal = supplyRejection(
                source,
                {
                  workspace,
                  agreement,
                  view: {
                    ...facts,
                    supplyType: 'SUBSCRIPTION_CAPACITY',
                    accountId: 'a',
                    accountState: state,
                    hasCredential: true,
                    supportedModelIds: null,
                    agreement,
                    pool: {
                      poolStatus: 'ACTIVE',
                      memberEnabled: true,
                      dedicatedWorkspaceId: null,
                      authorizedWorkspaceIds: null,
                      sharedOverflowAllowed: false,
                      modelIds: null,
                      allowDegraded: true,
                    },
                  } as unknown as SupplySourceView,
                },
                { at: NOW, surface: 'api', workspaceId: 'w', modelId: 'm' },
              );
              const summary = {
                ...facts,
                state,
                termStartsAt: termEndsAt && '2026-06-01T00:00:00.000Z',
              } as SupplyAccountSummary;
              const reasons = notInServiceReasons(summary, agreement, undefined, NOW);
              compared += 1;
              if (reasons.length === 0) inService += 1;
              if ((refusal === null) !== (reasons.length === 0)) differ.add(state);
            }
  expect(compared).toBe(6 * 4 * 4 * 14 * 2 * 3);
  expect(inService).toBeGreaterThan(0);
  // The router leaves this state to the engine, which knows the reset before the state shows it;
  // the next test says for how long they differ.
  expect([...differ]).toEqual(['QUOTA_EXHAUSTED']);
});

describe('on the running application', () => {
  let w: World;
  let customer: Customer;
  beforeAll(async () => {
    w = await World.start();
    customer = await w.customer();
  });
  afterEach(async () => {
    w.t.clock.reset();
    await w.control.clock({ reset: true });
    await w.retireAll();
  });
  afterAll(async () => {
    await w.stop();
  });

  const served = async () => (await w.chat(customer)).statusCode === 200;
  const reasonsOf = async (id: string): Promise<string[]> => {
    const { accounts } = await w.ok<SupplyOverviewDto>('GET', '/overview');
    return accounts.notInService.find((entry) => entry.accountId === id)?.reasons ?? [];
  };
  const both = async (id: string) => [await served(), await reasonsOf(id)];

  it('follows every switch of the operator, in both directions', async () => {
    const agreementId = await w.agreement(await w.supplierId());
    const poolId = await w.pool([customer.workspaceId]);
    const top = await w.ok('POST', '/quota-groups', { agreementId, name: 'top' });
    const sub = await w.ok('POST', '/quota-groups', {
      agreementId,
      name: 'sub',
      parentGroupId: top.id,
    });
    const id = await w.account({
      agreementId,
      poolId,
      account: { quotaGroupId: sub.id },
      termEndsAt: at(1 / 24),
    });
    expect(await both(id)).toEqual([true, []]);
    const routing = (enabled: boolean) => w.ok('POST', `/accounts/${id}/routing`, { enabled });
    await routing(false);
    expect(await both(id)).toEqual([false, ['ROUTING_OFF']]);
    await routing(true);
    const to = (state: string) =>
      w.ok('POST', `/accounts/${id}/transition`, { to: state, reason: 'their maintenance' });
    await to('MAINTENANCE');
    expect(await both(id)).toEqual([false, ['ACCOUNT_STATE']]);
    await to('ACTIVE');
    for (const [scope, scopeId] of [
      ['ACCOUNT', id],
      ['QUOTA_GROUP', sub.id],
      ['QUOTA_GROUP', top.id],
      ['AGREEMENT', agreementId],
    ] as const) {
      const hold = await w.ok('POST', '/holds', { scope, scopeId, detail: 'they called' });
      expect([scope, ...(await both(id))]).toEqual([scope, false, ['ENFORCEMENT_HOLD']]);
      await w.ok('POST', `/holds/${hold.id}/lift`, { reason: 'reviewed with them' });
      expect([scope, ...(await both(id))]).toEqual([scope, true, []]);
    }
    await w.advance(3_600_000);
    expect(await both(id)).toEqual([false, ['NO_CURRENT_TERM']]);
  });

  it('catches up with a quota that came back at the next sweep', async () => {
    const theirs = { key: 'theirs', unit: 'REQUESTS', kind: 'FIXED', allowance: 1 } as const;
    // Began a minute ago: the turn of an hour never comes between the two requests.
    const anchor = new Date(w.t.clock.now().getTime() - 60_000).toISOString();
    const { accounts } = await w.supply(customer, 1, {
      supplier: { windows: [{ ...theirs, sizeSeconds: 3_600, anchor }] },
    });
    const id = accounts[0]!;
    expect([await served(), await served()]).toEqual([true, false]);
    expect(await reasonsOf(id)).toEqual(['ACCOUNT_STATE']);
    await w.advance(3_600_000);
    // The router does not wait for the state; the overview errs on the side of less capacity.
    expect(await both(id)).toEqual([true, ['ACCOUNT_STATE']]);
    await w.t.app.get(AccountStateService).refresh([id]);
    expect(await reasonsOf(id)).toEqual([]);
    expect(await w.accepted([id])).toBe(2);
  });

  it('agrees with the router about every state of two pools and of the account in them', async () => {
    const agreementId = await w.agreement(await w.supplierId());
    const pools = [await w.pool([customer.workspaceId]), await w.pool([customer.workspaceId])];
    const id = await w.account({ agreementId, poolId: pools[0]! });
    await w.ok('PUT', `/pools/${pools[1]}/members/${id}`, {});
    const directory = w.t.app.get<SupplyDirectoryPort>(SUPPLY_DIRECTORY_PORT, { strict: false });
    const lookup = w.t.app.get(ServiceFactsLookup);
    const source = { supplyType: 'SUBSCRIPTION_CAPACITY', accountId: id } as SupplySourceRef;
    const places = ['ACTIVE', 'PAUSED', 'ARCHIVED'].flatMap((status) =>
      [true, false].flatMap((enabled) =>
        [true, false].map((allowDegraded) => ({ status, enabled, allowDegraded })),
      ),
    ) as { status: 'ACTIVE' | 'PAUSED' | 'ARCHIVED'; enabled: boolean; allowDegraded: boolean }[];
    const place = async (index: number, { enabled, ...pool }: (typeof places)[number]) => {
      const poolId = pools[index]!;
      await w.t.db.supplyPool.update({ where: { id: poolId }, data: pool });
      await w.t.db.supplyPoolMember.updateMany({ where: { poolId }, data: { enabled } });
    };
    const differ: unknown[] = [];
    const seen = { in: 0, out: 0 };
    try {
      for (const state of ['ACTIVE', 'EXPIRING', 'DEGRADED', 'MAINTENANCE'] as const) {
        await w.t.db.supplyAccount.update({ where: { id }, data: { state } });
        for (const one of places) {
          await place(0, one);
          for (const two of places) {
            await place(1, two);
            const now = w.t.clock.now();
            const criteria = {
              at: now,
              surface: 'api' as const,
              workspaceId: customer.workspaceId,
              modelId: MODEL,
            };
            const { workspace, sources } = await directory.sourcesFor({
              ...criteria,
              providerIds: [w.providerId],
              accountIds: [id],
            });
            const usable = sources.some(
              (view) =>
                supplyRejection(
                  source,
                  { workspace, agreement: view.agreement, view },
                  criteria,
                ) === null,
            );
            const [summary] = await directory.accountSummaries([id]);
            const facts = await lookup.of([summary!], now);
            const agreement = await directory.agreement(agreementId);
            const reasons = notInServiceReasons(summary!, agreement, undefined, now, facts.get(id));
            seen[usable ? 'in' : 'out'] += 1;
            if (usable !== (reasons.length === 0)) differ.push({ state, one, two, reasons });
          }
        }
      }
    } finally {
      for (const index of [0, 1])
        await place(index, { status: 'PAUSED', enabled: true, allowDegraded: false });
    }
    expect(differ).toEqual([]);
    // 2 of 12 places are open, 1 of them for a degraded account: 2 x (144 - 100) + (144 - 121).
    expect(seen).toEqual({ in: 111, out: 465 });
  }, 60_000);

  it('knows an account whose connection or key is gone', async () => {
    const [id, keyless] = (await w.supply(customer, 2)).accounts as [string, string];
    await w.t.db.supplyAccount.update({ where: { id }, data: { providerId: 'gone' } });
    await w.ok('DELETE', `/accounts/${keyless}/credential`);
    expect(await served()).toBe(false);
    expect(await reasonsOf(id)).toEqual(['CONNECTION_DISABLED']);
    expect(await reasonsOf(keyless)).not.toEqual([]);
  });

  it('needs a rate that is in force and prices a model', async () => {
    const id = (await w.supply(customer, 1)).accounts[0]!;
    const serves = async (model: string) => (await w.chat(customer, { model })).statusCode === 200;
    const all = async () => [await serves(MODEL), await serves(SMALL_MODEL), await reasonsOf(id)];
    const { sequence: _, ...first } = await w.t.db.supplyCostRate.findFirstOrThrow({
      where: { accountId: id },
    });
    const version = async (versionId: string, modelIds: (string | null)[], validFrom: Date) => {
      await w.t.db.supplyCostRate.createMany({
        data: modelIds.map((modelId, i) => ({
          ...first,
          id: `${versionId}-${id}-${i}`,
          versionId: `${versionId}-${id}`,
          modelId,
          validFrom,
          // Far below the price of either model.
          ...{ input: 1n, cachedInput: 1n, cacheWrite: 1n, output: 1n },
        })),
      });
    };
    const now = () => w.t.clock.now();
    await version('marker', [SUPPLY_NO_RATE_MODEL_ID], now());
    expect(await all()).toEqual([false, false, ['NO_PLANNING_RATE']]);
    // One model has a price: the account can sell something.
    await version('beside', [SUPPLY_NO_RATE_MODEL_ID, MODEL], now());
    expect(await all()).toEqual([true, false, []]);
    await version('marker-again', [SUPPLY_NO_RATE_MODEL_ID], now());
    await version('later', [null], new Date(now().getTime() + 3_600_000));
    expect(await all()).toEqual([false, false, ['NO_PLANNING_RATE']]);
    await w.advance(3_600_000);
    expect(await all()).toEqual([true, true, []]);
  });
});
