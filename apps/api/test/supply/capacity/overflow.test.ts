// Metered use beyond the bundle, separately authorized and capped (D-P3-7, D-P3-13, acceptance A3).
// Prices: 1 nano-USD per input token, 2 per output token.
import { describe, expect, it } from 'vitest';
import type { AccountOverageFacts, CapacityReserveInput, UnitPrices } from '@muxai/contracts';
import type { Prisma } from '@muxai/database';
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
  startEngine,
  success,
  uid,
  usage,
  useEngine,
  windowOf,
} from './harness.ts';

const { world, engine } = useEngine();

const PRICES: UnitPrices = {
  input: 1_000_000n,
  cachedInput: 500_000n,
  cacheWrite: 1_000_000n,
  output: 2_000_000n,
};
const OVERFLOW = { unitCosts: PRICES, costRateId: 'rate' };
const ROLLING = {
  renews: true,
  windowKind: 'ROLLING',
  bucketSeconds: 60,
  anchorAt: null,
} as const;
/** 10 in and 90 out: 190 at most. */
const WORST = 190n;

const hybrid = (overflowCap: bigint | null): AccountOverageFacts => ({
  commercialMode: 'HYBRID',
  overage: 'AUTOMATIC_METERED',
  supplierHardStopAvailable: false,
  quotaReport: false,
  chargeUnits: ['TOKENS_TOTAL'],
  modelIds: [MODEL],
  exclusiveUse: true,
  overflowCap,
});
type Scopes = Parameters<typeof world.account>[0];
async function account(cap: bigint | null, allowance: bigint, over: Scopes = {}, quota = {}) {
  const id = world.account({ overage: hybrid(cap), ...over });
  const definition = await define(engine().db, {
    scopeId: id,
    unit: 'TOKENS_TOTAL',
    renews: false,
    overflowMetered: true,
    anchorAt: START,
    windowSeconds: 30 * 86_400,
    allowance,
    ...quota,
  });
  return { id, definitionId: definition.id, agreementId: world.scopes(id).agreementId };
}
const ask = (id: string, over: Partial<CapacityReserveInput> = {}) =>
  request(id, { overflow: OVERFLOW, ...over });
const tokens = (inputTokens: number, outputTokens = 0) => usage({ inputTokens, outputTokens });
const agreementCap = (scopeId: string) =>
  engine().db.supplyOverflowCap.findFirstOrThrow({ where: { scope: 'AGREEMENT', scopeId } });
const cap = (
  over: Pick<Prisma.SupplyOverflowCapUncheckedCreateInput, 'scope' | 'scopeId' | 'capCost'> &
    Partial<Prisma.SupplyOverflowCapUncheckedCreateInput>,
) =>
  engine().db.supplyOverflowCap.create({
    data: {
      validFrom: START,
      reason: 'operating limit',
      createdByUserId: 'op',
      createdAt: START,
      updatedAt: START,
      ...over,
    },
  });
const dispatch = async (input: CapacityReserveInput): Promise<string> => {
  const id = held(await engine().capacity.reserve(input));
  expect(await engine().capacity.markDispatched(id)).toBe(true);
  return id;
};

