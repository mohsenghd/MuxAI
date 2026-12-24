// What the seller says against what MuxAI counted: usage beyond the tolerance, and balances that
// fall below an operator's figure. Each is told once, not with every synchronization.
import { describe, expect, it } from 'vitest';
import type { AccountQuotaDto, DomainEvent, SessionPrincipal } from '@muxai/contracts';
import { accountQuotaSchema, quotaReconciliationSchema } from '@muxai/contracts';
import { supplierProfiles } from '@muxai/gateway';
import { define, MINUTE, request, serve, uid, usage, useEngine, windowOf } from './harness.ts';

const { world, engine } = useEngine();
const operator: SessionPrincipal = {
  kind: 'session',
  userId: 'op',
  sessionId: 'session',
  workspaceId: 'ws',
  role: 'ADMIN',
  isPlatformOperator: true,
  workspaceIsReseller: false,
};
async function call<T>(method: 'GET' | 'POST' | 'PUT', url: string, payload?: object): Promise<T> {
  const res = await engine().app.inject({
    method,
    url: `/api/admin/supply/${url}`,
    headers: { 'x-test-principal': JSON.stringify(operator) },
    ...(payload ? { payload } : {}),
  });
  expect([200, 201], res.body).toContain(res.statusCode);
  return res.json<{ data: T }>().data;
}
const told = <T extends DomainEvent['type']>(type: T) =>
  world.events.filter((event): event is Extract<DomainEvent, { type: T }> => event.type === type);
const run = (job: string) => world.jobs.get(job)!({ id: 'x', data: {} } as never);

describe('a usage report', () => {
  /** An account with 1,000 tokens counted by MuxAI and a tolerance of 1%. */
  async function counted(over: object = {}, scopes: Parameters<typeof world.account>[0] = {}) {
    const account = world.account(scopes);
    const { id } = await define(engine().db, {
      scopeId: account,
      unit: 'TOKENS_TOTAL',
      allowance: 10_000n,
      windowSeconds: 30 * 86_400,
      anchorAt: world.now,
      supplierKey: 'month',
      syncExpected: true,
      staleAfterSeconds: 600,
      reportToleranceBps: 100,
      ...over,
    });
    await serve(engine().capacity, account, usage({ inputTokens: 1_000 }));
    return { account, id };
  }
  /** The worker fetches it. */
  const report = async (account: string, consumed: bigint, shared = false) => {
    world.advance(10 * MINUTE);
    world.supplierReports.set(account, {
      supported: true,
      value: {
        source: 'supplier',
        reportedAt: world.now.toISOString(),
        windows: [
          { key: 'month', unit: 'TOKENS_TOTAL', allowance: null, consumed, resetsAt: null, shared },
        ],
      },
    });
    await run('supply.quota-sync');
  };

  it('within the tolerance is recorded and tells nobody; one beyond it is told', async () => {
    const { account, id } = await counted();
    await report(account, 1_000n);
    expect(await engine().db.supplyReconciliation.count()).toBe(0);
    await report(account, 1_010n);
    expect(told('supply.usage_difference')).toEqual([]);
    await report(account, 1_022n); // 12 more than 1,010
    const rows = await call<unknown[]>('GET', `reconciliations?accountId=${account}`);
    const [second, first] = rows.map((row) => quotaReconciliationSchema.parse(row));
    expect(first).toMatchObject({ difference: '10', beyondTolerance: false, adopted: true });
    expect(second).toMatchObject({ difference: '12', beyondTolerance: true, adopted: true });
    expect(told('supply.usage_difference')).toMatchObject([
      { accountId: account, definitionId: id, reconciliationId: second!.id, adopted: true },
    ]);
    // Adopted: the next report agrees again.
    await report(account, 1_022n);
    expect(told('supply.usage_difference')).toHaveLength(1);
  });

  it('that goes on disagreeing is told once, and again after it agreed in between', async () => {
    const { account, id } = await counted({ renews: false });
    const events = () => told('supply.usage_difference').length;
    for (let i = 0; i < 4; i += 1) await report(account, 400n);
    expect(events()).toBe(1);
    // Every report leaves its row, though.
    expect(await engine().db.supplyReconciliation.count()).toBe(4);
    await report(account, 1_000n);
    await report(account, 500n);
    expect(events()).toBe(2);
    expect((await windowOf(engine().capacity, account, id)).consumed).toBe(1_000n);
  });

  it('never gives a bundle back what MuxAI counted; an operator can', async () => {
    const { account, id } = await counted({ renews: false, allowance: 1_000n });
    const window = () => windowOf(engine().capacity, account, id);
    await report(account, 200n);
    expect(await window()).toMatchObject({ consumed: 1_000n, available: 0n, stale: false });
    expect(told('supply.usage_difference')).toMatchObject([{ adopted: false }]);
    expect((await engine().capacity.reserve(request(account))).ok).toBe(false);
    await call('POST', `accounts/${account}/snapshots`, {
      definitionId: id,
      consumed: '200',
      asOf: world.now.toISOString(),
      reason: 'the usage page of the seller',
    });
    expect((await window()).consumed).toBe(1_000n); // not newer than the report: history only
    world.advance(MINUTE);
    await call('POST', `accounts/${account}/snapshots`, {
      definitionId: id,
      consumed: '200',
      asOf: world.now.toISOString(),
      reason: 'the usage page of the seller',
    });
    expect(await window()).toMatchObject({ consumed: 200n, available: 800n });
    // Who confirms has seen both figures.
    expect(told('supply.usage_difference')).toHaveLength(1);
    // A higher figure always counts.
    await report(account, 900n);
    expect(await window()).toMatchObject({ consumed: 900n, available: 100n });
  });

  it('says on every window when the last figure came, from whom, and what was added since', async () => {
    const { account } = await counted();
    const window = async () => {
      const { windows } = accountQuotaSchema.parse(
        await call<AccountQuotaDto>('GET', `accounts/${account}/quota`),
      );
      return windows[0]!;
    };
    expect(await window()).toMatchObject({
      lastSyncAt: null,
      lastSyncSource: null,
      usageSource: 'MEASURED',
    });
    await report(account, 1_000n);
    const reportedAt = world.now.toISOString();
    expect(await window()).toMatchObject({
      lastSyncAt: reportedAt,
      lastSyncSource: 'SUPPLIER_REPORTED',
      usageSource: 'SUPPLIER_REPORTED',
    });
    world.advance(MINUTE);
    await serve(engine().capacity, account, usage({ inputTokens: 5 }));
    expect(await window()).toMatchObject({
      lastSyncAt: reportedAt,
      lastSyncSource: 'SUPPLIER_REPORTED',
      usageSource: 'MEASURED',
    });
    world.advance(MINUTE);
    const definitionId = (await window()).definitionId;
    await call('POST', `accounts/${account}/snapshots`, {
      definitionId,
      consumed: '1005',
      asOf: world.now.toISOString(),
      reason: 'the usage page of the seller',
    });
    expect(await window()).toMatchObject({
      lastSyncAt: world.now.toISOString(),
      lastSyncSource: 'MANUALLY_CONFIRMED',
      usageSource: 'MANUALLY_CONFIRMED',
    });
  });

  it('of a shared limit is one difference, whoever reported it', async () => {
    const group = uid('grp');
    const { account } = await counted(
      { scope: 'QUOTA_GROUP', scopeId: group },
      { quotaGroupIds: [group] },
    );
    world.account({ quotaGroupIds: [group] });
    await report(account, 1_500n, true);
    expect(told('supply.usage_difference')).toMatchObject([{ accountId: account }]);
  });
});

