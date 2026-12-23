// Usage sources, supplier reports, stale information (C6, C9) and enforcement holds.
import { describe, expect, it } from 'vitest';
import type { SupplierQuotaReport } from '@muxai/contracts';
import {
  define,
  held,
  HOUR,
  inParallel,
  MINUTE,
  request,
  SECOND,
  serve,
  success,
  uid,
  usage,
  useEngine,
  windowOf,
} from './harness.ts';

const { world, engine } = useEngine();

const report = (
  consumed: bigint,
  over: Partial<SupplierQuotaReport['windows'][number]> = {},
): SupplierQuotaReport => ({
  source: 'supplier',
  reportedAt: world.now.toISOString(),
  windows: [
    {
      key: 'day',
      unit: 'TOKENS_TOTAL',
      allowance: null,
      consumed,
      resetsAt: null,
      shared: false,
      ...over,
    },
  ],
});

async function measured(tokens: number, over: object = {}) {
  const { capacity, db } = engine();
  const account = world.account();
  const quota = await define(db, {
    scopeId: account,
    unit: 'TOKENS_TOTAL',
    allowance: 1_000n,
    windowSeconds: 86_400,
    supplierKey: 'day',
    ...over,
  });
  if (tokens > 0) await serve(capacity, account, usage({ inputTokens: tokens }));
  world.advance(MINUTE);
  const window = () => windowOf(capacity, account, quota.id);
  return { account, quota, window };
}

describe('stale information', () => {
  it('C6: reduces the usable allowance and the confidence', async () => {
    const { capacity } = engine();
    const { account, window } = await measured(300, { syncExpected: true, staleAfterSeconds: 600 });
    expect(await window()).toMatchObject({
      allowance: 1_000n,
      usableAllowance: 800n,
      consumed: 300n,
      available: 500n,
      stale: true,
      confidence: 'LOW',
    });
    const big = (inputTokens: number) =>
      request(account, {
        estimate: { requests: 1, inputTokens, maxOutputTokens: 0 },
        dryRun: true,
      });
    expect((await capacity.reserve(big(501))).ok).toBe(false);
    expect((await capacity.reserve(big(500))).ok).toBe(true);

    await capacity.recordSnapshot(account, report(300n));
    expect(await window()).toMatchObject({
      available: 700n,
      stale: false,
      confidence: 'CONFIRMED',
    });
    world.advance(600 * SECOND);
    expect((await window()).stale).toBe(false);
    world.advance(1);
    expect(await window()).toMatchObject({ available: 500n, stale: true, confidence: 'LOW' });
  });

  it('stops routing when the policy says so', async () => {
    const { account } = await measured(0, {
      syncExpected: true,
      staleAfterSeconds: 600,
      stalePolicy: 'BLOCK_WHEN_STALE',
    });
    expect(await engine().capacity.reserve(request(account))).toMatchObject({
      ok: false,
      reason: 'quota_stale',
    });
  });
});