describe('without an authorization', () => {
  it('nothing goes beyond the bundle', async () => {
    const { capacity } = engine();
    const [noCap, noRate, notMetered] = [
      await account(null, 50n),
      await account(1_000n, 50n),
      await account(1_000n, 50n, {}, { overflowMetered: false }),
    ];
    expect(await capacity.reserve(ask(noCap.id))).toMatchObject({ reason: 'capacity' });
    expect(await capacity.reserve(ask(noRate.id, { overflow: null }))).toMatchObject({
      reason: 'capacity',
    });
    expect(await capacity.reserve(ask(notMetered.id))).toMatchObject({ reason: 'capacity' });
    const priced = { requests: 1, inputTokens: 100, maxOutputTokens: 0, images: 1 };
    expect((await capacity.reserve(ask(noRate.id, { estimate: priced }))).ok).toBe(false);
    expect(await engine().db.supplyOverflowUsage.count()).toBe(0);
  });

  it('nor does a request pass a limit that ended, went stale or is used up at the seller', async () => {
    const { capacity } = engine();
    const stale = await account(
      1_000n,
      50n,
      {},
      { syncExpected: true, staleAfterSeconds: 60, stalePolicy: 'BLOCK_WHEN_STALE' },
    );
    expect(await capacity.reserve(ask(stale.id))).toMatchObject({ reason: 'quota_stale' });
    const used = await account(1_000n, 500n);
    await capacity.settle({
      reservationId: await dispatch(ask(used.id)),
      reachedProvider: true,
      definitiveError: true,
      usage: null,
      failure: 'QUOTA_EXHAUSTED',
    });
    expect(await capacity.reserve(ask(used.id))).toMatchObject({ reason: 'capacity' });
    const ended = await account(1_000n, 50n, {}, { windowSeconds: 60 });
    world.advance(HOUR);
    expect(await capacity.reserve(ask(ended.id))).toMatchObject({ reason: 'expired' });
  });
});