describe('a balance', () => {
  const balance = (account: string, ...lines: [string, string][]) =>
    world.balances.set(account, {
      supported: true,
      value: {
        source: 'supplier',
        reportedAt: world.now.toISOString(),
        available: true,
        balances: lines.map(([currency, total]) => ({
          currency,
          total,
          granted: null,
          toppedUp: null,
        })),
      },
    });
  const sync = async (account: string, ...lines: [string, string][]) => {
    world.advance(10 * MINUTE);
    if (lines.length > 0) balance(account, ...lines);
    else world.balances.delete(account);
    await run('supply.balance-sync');
  };
  const threshold = (account: string, currency: string, figure: string) =>
    call('PUT', `accounts/${account}/balance-thresholds`, {
      thresholds: [{ currency, threshold: figure }],
    });
  const low = () => told('supply.balance_low').length;

  it('is told once when it falls below the figure, and again after it was above', async () => {
    const account = world.account();
    await threshold(account, 'CNY', '50.5');
    await sync(account, ['CNY', '50.50'], ['USD', '0']); // not below; USD has no figure
    expect(low()).toBe(0);
    for (const total of ['50.499999999', '20', '-3']) await sync(account, ['CNY', total]);
    expect(told('supply.balance_low')).toMatchObject([{ accountId: account, currency: 'CNY' }]);
    await sync(account); // no answer changes nothing
    await sync(account, ['USD', '9']); // not reported is not zero, and not above either
    expect(low()).toBe(1);
    await sync(account, ['CNY', '80']);
    await sync(account, ['CNY', '9.9']); // not compared as text
    expect(low()).toBe(2);
    // Never capacity, never a cost.
    expect(await engine().db.supplyQuotaSnapshot.count()).toBe(0);
  });

  it('counts at once for a new figure', async () => {
    const account = world.account();
    await sync(account, ['USD', '10']);
    await threshold(account, 'USD', '20');
    expect(low()).toBe(1);
    await threshold(account, 'USD', '20');
    expect(low()).toBe(1);
    await threshold(account, 'USD', '5');
    await threshold(account, 'USD', '11');
    expect(low()).toBe(2);
  });

  it('is told once by workers that run at the same moment', async () => {
    const account = world.account();
    await threshold(account, 'USD', '5');
    balance(account, ['USD', '1']);
    await Promise.all(Array.from({ length: 6 }, () => run('supply.balance-sync')));
    expect(low()).toBe(1);
  });

  it('is asked only for accounts in use, and one that fails stops no other', async () => {
    const [down, held, off, fine] = [0, 1, 2, 3].map(() => world.account()) as [
      string,
      string,
      string,
      string,
    ];
    world.states.set(off, 'SUSPENDED');
    await engine().capacity.placeHold({
      scope: 'ACCOUNT',
      scopeId: held,
      cause: 'POLICY_RESTRICTION',
      originAccountId: held,
      detail: 'refused',
    });
    await threshold(fine, 'USD', '5');
    await sync(fine, ['USD', '1']);
    expect(world.askedForBalance).toEqual([down, fine]);
    expect(low()).toBe(1);
    expect(world.schedules.get('supply.balance-sync')).toBeGreaterThan(0);
  });
});

it('no profile documents a report that would cost anything', () => {
  for (const profile of supplierProfiles('demo'))
    for (const endpoint of [profile.balance, profile.quota, profile.identity])
      if (endpoint) expect(endpoint, profile.id).toMatchObject({ free: true });
});