describe('reports', () => {
  it('C9: a newer supplier figure replaces the measured one', async () => {
    const { capacity, db } = engine();
    const { account, quota, window } = await measured(300);
    const running = held(await capacity.reserve(request(account)));
    await capacity.recordSnapshot(account, report(450n));
    expect(await window()).toMatchObject({
      consumed: 450n,
      reserved: 100n,
      usageSource: 'SUPPLIER_REPORTED',
      confidence: 'CONFIRMED',
    });
    expect(await db.supplyReconciliation.findMany()).toMatchObject([
      {
        definitionId: quota.id,
        previousConsumed: 300n,
        reportedConsumed: 450n,
        previousUsageSource: 'MEASURED',
        adopted: true,
      },
    ]);
    // What MuxAI measures afterwards is not the supplier's word any more.
    world.advance(1);
    await capacity.settle(success(running, usage({ inputTokens: 50 })));
    expect(await window()).toMatchObject({ consumed: 500n, usageSource: 'MEASURED' });
  });

  it('adds usage counted after the moment the report describes', async () => {
    const { capacity } = engine();
    const { account, window } = await measured(300);
    const old = report(450n);
    world.advance(MINUTE);
    await serve(capacity, account, usage({ inputTokens: 50 }));
    await capacity.recordSnapshot(account, old);
    expect((await window()).consumed).toBe(500n);
  });

  it('believes a lower figure only when nothing was counted since', async () => {
    const { capacity, db } = engine();
    const { account, window } = await measured(300);
    const early = {
      ...report(100n),
      reportedAt: new Date(world.now.getTime() - 2 * MINUTE).toISOString(),
    };
    await capacity.recordSnapshot(account, early);
    expect((await window()).consumed).toBe(300n);
    await capacity.recordSnapshot(account, report(100n));
    expect((await window()).consumed).toBe(100n);
    const rows = await db.supplyQuotaSnapshot.findMany({ orderBy: { reportedAt: 'asc' } });
    expect(rows.map((r) => r.outcome)).toEqual(['OUTDATED', 'ADOPTED']);
  });

  it('keeps the higher figure when usage was counted after a low report', async () => {
    const { capacity, db } = engine();
    const { account, window } = await measured(0);
    const low = report(10n);
    world.advance(MINUTE);
    await serve(capacity, account, usage({ inputTokens: 300 }));
    await db.supplyQuotaWindow.updateMany({ data: { consumed: 400n } }); // counted higher before
    await capacity.recordSnapshot(account, low);
    expect((await window()).consumed).toBe(400n);
    expect(await db.supplyReconciliation.findMany()).toMatchObject([
      { adopted: false, reportedConsumed: 310n, resultingConsumed: 400n },
    ]);
  });

  it('ignores a report that arrives after a newer one', async () => {
    const { capacity } = engine();
    const { account, window } = await measured(300);
    const first = report(900n);
    world.advance(MINUTE);
    await capacity.recordSnapshot(account, report(400n));
    await capacity.recordSnapshot(account, first);
    expect((await window()).consumed).toBe(400n);
  });

  it('a lower supplier allowance limits; a higher one does not widen the contract', async () => {
    const { capacity } = engine();
    const { account, window } = await measured(0);
    await capacity.recordSnapshot(account, report(0n, { allowance: 600n }));
    expect(await window()).toMatchObject({
      allowance: 1_000n,
      usableAllowance: 600n,
      available: 600n,
    });
    world.advance(1);
    await capacity.recordSnapshot(account, report(0n, { allowance: 5_000n }));
    expect((await window()).available).toBe(1_000n);
  });

  it('stores a figure it cannot place and changes nothing', async () => {
    const { capacity, db } = engine();
    const { account, window } = await measured(300);
    for (const over of [{ key: 'other' }, { unit: 'REQUESTS' as const }, { shared: true }]) {
      await capacity.recordSnapshot(account, report(999n, over));
    }
    expect((await window()).consumed).toBe(300n);
    const rows = await db.supplyQuotaSnapshot.findMany();
    expect(rows.map((r) => [r.outcome, r.definitionId])).toEqual(
      Array.from({ length: 3 }, () => ['UNMATCHED', null]),
    );
  });

  it('a supplier clock that runs ahead does not hide staleness', async () => {
    const { capacity } = engine();
    const { account, window } = await measured(0, { syncExpected: true, staleAfterSeconds: 600 });
    await capacity.recordSnapshot(account, { ...report(0n), reportedAt: '2030-01-01T00:00:00Z' });
    world.advance(HOUR);
    expect((await window()).stale).toBe(true);
  });

  it('corrects a rolling window up and down, keeping the newest usage', async () => {
    const { capacity } = engine();
    const rolling = {
      windowKind: 'ROLLING',
      windowSeconds: 3_600,
      bucketSeconds: 60,
      anchorAt: null,
    };
    const { account, window } = await measured(300, rolling);
    world.advance(10 * MINUTE);
    await serve(capacity, account, usage({ inputTokens: 200 }));
    world.advance(1);
    await capacity.recordSnapshot(account, report(250n));
    expect(await window()).toMatchObject({ consumed: 250n, usageSource: 'SUPPLIER_REPORTED' });
    world.advance(52 * MINUTE); // the first bucket has left
    expect((await window()).consumed).toBe(200n);
    await capacity.recordSnapshot(account, report(700n));
    expect((await window()).consumed).toBe(700n);
  });

  it('manual confirmation needs an operator, a reason and an account of the limit', async () => {
    const { capacity } = engine();
    const { account, quota, window } = await measured(300);
    const manual = {
      source: 'manual' as const,
      definitionId: quota.id,
      consumed: 420n,
      asOf: world.now.toISOString(),
      operatorUserId: 'op',
      reason: 'read in the portal',
    };
    await expect(capacity.recordSnapshot(account, { ...manual, reason: ' ' })).rejects.toThrow();
    await expect(
      capacity.recordSnapshot(account, { ...manual, asOf: '2030-01-01T00:00:00Z' }),
    ).rejects.toThrow();
    await expect(capacity.recordSnapshot(world.account(), manual)).rejects.toMatchObject({
      status: 404,
    });
    expect((await window()).consumed).toBe(300n);
    await capacity.recordSnapshot(account, manual);
    expect(await window()).toMatchObject({ consumed: 420n, usageSource: 'MANUALLY_CONFIRMED' });
    expect(world.audits.map((a) => a.action)).toEqual(['supply.quota_confirmed']);
  });

  it('reports and settlements in parallel lose nothing', async () => {
    const { capacity } = engine();
    const { account, window } = await measured(0, { allowance: 1_000_000n });
    const ids = await inParallel(40, async () => held(await capacity.reserve(request(account))));
    const same = report(5_000n);
    world.advance(1);
    await Promise.all([
      ...ids.map((id) => capacity.settle(success(id, usage({ inputTokens: 10 })))),
      capacity.recordSnapshot(account, same),
    ]);
    expect(await window()).toMatchObject({ consumed: 5_400n, reserved: 0n });
  });
});