describe('the split', () => {
  it('says at once what is held, also when the same attempt asks again', async () => {
    const { capacity } = engine();
    const { id } = await account(1_000n, 100n);
    const input = ask(id);
    expect(await capacity.reserve(input)).toMatchObject({ ok: true, overflowHeldCost: 0n });
    const second = ask(id);
    for (const dryRun of [true, false, false]) {
      expect(await capacity.reserve({ ...second, dryRun })).toMatchObject({
        ok: true,
        overflowHeldCost: WORST,
      });
    }
    const plain = await account(1_000n, 100n, { overage: null });
    expect(await capacity.reserve(ask(plain.id))).not.toHaveProperty('overflowHeldCost');
  });

  it('is NONE while the bundle covers the request, and holds nothing', async () => {
    const { capacity } = engine();
    const { id, agreementId } = await account(1_000n, 100n);
    const reservation = await dispatch(ask(id));
    expect(await agreementCap(agreementId)).toMatchObject({ heldCost: 0n });
    const settled = await capacity.settle(success(reservation, tokens(10, 90)));
    expect(settled.overage).toEqual({ split: 'NONE', usage: null, heldCost: 0n });
    expect(await agreementCap(agreementId)).toMatchObject({ spentCost: 0n, openCost: 0n });
  });

  it('is KNOWN when nothing of the bundle was left: held at worst, spent at cost, once', async () => {
    const { capacity } = engine();
    const { id, definitionId, agreementId } = await account(1_000n, 100n);
    await serve(capacity, id, tokens(100), { overflow: OVERFLOW });
    const reservation = await dispatch(ask(id));
    expect(await agreementCap(agreementId)).toMatchObject({ heldCost: WORST, spentCost: 0n });
    const input = success(reservation, tokens(10, 20));
    const [first, again] = [await capacity.settle(input), await capacity.settle(input)];
    expect(first.overage).toEqual({
      split: 'KNOWN',
      usage: tokens(10, 20),
      heldCost: WORST,
    });
    expect(again).toEqual(first);
    expect(await agreementCap(agreementId)).toMatchObject({
      heldCost: 0n,
      spentCost: 50n,
      openCost: 0n,
    });
    // The metered part is not counted on the bundle as well.
    expect(await windowOf(capacity, id, definitionId)).toMatchObject({ consumed: 100n });
  });

  it('is UNKNOWN on the boundary, stays an exposure, and billing closes it once', async () => {
    const { capacity, db } = engine();
    const { id, definitionId, agreementId } = await account(1_000n, 120n);
    await serve(capacity, id, tokens(100), { overflow: OVERFLOW });
    const reservation = await dispatch(ask(id));
    expect(await windowOf(capacity, id, definitionId)).toMatchObject({ reserved: 20n });
    const { overage } = await capacity.settle(success(reservation, tokens(10, 90)));
    expect(overage).toEqual({ split: 'UNKNOWN', usage: null, heldCost: WORST });
    expect(await windowOf(capacity, id, definitionId)).toMatchObject({
      consumed: 120n,
      reserved: 0n,
    });
    expect((await capacity.overflow([id])).get(id)).toEqual({
      authorized: true,
      capCost: 1_000n,
      heldCost: 0n,
      spentCost: 0n,
      openCost: WORST,
      periodStart: null,
      periodEnd: null,
    });
    const close = (cost: bigint) =>
      db.$transaction((transaction) =>
        capacity.resolveOverflow(
          { reservationId: reservation, cost, operatorUserId: 'op', reason: 'bill of March' },
          { transaction },
        ),
      );
    const results = await Promise.allSettled([close(77n), close(77n), close(77n)]);
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    await expect(close(78n)).rejects.toMatchObject({ code: 'OVERFLOW_NOT_OPEN' });
    expect(await agreementCap(agreementId)).toMatchObject({ spentCost: 77n, openCost: 0n });
    expect(world.audits.filter((a) => a.action === 'supply.overflow_resolved')).toHaveLength(1);
  });

  it('is NONE when the request turned out to fit what others gave back', async () => {
    const { capacity } = engine();
    const { id, definitionId } = await account(1_000n, 100n);
    const first = await dispatch(ask(id));
    const second = await dispatch(ask(id)); // everything is held by the first
    await capacity.settle(success(first, tokens(10)));
    const { overage } = await capacity.settle(success(second, tokens(10, 20)));
    expect(overage?.split).toBe('NONE');
    expect(await windowOf(capacity, id, definitionId)).toMatchObject({ consumed: 40n });
  });

  describe('while another request holds the rest of the bundle', () => {
    /** The first holds all 100; the second is served meanwhile and uses 30. */
    async function served() {
      const { capacity } = engine();
      const { id, definitionId, agreementId } = await account(1_000n, 100n);
      const first = await dispatch(ask(id));
      const second = await dispatch(ask(id));
      const { overage } = await capacity.settle(success(second, tokens(30)));
      expect(overage).toMatchObject({ split: 'UNKNOWN', usage: null });
      const cap = () => agreementCap(agreementId);
      expect(await cap()).toMatchObject({ heldCost: 0n, spentCost: 0n, openCost: 30n });
      const bundle = () => windowOf(capacity, id, definitionId);
      // Off the bundle all the same: the seller has at most 70 left.
      expect(await bundle()).toMatchObject({ consumed: 30n, reserved: 100n, available: 0n });
      const states = (reservationId: string, cost: bigint) =>
        engine().db.$transaction((transaction) =>
          capacity.resolveOverflow(
            { reservationId, cost, operatorUserId: 'op', reason: 'the invoice' },
            { transaction },
          ),
        );
      return { capacity, id, first, second, cap, bundle, states };
    }

    it('is UNKNOWN; the other one fails, and the bill says it was prepaid', async () => {
      const { capacity, id, first, second, cap, bundle, states } = await served();
      const failed = await capacity.settle({
        reservationId: first,
        reachedProvider: true,
        definitiveError: true,
        usage: null,
        failure: 'TEMPORARY_UPSTREAM',
      });
      expect(failed.overage?.split).toBe('NONE');
      expect(await cap()).toMatchObject({ heldCost: 0n, spentCost: 0n, openCost: 30n });
      expect(await bundle()).toMatchObject({ consumed: 40n, reserved: 0n });
      await states(second, 0n);
      expect(await cap()).toMatchObject({ heldCost: 0n, spentCost: 0n, openCost: 0n });
      // Nothing is admitted as prepaid that the seller would charge for.
      const next = await capacity.reserve(ask(id));
      expect(next).toMatchObject({ ok: true, overflowHeldCost: WORST });
    });

    it('is UNKNOWN; the other one uses it all and is as uncertain, and the bill settles both', async () => {
      const { capacity, first, second, cap, bundle, states } = await served();
      const all = await capacity.settle(success(first, tokens(10, 90)));
      expect(all.overage?.split).toBe('UNKNOWN');
      expect(await bundle()).toMatchObject({ consumed: 100n, reserved: 0n });
      expect(await cap()).toMatchObject({ spentCost: 0n, openCost: 30n + WORST });
      await states(second, 30n);
      await states(first, 0n);
      expect(await cap()).toMatchObject({ heldCost: 0n, spentCost: 30n, openCost: 0n });
    });

    it('is UNKNOWN; the other one uses less than was left beside it and is prepaid', async () => {
      const { capacity, first, second, cap, bundle, states } = await served();
      const some = await capacity.settle(success(first, tokens(10, 60)));
      expect(some.overage?.split).toBe('NONE');
      expect(await bundle()).toMatchObject({ consumed: 100n });
      await states(second, 0n);
      expect(await cap()).toMatchObject({ spentCost: 0n, openCost: 0n });
    });

    it('is KNOWN again as soon as the bundle is consumed, whoever is still running', async () => {
      const { capacity, first, id } = await served();
      const running = await dispatch(ask(id));
      await capacity.settle(success(first, tokens(10, 90)));
      const next = await dispatch(ask(id));
      expect((await capacity.settle(success(next, tokens(5)))).overage?.split).toBe('KNOWN');
      expect((await capacity.settle(success(running, tokens(5)))).overage?.split).toBe('KNOWN');
    });

    it('is UNKNOWN from the sweep and from a late result as well', async () => {
      const { capacity, sweep } = engine();
      const { id, agreementId } = await account(1_000n, 100n);
      await dispatch(ask(id, { holdForMs: 2 * DAY }));
      const lost = await dispatch(ask(id));
      world.advance(HOUR);
      await sweep();
      expect(await agreementCap(agreementId)).toMatchObject({ spentCost: 0n, openCost: WORST });
      const { overage } = await capacity.settle(success(lost, tokens(30)));
      expect(overage?.split).toBe('UNKNOWN');
      expect(await agreementCap(agreementId)).toMatchObject({ spentCost: 0n, openCost: 30n });
    });
  });

  it('counts metered use that no estimate had foreseen', async () => {
    const { capacity } = engine();
    const { id, agreementId } = await account(1_000n, 100n);
    const reservation = await dispatch(ask(id));
    const { overage } = await capacity.settle(success(reservation, tokens(10, 200)));
    expect(overage).toMatchObject({ split: 'UNKNOWN', heldCost: 0n });
    expect(await agreementCap(agreementId)).toMatchObject({ openCost: 410n });
  });

  it('is UNKNOWN when nobody counted, and nothing when the seller turned the request away', async () => {
    const { capacity } = engine();
    const { id, agreementId } = await account(1_000n, 0n);
    const cut = await dispatch(ask(id));
    const lost = await capacity.settle(success(cut, null));
    expect(lost.overage?.split).toBe('UNKNOWN');
    const failed = { reachedProvider: true, definitiveError: true, usage: null };
    const refusedByKey = await capacity.settle({
      ...failed,
      reservationId: await dispatch(ask(id)),
      failure: 'UNSUPPORTED_MODEL',
    });
    expect(refusedByKey.overage?.split).toBe('NONE');
    const broken = await capacity.settle({
      ...failed,
      reservationId: await dispatch(ask(id)),
      failure: 'TEMPORARY_UPSTREAM',
    });
    expect(broken.overage?.split).toBe('UNKNOWN');
    // The whole worst case, and the input of the failed one.
    expect(await agreementCap(agreementId)).toMatchObject({ heldCost: 0n, openCost: WORST + 10n });
  });
});

