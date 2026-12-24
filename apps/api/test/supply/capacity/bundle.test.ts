// A bundle: a prepaid amount that depletes and never renews (D-P3-5, D-P3-6, acceptance A3).
import { describe, expect, it } from 'vitest';
import type { AccountOverageFacts, SupplierBalanceReport } from '@muxai/contracts';
import type { Prisma } from '@muxai/database';
import { OverageService } from '../../../src/domains/supply/capacity/overage.service.ts';
import {
  admitted,
  DAY,
  define,
  held,
  HOUR,
  inParallel,
  MODEL,
  request,
  serve,
  START,
  success,
  uid,
  usage,
  useEngine,
  windowOf,
} from './harness.ts';

const { world, engine } = useEngine();

const facts = (over: Partial<AccountOverageFacts> = {}): AccountOverageFacts => ({
  commercialMode: 'BUNDLE',
  overage: 'HARD_STOP',
  supplierHardStopAvailable: false,
  quotaReport: false,
  chargeUnits: ['TOKENS_TOTAL'],
  modelIds: [MODEL],
  exclusiveUse: true,
  overflowCap: null,
  ...over,
});
const METERED = { overage: 'AUTOMATIC_METERED' } as const;

type Bundle = Partial<Prisma.SupplyQuotaDefinitionUncheckedCreateInput>;
const bundle = (scopeId: string, over: Bundle = {}) =>
  define(engine().db, {
    scopeId,
    unit: 'TOKENS_TOTAL',
    renews: false,
    anchorAt: START,
    windowSeconds: 30 * 86_400,
    allowance: 1_000n,
    ...over,
  });
const tokens = (inputTokens: number, outputTokens = 0) => usage({ inputTokens, outputTokens });
const estimate = (inputTokens: number, maxOutputTokens = 0) => ({
  estimate: { requests: 1, inputTokens, maxOutputTokens },
});

type Control = Partial<Prisma.SupplyOverageControlUncheckedCreateInput>;
const confirm = (accountId: string, over: Control = {}) =>
  engine().db.supplyOverageControl.create({
    data: {
      accountId,
      kind: 'SELLER_BALANCE',
      inForce: true,
      balances: [{ currency: 'USD', total: '0', granted: null, toppedUp: null }],
      exposureCost: 0n,
      noAutoRecharge: true,
      noCreditLine: true,
      asOf: world.now,
      validUntil: new Date(world.now.getTime() + DAY),
      reason: 'read on the seller page',
      createdByUserId: 'op',
      createdAt: world.now,
      ...over,
    },
  });

describe('a bundle', () => {
  it('covers a request, is served to its last unit and refuses the next before dispatch', async () => {
    const { capacity } = engine();
    const account = world.account({ overage: facts() });
    const { id } = await bundle(account);
    await serve(capacity, account, tokens(600), estimate(600));
    expect(await windowOf(capacity, account, id)).toMatchObject({
      consumed: 600n,
      available: 400n,
      renews: false,
      nextResetAt: null,
      windowEnd: new Date(START.getTime() + 30 * DAY).toISOString(),
    });
    await serve(capacity, account, tokens(400), estimate(400));
    expect(await capacity.reserve(request(account, estimate(1)))).toEqual({
      ok: false,
      reason: 'capacity',
      limitedBy: expect.objectContaining({ kind: 'quota', definitionId: id }),
      resetsAt: null, // it never comes back
    });
  });

  it('refuses a request whose worst case exceeds what is left, and holds nothing for it', async () => {
    const { capacity } = engine();
    const account = world.account({ overage: facts() });
    const { id } = await bundle(account);
    await serve(capacity, account, tokens(950), estimate(950));
    expect((await capacity.reserve(request(account, estimate(10, 90)))).ok).toBe(false);
    expect(await windowOf(capacity, account, id)).toMatchObject({ reserved: 0n, available: 50n });
    held(await capacity.reserve(request(account, estimate(10, 40))));
  });

  it('gives the last quota to exactly one of many, ten times over', async () => {
    const { capacity } = engine();
    for (let round = 0; round < 10; round += 1) {
      const account = world.account({ overage: facts() });
      await bundle(account, { allowance: 100n });
      const results = await inParallel(20, () => capacity.reserve(request(account)));
      expect(admitted(results)).toHaveLength(1);
    }
  });

  it('is not used before its start or after its end, and never opens a second time', async () => {
    const { capacity, db } = engine();
    const account = world.account({ overage: facts() });
    const { id } = await bundle(account, {
      anchorAt: new Date(START.getTime() + HOUR),
      windowSeconds: 3_600,
    });
    expect(await capacity.reserve(request(account))).toMatchObject({
      reason: 'capacity',
      resetsAt: new Date(START.getTime() + HOUR).toISOString(),
    });
    world.advance(HOUR);
    const running = held(await capacity.reserve(request(account)));
    await capacity.markDispatched(running);
    world.advance(HOUR);
    expect(await capacity.reserve(request(account))).toMatchObject({
      reason: 'expired',
      limitedBy: { definitionId: id },
      resetsAt: null,
    });
    await capacity.settle(success(running, tokens(70)));
    const windows = await db.supplyQuotaWindow.findMany({ where: { definitionId: id } });
    expect(windows).toMatchObject([{ current: true, consumed: 70n, reserved: 0n }]);
  });

  it('takes a top-up as a higher allowance and keeps what was used', async () => {
    const { capacity, db } = engine();
    const account = world.account({ overage: facts() });
    const { id } = await bundle(account, { allowance: 100n });
    await serve(capacity, account, tokens(100));
    expect((await capacity.reserve(request(account))).ok).toBe(false);
    await db.supplyQuotaDefinition.update({ where: { id }, data: { allowance: 300n } });
    held(await capacity.reserve(request(account)));
    expect(await windowOf(capacity, account, id)).toMatchObject({
      consumed: 100n,
      available: 100n,
    });
  });

  it('blocks on an old snapshot', async () => {
    const { capacity } = engine();
    const account = world.account({ overage: facts() });
    const { id } = await bundle(account, {
      syncExpected: true,
      staleAfterSeconds: 600,
      stalePolicy: 'BLOCK_WHEN_STALE',
    });
    const reported = () =>
      capacity.recordSnapshot(account, {
        source: 'manual',
        definitionId: id,
        consumed: 0n,
        asOf: world.now.toISOString(),
        operatorUserId: 'op',
        reason: 'read on the seller page',
      });
    expect(await capacity.reserve(request(account))).toMatchObject({ reason: 'quota_stale' });
    await reported();
    held(await capacity.reserve(request(account)));
    world.advance(600_001);
    expect(await capacity.reserve(request(account))).toMatchObject({ reason: 'quota_stale' });
  });
});