describe('enforcement holds', () => {
  const fail = async (account: string, failure: 'AUTHENTICATION' | 'POLICY_RESTRICTION') => {
    const { capacity } = engine();
    const id = held(await capacity.reserve(request(account)));
    await capacity.markDispatched(id);
    await capacity.settle({ ...success(id, null), definitiveError: true, failure });
  };
  const family = async (n: number, scopes: { agreementId: string; quotaGroupIds: string[] }) => {
    const accounts = Array.from({ length: n }, () => world.account(scopes));
    for (const scopeId of accounts) await define(engine().db, { scopeId });
    return accounts;
  };
  const reasonOf = async (account: string) => {
    const result = await engine().capacity.reserve(request(account, { dryRun: true }));
    return result.ok ? 'admitted' : result.reason;
  };

  it('a policy restriction stops the account, its groups and its agreement', async () => {
    const { capacity, db } = engine();
    const agreementId = uid('agr');
    const [a = ''] = await family(1, { agreementId, quotaGroupIds: ['g1', 'g0'] });
    const [cousin = ''] = await family(1, { agreementId, quotaGroupIds: [] });
    const [stranger = ''] = await family(1, { agreementId: uid('agr'), quotaGroupIds: [] });
    const reservedBefore = held(await capacity.reserve(request(cousin)));
    await fail(a, 'POLICY_RESTRICTION');
    expect(await db.supplyEnforcementHold.count()).toBe(4);
    expect(await reasonOf(cousin)).toBe('enforcement_hold');
    expect(await reasonOf(stranger)).toBe('admitted');
    expect(await capacity.markDispatched(reservedBefore)).toBe(false);

    // Routing reports the same failure again, with its incident.
    const id = await capacity.placeHold({
      scope: 'ACCOUNT',
      scopeId: a,
      cause: 'POLICY_RESTRICTION',
      originAccountId: a,
      incidentId: 'inc',
      detail: 'x',
    });
    expect(await db.supplyEnforcementHold.count()).toBe(4);
    expect(await db.supplyEnforcementHold.findUnique({ where: { id } })).toMatchObject({
      incidentId: 'inc',
    });
  });

  it.each([1, 2, 3])(
    'a second authentication failure reaches the shared scope (round %i)',
    async () => {
      const { capacity, db } = engine();
      const agreementId = uid('agr');
      const [a = '', b = '', c = ''] = await family(3, {
        agreementId,
        quotaGroupIds: ['near', 'far'],
      });
      const [cousin = ''] = await family(1, { agreementId, quotaGroupIds: ['far'] });
      const [relative = ''] = await family(1, { agreementId, quotaGroupIds: [] });
      await Promise.all([fail(a, 'AUTHENTICATION'), fail(b, 'AUTHENTICATION')]);
      expect(await reasonOf(c)).toBe('enforcement_hold');
      expect(await reasonOf(cousin)).toBe('admitted');
      await fail(relative, 'AUTHENTICATION');
      expect(await reasonOf(cousin)).toBe('enforcement_hold');

      for (const hold of await db.supplyEnforcementHold.findMany({
        orderBy: { placedAt: 'asc' },
      })) {
        expect(await reasonOf(c)).toBe('enforcement_hold');
        await capacity.liftHold(hold.id, { operatorUserId: 'op', reason: 'key replaced' });
        if ((await db.supplyEnforcementHold.count({ where: { liftedAt: null } })) === 0) break;
        if (hold.scope !== 'ACCOUNT') break;
      }
    },
  );

  it('sees two failures at the same moment when only the agreement is shared', async () => {
    const { capacity } = engine();
    for (let round = 0; round < 15; round += 1) {
      const agreementId = uid('agr');
      const [a = '', b = '', c = ''] = await family(3, { agreementId, quotaGroupIds: [] });
      if (round % 2 === 0) {
        await Promise.all([fail(a, 'AUTHENTICATION'), fail(b, 'AUTHENTICATION')]);
      } else {
        await Promise.all(
          [a, b].map((scopeId) =>
            capacity.placeHold({
              scope: 'ACCOUNT',
              scopeId,
              cause: 'AUTHENTICATION',
              originAccountId: scopeId,
              detail: 'x',
            }),
          ),
        );
      }
      expect(await reasonOf(c)).toBe('enforcement_hold');
    }
  });

  it('one failing account does not stop its neighbours', async () => {
    const [a = '', b = ''] = await family(2, { agreementId: uid('agr'), quotaGroupIds: ['g'] });
    await fail(a, 'AUTHENTICATION');
    expect(await reasonOf(a)).toBe('enforcement_hold');
    expect(await reasonOf(b)).toBe('admitted');
  });

  it('is lifted only with an operator and a reason, once, audited', async () => {
    const { capacity } = engine();
    const [a = ''] = await family(1, { agreementId: uid('agr'), quotaGroupIds: [] });
    await fail(a, 'AUTHENTICATION');
    const view = (await capacity.availability([a])).get(a);
    const id = view?.holds[0]?.id ?? '';
    expect(view).toMatchObject({ admits: false, refusal: { limitedBy: { holdId: id } } });
    await expect(capacity.liftHold(id, { operatorUserId: '', reason: 'x' })).rejects.toThrow();
    await expect(capacity.liftHold(id, { operatorUserId: 'op', reason: ' ' })).rejects.toThrow();
    expect(await reasonOf(a)).toBe('enforcement_hold');
    await capacity.liftHold(id, { operatorUserId: 'op', reason: 'key replaced' });
    expect(await reasonOf(a)).toBe('admitted');
    await expect(
      capacity.liftHold(id, { operatorUserId: 'op', reason: 'again' }),
    ).rejects.toMatchObject({ code: 'HOLD_ALREADY_LIFTED' });
    expect(world.audits.map((x) => x.action)).toEqual(['supply.hold_placed', 'supply.hold_lifted']);
  });
});