describe('every way out frees the cap once', () => {
  it('release, not reached, and an expired hold that was never sent', async () => {
    const { capacity, sweep } = engine();
    const { id, agreementId } = await account(1_000n, 0n);
    const [a, b, c] = [
      held(await capacity.reserve(ask(id))),
      await dispatch(ask(id)),
      held(await capacity.reserve(ask(id))),
    ];
    expect(await agreementCap(agreementId)).toMatchObject({ heldCost: 3n * WORST });
    await capacity.release(a!, 'not needed');
    await capacity.release(a!, 'not needed');
    const notReached = { reachedProvider: false, definitiveError: false, usage: null };
    expect(await capacity.settle({ ...notReached, reservationId: b! })).not.toHaveProperty(
      'overage',
    );
    world.advance(DAY);
    await sweep();
    expect(await agreementCap(agreementId)).toMatchObject({
      heldCost: 0n,
      spentCost: 0n,
      openCost: 0n,
    });
    // It was released by mistake: the supplier had been reached after all.
    await capacity.settle(success(c!, tokens(10)));
    expect(await agreementCap(agreementId)).toMatchObject({ spentCost: 10n });
  });

  it('a lost request stays open; its late result replaces the estimate', async () => {
    const { capacity, sweep } = engine();
    const { id, agreementId } = await account(1_000n, 0n);
    const [late, resolved] = [await dispatch(ask(id)), await dispatch(ask(id))];
    world.advance(HOUR);
    await sweep();
    expect(await agreementCap(agreementId)).toMatchObject({ heldCost: 0n, openCost: 2n * WORST });
    await engine().db.$transaction((transaction) =>
      capacity.resolveOverflow(
        { reservationId: resolved, cost: 5n, operatorUserId: 'op', reason: 'bill' },
        { transaction },
      ),
    );
    const { overage } = await capacity.settle(success(late, tokens(10, 20)));
    expect(overage).toMatchObject({ split: 'KNOWN' });
    // What billing has posted is not posted again.
    const after = await capacity.settle(success(resolved, tokens(10, 20)));
    expect(after.overage).toMatchObject({ split: 'UNKNOWN', usage: null });
    expect(await agreementCap(agreementId)).toMatchObject({ openCost: 0n, spentCost: 55n });
  });
});