describe('a seller that charges beyond the bundle by itself', () => {
  const gaps = async (accountId: string) =>
    (await engine().capacity.overageControlGaps([accountId])).get(accountId);
  const refused = { ok: false, reason: 'overage_uncontrolled', limitedBy: { kind: 'none' } };

  it('is not used on MuxAI’s own count, however careful the limits are', async () => {
    const { capacity } = engine();
    const account = world.account({ overage: facts({ ...METERED, quotaReport: true }) });
    await bundle(account, {
      syncExpected: true,
      staleAfterSeconds: 600,
      stalePolicy: 'BLOCK_WHEN_STALE',
    });
    expect(await gaps(account)).toEqual(['NO_SUPPLIER_HARD_STOP']);
    world.accounts.get(account)!.overage = facts(METERED);
    const { id } = await bundle(account, { unit: 'REQUESTS' }); // not what the seller charges in
    expect(await gaps(account)).toEqual(['NO_SUPPLIER_HARD_STOP', 'NO_SUPPLIER_USAGE_REPORT']);
    expect((await capacity.availability([account])).get(account)).toMatchObject({ admits: false });
    await engine().db.supplyQuotaDefinition.update({
      where: { id },
      data: { archivedAt: world.now },
    });
  });

  it('lists every gap, and refuses every request while one stands', async () => {
    const { capacity } = engine();
    const account = world.account({ overage: facts({ ...METERED, exclusiveUse: false }) });
    expect(await gaps(account)).toEqual([
      'NO_SUPPLIER_HARD_STOP',
      'NO_BOUNDING_QUOTA',
      'NOT_EXCLUSIVE_USE',
      'NO_SUPPLIER_USAGE_REPORT',
    ]);
    await bundle(account, { stalePolicy: 'BLOCK_WHEN_STALE' }); // never stale, so it never blocks
    expect(await gaps(account)).toContain('STALE_SNAPSHOT_ALLOWED');
    expect(await capacity.reserve(request(account))).toMatchObject(refused);
    expect(await capacity.reserve(request(account, { dryRun: true }))).toMatchObject(refused);
    expect(await engine().db.supplyCapacityReservation.count()).toBe(0);
  });

  it('is used while a zero balance is confirmed, and stops when the confirmation is old', async () => {
    const { capacity } = engine();
    const account = world.account({ overage: facts(METERED) });
    await bundle(account);
    await confirm(account);
    expect(await gaps(account)).toEqual([]);
    await serve(capacity, account, tokens(100));
    expect((await capacity.availability([account])).get(account)?.admits).toBe(true);
    world.advance(DAY - 1);
    held(await capacity.reserve(request(account)));
    world.advance(1);
    expect(await capacity.reserve(request(account))).toMatchObject(refused);
    expect((await capacity.availability([account])).get(account)?.refusal?.reason).toBe(
      'overage_uncontrolled',
    );
  });

  it.each<[string, Control]>([
    ['money on the account', { exposureCost: 1n }],
    ['an automatic recharge', { noAutoRecharge: false }],
    ['a credit line', { noCreditLine: false }],
    ['a withdrawal', { inForce: false }],
  ])('is not used with %s stated last', async (_, over) => {
    const { capacity } = engine();
    const account = world.account({ overage: facts(METERED) });
    await bundle(account);
    await confirm(account);
    world.advance(1_000);
    await confirm(account, over);
    expect(await gaps(account)).toContain('NO_SUPPLIER_HARD_STOP');
    expect(await capacity.reserve(request(account))).toMatchObject(refused);
  });

  it('believes the seller’s newer balance and not the operator', async () => {
    const { capacity, app } = engine();
    const account = world.account({ overage: facts(METERED) });
    await bundle(account);
    await confirm(account);
    const overage = app.get(OverageService);
    const own = overage.balanceOf.bind(overage);
    const report = (total: string, at: number): SupplierBalanceReport => ({
      source: 'supplier',
      reportedAt: new Date(START.getTime() + at).toISOString(),
      available: true,
      balances: [{ currency: 'CNY', total, granted: null, toppedUp: null }],
    });
    try {
      for (const [total, at, ok] of [
        ['0.00', 1_000, true],
        ['5.00', -1_000, true], // older than what the operator read
        ['0.01', 1_000, false],
        ['-3', 1_000, false],
      ] as const) {
        overage.balanceOf = async () => report(total, at);
        expect((await capacity.reserve(request(account))).ok).toBe(ok);
      }
    } finally {
      overage.balanceOf = own;
    }
  });

  it('is used with its own stop switched on only where it documents one', async () => {
    const { capacity } = engine();
    const account = world.account({ overage: facts(METERED) });
    await bundle(account);
    await confirm(account, { kind: 'HARD_STOP_ENABLED', balances: undefined, exposureCost: null });
    expect((await capacity.reserve(request(account))).ok).toBe(false);
    world.accounts.get(account)!.overage = facts({ ...METERED, supplierHardStopAvailable: true });
    held(await capacity.reserve(request(account)));
  });

  it('still needs a limit that ends with the bundle, for the very model that is asked', async () => {
    const { capacity } = engine();
    const account = world.account({ overage: facts({ ...METERED, modelIds: [MODEL, 'model-b'] }) });
    await confirm(account);
    await define(engine().db, { scopeId: account, unit: 'TOKENS_TOTAL', allowance: 1_000n });
    expect(await gaps(account)).toEqual(['NO_BOUNDING_QUOTA']); // it comes back every minute
    expect((await capacity.reserve(request(account))).ok).toBe(false);
    await bundle(account, { modelIds: [MODEL] });
    expect(await gaps(account)).toEqual(['NO_BOUNDING_QUOTA']); // the other model
    held(await capacity.reserve(request(account)));
    expect(await capacity.reserve(request(account, { modelId: 'model-b' }))).toMatchObject(refused);
  });

  it('answers inside the activation transaction, from its rows and with its connection', async () => {
    const { capacity, db } = engine();
    const [accountId, top, group] = [
      world.account({ overage: facts(METERED) }),
      uid('grp'),
      uid('grp'),
    ];
    const undo = new Error('undo');
    await expect(
      db.$transaction(async (tx) => {
        // Only the scope chain matters here, so the rows stand without their suppliers.
        await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
        const at = { createdAt: START, updatedAt: START };
        await tx.supplyQuotaGroup.create({
          data: { id: top, agreementId: 'agr', name: top, ...at },
        });
        await tx.supplyQuotaGroup.create({
          data: { id: group, agreementId: 'agr', name: group, parentGroupId: top, ...at },
        });
        await tx.supplyAccount.create({
          data: {
            id: accountId,
            supplierId: 'sup',
            agreementId: 'agr',
            providerId: 'prv',
            quotaGroupId: group,
            displayName: accountId,
            supplyType: 'SUBSCRIPTION_CAPACITY',
            stateChangedAt: START,
            ...at,
          },
        });
        const ask = async () =>
          (await capacity.overageControlGaps([accountId], { transaction: tx })).get(accountId);
        expect(await ask()).toContain('NO_BOUNDING_QUOTA');
        const { id: _id, ...limit } = await tx.supplyQuotaDefinition.create({
          data: {
            scope: 'QUOTA_GROUP',
            scopeId: top,
            unit: 'TOKENS_TOTAL',
            windowKind: 'FIXED',
            windowSeconds: 86_400,
            anchorAt: START,
            renews: false,
            allowance: 10n,
            ...at,
          },
        });
        expect(limit.scopeId).toBe(top);
        expect(await ask()).toEqual([
          'NO_SUPPLIER_HARD_STOP',
          'STALE_SNAPSHOT_ALLOWED',
          'NO_SUPPLIER_USAGE_REPORT',
        ]);
        throw undo;
      }),
    ).rejects.toBe(undo);
  });

  it('asks nothing of accounts that are not under the gate', async () => {
    const none = world.account();
    const stops = world.account({ overage: facts() });
    const hybrid = world.account({
      overage: facts({ ...METERED, commercialMode: 'HYBRID', overflowCap: 1n }),
    });
    const unauthorized = world.account({
      overage: facts({ ...METERED, commercialMode: 'HYBRID' }),
    });
    const found = await engine().capacity.overageControlGaps([none, stops, hybrid, unauthorized]);
    expect([...found.keys()]).toEqual([unauthorized]);
  });
});