describe('a request sent beyond a limit that had new room before its result was booked', () => {
  const day = 86_400;
  it.each([
    ['the next window', { renews: true, windowSeconds: day }, DAY, false],
    ['use that aged out', { ...ROLLING, windowSeconds: 1_800 }, HOUR, false],
    ['a top-up', {}, HOUR, true],
  ])('is not taken for prepaid: %s', async (_name, quota, wait, topUp) => {
    const { capacity, db, sweep } = engine();
    for (const settled of [true, false]) {
      const { id, definitionId, agreementId } = await account(1_000n, 100n, {}, quota);
      await serve(capacity, id, tokens(100), { overflow: OVERFLOW });
      const reservation = await dispatch(ask(id, { holdForMs: 2 * wait }));
      expect(await agreementCap(agreementId)).toMatchObject({ heldCost: WORST });
      world.advance(wait);
      if (topUp)
        // As the route of the operator does it.
        await db.supplyQuotaDefinition.update({
          where: { id: definitionId },
          data: { allowance: 1_000n, updatedAt: world.now },
        });
      if (settled) await capacity.settle(success(reservation, tokens(10, 20)));
      else {
        world.advance(2 * wait);
        await sweep();
      }
      // What it cost at most stands against the cap until somebody has read the bill.
      expect(await agreementCap(agreementId)).toMatchObject({
        heldCost: 0n,
        spentCost: 0n,
        openCost: settled ? 50n : WORST,
      });
      const { overage } = await capacity.settle(success(reservation, tokens(10, 20)));
      expect(overage).toMatchObject({ split: 'UNKNOWN', heldCost: WORST });
      expect(await agreementCap(agreementId)).toMatchObject({ openCost: 50n });
    }
  });
});

describe('the caps', () => {
  it('are never passed by the holds of clients in two processes, five times over', async () => {
    const other = await startEngine(world);
    try {
      for (let round = 0; round < 5; round += 1) {
        const agreementId = uid('agr');
        const group = uid('grp');
        const under = { agreementId, quotaGroupIds: [group] };
        // Ten worst cases on the agreement, seven on the group, four on the first account.
        const a = await account(10n * WORST, 0n, under);
        const b = await account(10n * WORST, 0n, under);
        const c = await account(10n * WORST, 0n, { agreementId });
        const groupCap = await cap({ scope: 'QUOTA_GROUP', scopeId: group, capCost: 7n * WORST });
        const ownCap = await cap({ scope: 'ACCOUNT', scopeId: a.id, capCost: 4n * WORST + 1n });
        const engines = [engine(), other];
        const ids = [a.id, b.id, c.id];
        const results = await inParallel(60, (i) =>
          engines[i % 2]!.capacity.reserve(ask(ids[i % 3]!)),
        );
        const taken = admitted(results);
        expect(taken).toHaveLength(10);
        const { db, capacity } = engine();
        const caps = await db.supplyOverflowCap.findMany();
        const heldOn = (id: string) => caps.find((row) => row.id === id)!.heldCost;
        expect((await agreementCap(agreementId)).heldCost).toBe(10n * WORST);
        expect(heldOn(groupCap.id) <= 7n * WORST && heldOn(ownCap.id) <= 4n * WORST).toBe(true);
        expect(
          results.filter((r) => !r.ok).every((r) => !r.ok && r.reason === 'overflow_cap'),
        ).toBe(true);
        await inParallel(taken.length, async (i) => {
          await capacity.markDispatched(taken[i]!);
          await engines[i % 2]!.capacity.settle(success(taken[i]!, tokens(10, 5)));
        });
        expect(await agreementCap(agreementId)).toMatchObject({ heldCost: 0n, spentCost: 200n });
      }
    } finally {
      await other.app.close();
    }
  });

  it('name the one that refuses, and stand still outside their period', async () => {
    const { capacity } = engine();
    const { id } = await account(1_000n, 0n);
    const own = await cap({
      scope: 'ACCOUNT',
      scopeId: id,
      capCost: 500n,
      validTo: new Date(START.getTime() + HOUR),
    });
    held(await capacity.reserve(ask(id)));
    expect((await capacity.overflow([id])).get(id)).toMatchObject({
      authorized: true,
      capCost: 500n,
      heldCost: WORST,
      periodEnd: own.validTo!.toISOString(),
    });
    world.advance(HOUR);
    expect(await capacity.reserve(ask(id))).toEqual({
      ok: false,
      reason: 'overflow_cap',
      limitedBy: { kind: 'overflow_cap', scope: 'ACCOUNT', scopeId: id },
      resetsAt: null,
    });
    expect((await capacity.overflow([id])).get(id)?.authorized).toBe(false);
  });

  it('have to allow for the money the seller is confirmed to hold', async () => {
    const { capacity, db } = engine();
    const { id } = await account(1_000n, 500n);
    const confirm = (exposureCost: bigint) =>
      db.supplyOverageControl.create({
        data: {
          accountId: id,
          kind: 'SELLER_BALANCE',
          inForce: true,
          balances: [],
          exposureCost,
          asOf: world.now,
          validUntil: new Date(world.now.getTime() + DAY),
          reason: 'read on the seller page',
          createdByUserId: 'op',
          createdAt: world.now,
        },
      });
    await confirm(1_001n);
    expect(await capacity.reserve(ask(id))).toMatchObject({ reason: 'overflow_cap' });
    world.advance(1_000);
    await confirm(1_000n);
    held(await capacity.reserve(ask(id)));
  });

  it('are shown by availability: a used-up bundle still admits while a cap has room', async () => {
    const { capacity } = engine();
    const { id } = await account(WORST, 0n);
    const admits = async () => (await capacity.availability([id])).get(id)?.admits;
    expect(await admits()).toBe(true);
    held(await capacity.reserve(ask(id)));
    expect(await admits()).toBe(false);
  });
});
