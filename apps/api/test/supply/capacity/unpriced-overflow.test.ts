// A limit beyond which the seller goes on and charges, while MuxAI can hold no worst case of that on a
// cap: no metered rate, a dimension without a price, or no cap. Such an account does not serve at all,
// not even what fits, because an estimate that was too low would be billed past every cap (D-P3-6).
// Prices: 1 nano-USD per input token, 2 per output token.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type {
  AccountOverageFacts,
  CapacityReserveInput,
  SessionPrincipal,
  UnitPrices,
} from '@muxai/contracts';
import { CapacityReservationsService } from '../../../src/domains/supply/capacity/capacity-reservations.service.ts';
import {
  DAY,
  define,
  held,
  HOUR,
  MODEL,
  request,
  START,
  success,
  uid,
  usage,
  useEngine,
} from './harness.ts';

const { world, engine } = useEngine();

const OPERATOR: SessionPrincipal = {
  kind: 'session',
  userId: 'op',
  sessionId: 's',
  workspaceId: 'ws',
  role: 'ADMIN',
  isPlatformOperator: true,
  workspaceIsReseller: false,
};

const PRICES: UnitPrices = {
  input: 1_000_000n,
  cachedInput: 500_000n,
  cacheWrite: 1_000_000n,
  output: 2_000_000n,
};
const OVERFLOW = { unitCosts: PRICES, costRateId: 'rate' };
const facts = (over: Partial<AccountOverageFacts> = {}): AccountOverageFacts => ({
  commercialMode: 'HYBRID',
  overage: 'AUTOMATIC_METERED',
  supplierHardStopAvailable: true,
  quotaReport: true,
  chargeUnits: ['TOKENS_TOTAL'],
  modelIds: [MODEL],
  exclusiveUse: true,
  overflowCap: 1_000n,
  ...over,
});
const tokens = (inputTokens: number, outputTokens = 0) => usage({ inputTokens, outputTokens });
const ask = (id: string, over: Partial<CapacityReserveInput> = {}) =>
  request(id, { overflow: OVERFLOW, ...over });

/** A bundle of 1,000 tokens beyond which the seller charges; one request takes 100 at most. */
const bundle = (scopeId: string, over: object = {}) =>
  define(engine().db, {
    scopeId,
    unit: 'TOKENS_TOTAL',
    renews: false,
    overflowMetered: true,
    anchorAt: START,
    windowSeconds: 30 * 86_400,
    allowance: 1_000n,
    stalePolicy: 'BLOCK_WHEN_STALE',
    ...over,
  });
async function account(overage: AccountOverageFacts | null, quota = {}, over = {}) {
  const id = world.account({ overage, ...over });
  await bundle(id, quota);
  return id;
}
/** An operator says that the seller's own stop is on. */
const confirmStop = (accountId: string) =>
  engine().db.supplyOverageControl.create({
    data: {
      accountId,
      kind: 'HARD_STOP_ENABLED',
      inForce: true,
      asOf: world.now,
      validUntil: new Date(world.now.getTime() + DAY),
      reason: 'set on the seller page',
      createdByUserId: 'op',
      createdAt: world.now,
    },
  });
/** The planning rate that economics has on file, with or without what the seller charges beyond. */
const rate = (accountId: string, metered: boolean, modelId: string | null = null) => {
  const { input, cachedInput, cacheWrite, output } = PRICES;
  return engine().db.supplyCostRate.create({
    data: {
      versionId: randomUUID(),
      accountId,
      modelId,
      input,
      cachedInput,
      cacheWrite,
      output,
      ...(metered
        ? {
            overflowInput: input,
            overflowCachedInput: cachedInput,
            overflowCacheWrite: cacheWrite,
            overflowOutput: output,
          }
        : {}),
      termId: 'term',
      landedCost: 1n,
      allowance: 1n,
      allowanceUnit: 'TOKENS_TOTAL',
      targetUtilizationBps: 10_000,
      validFrom: START,
      createdByUserId: 'op',
    },
  });
};
const gaps = async (id: string) => (await engine().capacity.overageControlGaps([id])).get(id);
const view = async (id: string, modelId?: string) =>
  (await engine().capacity.availability([id], modelId ? { modelId } : {})).get(id)!;
const UNCONTROLLED = {
  ok: false,
  reason: 'overage_uncontrolled',
  limitedBy: { kind: 'none' },
  resetsAt: null,
};
const NO_CAP = 'NO_SUPPLIER_HARD_STOP';
const NO_RATE = 'NO_OVERFLOW_RATE';

describe('a metered overflow without a computable worst case', () => {
  const image = { requests: 1, inputTokens: 10, maxOutputTokens: 90, images: 1 };
  const stopped = async (overage: AccountOverageFacts) => {
    const id = await account(overage);
    await confirmStop(id);
    return id;
  };
  it.each<[string, () => Promise<string>, Partial<CapacityReserveInput>]>([
    ['no metered rate', () => account(facts()), { overflow: null }],
    ['a dimension without a price', () => account(facts()), { estimate: image }],
    ['no cap of the agreement', () => account(facts({ overflowCap: null })), {}],
    ['no cap, and a confirmed stop', () => stopped(facts({ overflowCap: null })), {}],
    ['a bundle whose limit says so', () => stopped(facts({ commercialMode: 'BUNDLE' })), {}],
    ['a limit without a profile', () => account(null), {}],
  ])('is not used at all: %s', async (_name, arrange, over) => {
    const { capacity, db } = engine();
    const id = await arrange();
    const input = ask(id, over);
    expect(await capacity.reserve({ ...input, dryRun: true })).toEqual(UNCONTROLLED);
    expect(await capacity.reserve(input)).toEqual(UNCONTROLLED);
    expect(await db.supplyCapacityReservation.count()).toBe(0);
    expect(await db.supplyOverflowUsage.count()).toBe(0);
    expect(await db.supplyOverflowCap.count({ where: { heldCost: { not: 0n } } })).toBe(0);
    expect((await view(id)).windows).toMatchObject([{ reserved: 0n, consumed: 0n }]);
    expect((await view(id)).inFlight).toBe(0);
  });

  it('is used where the worst case can be held, or where MuxAI stops and the seller too', async () => {
    const { capacity } = engine();
    held(await capacity.reserve(ask(await account(facts()))));
    const plain = await account(facts({ commercialMode: 'BUNDLE' }), { overflowMetered: false });
    await confirmStop(plain);
    held(await capacity.reserve(ask(plain, { overflow: null })));
    held(await capacity.reserve(ask(await account(null, { overflowMetered: false }))));
  });

  it('is a gap as soon as a rate card without it is in force, until one with it is', async () => {
    const id = await account(facts());
    expect(await gaps(id), 'without a rate card no request arrives at all').toBeUndefined();
    await rate(id, false);
    expect(await gaps(id)).toEqual([NO_RATE]);
    expect(await view(id)).toMatchObject({
      admits: false,
      refusal: { reason: 'overage_uncontrolled' },
    });
    await confirmStop(id);
    expect(await gaps(id), 'the limit says that the seller goes on').toEqual([NO_RATE]);
    await rate(id, true);
    expect(await gaps(id)).toBeUndefined();
    expect(await view(id)).toMatchObject({ admits: true, refusal: null });
  });

  it('is judged by the rate of the model', async () => {
    const id = await account(facts({ modelIds: [MODEL, 'model-b'] }));
    const versionId = randomUUID();
    const metered = await rate(id, true);
    const { sequence: _s, ...all } = metered;
    const bare = { overflowInput: null, overflowCachedInput: null };
    await engine().db.supplyCostRate.createMany({
      data: [
        { ...all, id: randomUUID(), versionId },
        {
          ...all,
          ...bare,
          overflowCacheWrite: null,
          overflowOutput: null,
          id: randomUUID(),
          versionId,
          modelId: 'model-b',
        },
      ],
    });
    expect((await view(id, MODEL)).admits).toBe(true);
    expect((await view(id, 'model-b')).admits).toBe(false);
    expect(await gaps(id)).toEqual([NO_RATE]);
  });

  it('is a gap of a bundle whose limit says that the seller goes on', async () => {
    const id = await account(facts({ commercialMode: 'BUNDLE' }));
    await confirmStop(id);
    expect(await gaps(id)).toEqual([NO_CAP]);
    expect((await view(id)).refusal).toMatchObject({ reason: 'overage_uncontrolled' });
    await rate(id, false);
    expect(await gaps(id), 'a cap alone would not help').toEqual([NO_CAP, NO_RATE]);
  });
});

describe('a limit that turns metered under requests on their way', () => {
  // The only way left to a request without a hold on a cap: it was sent while nothing said that the
  // seller goes on. Two accounts share the group; only the hybrid one may overflow.
  async function onTheWay() {
    const group = uid('grp');
    const { capacity } = engine();
    const plain = world.account({
      overage: facts({ commercialMode: 'BUNDLE' }),
      quotaGroupIds: [group],
    });
    const hybrid = world.account({ overage: facts(), quotaGroupIds: [group] });
    await bundle(plain, { overflowMetered: false });
    await confirmStop(plain);
    const sent = held(await capacity.reserve(ask(plain, { overflow: null })));
    expect(await capacity.markDispatched(sent)).toBe(true);
    const shared = await bundle(group, { scope: 'QUOTA_GROUP', allowance: 150n });
    return { capacity, plain, hybrid, sent, shared };
  }

  it('asks an operator about the request that used more, and refuses the next one', async () => {
    const { capacity, plain, sent } = await onTheWay();
    const more = success(sent, tokens(10, 190));
    const unanswered = { split: 'UNKNOWN', usage: null, heldCost: 0n };
    expect((await capacity.settle(more)).overage).toEqual(unanswered);
    expect((await capacity.settle(more)).overage, 'asked again').toEqual(unanswered);
    expect(await engine().db.supplyOverflowUsage.count()).toBe(0);
    expect((await capacity.reserve(ask(plain, { overflow: null }))).ok).toBe(false);
  });

  it('asks nothing about what the seller turned away', async () => {
    const { capacity, sent, shared } = await onTheWay();
    await engine().db.supplyQuotaDefinition.update({
      where: { id: shared.id },
      data: { allowance: 0n },
    });
    const turnedAway = await capacity.settle({
      reservationId: sent,
      reachedProvider: true,
      definitiveError: true,
      usage: null,
      failure: 'QUOTA_EXHAUSTED',
    });
    expect(turnedAway).not.toHaveProperty('overage');
  });

  it('asks about the other one, whose worst case is on the cap, when only a hold stood in the way', async () => {
    const { capacity, hybrid, sent } = await onTheWay();
    const other = held(await capacity.reserve(ask(hybrid)));
    expect(await capacity.markDispatched(other)).toBe(true);
    // 90 fit into the 150 that nobody has consumed, but only 50 beside the hold of 100. The other
    // one fitted when it was sent, so nothing is held for it, but it has a rate and its cap.
    expect(await capacity.settle(success(sent, tokens(10, 80)))).not.toHaveProperty('overage');
    const { overage } = await capacity.settle(success(other, tokens(10, 90)));
    expect(overage).toMatchObject({ split: 'UNKNOWN', heldCost: 0n });
    const caps = (await capacity.overflow([hybrid])).get(hybrid);
    expect(caps).toMatchObject({ heldCost: 0n, openCost: 190n });
  });
});

describe('a request beside a lost one that waits for reconciliation', () => {
  /** 100 are left. A is lost and counts 100, then B uses 100 input tokens. */
  async function beside() {
    const { capacity, sweep, db } = engine();
    const id = await account(facts(), { allowance: 100n });
    const send = async (over: Partial<CapacityReserveInput> = {}) => {
      const reservation = held(await capacity.reserve(ask(id, over)));
      expect(await capacity.markDispatched(reservation)).toBe(true);
      return reservation;
    };
    const lost = await send();
    world.advance(HOUR);
    await sweep();
    const second = await send();
    const { overage } = await capacity.settle(success(second, tokens(100)));
    expect(overage).toMatchObject({ split: 'UNKNOWN' });
    const cap = async () => {
      const { spentCost, openCost, heldCost } = (await capacity.overflow([id])).get(id)!;
      expect(heldCost).toBe(0n);
      return { spent: spentCost, open: openCost };
    };
    expect(await cap()).toEqual({ spent: 0n, open: 100n });
    const bundle = async () => (await view(id)).windows[0]!;
    const splitOf = async (reservationId: string) =>
      (await db.supplyOverflowUsage.findUniqueOrThrow({ where: { reservationId } })).split;
    const states = (reservationId: string, cost: bigint) =>
      db.$transaction((transaction) =>
        capacity.resolveOverflow(
          { reservationId, cost, operatorUserId: 'op', reason: 'the invoice' },
          { transaction },
        ),
      );
    return { capacity, id, send, lost, second, cap, bundle, splitOf, states };
  }
  const outputOnly = (n: number) => ({
    estimate: { requests: 1, inputTokens: 0, maxOutputTokens: n },
  });

  it('is open, and what the late result leaves free is not given to a third one', async () => {
    const { capacity, send, lost, second, cap, bundle, states } = await beside();
    // The seller had 60 left for the second one and bills 40.
    const late = await capacity.settle(success(lost, tokens(40)));
    expect(late.overage).toMatchObject({ split: 'UNKNOWN' });
    expect(await bundle()).toMatchObject({ consumed: 100n, available: 0n });
    const third = await send(outputOnly(60));
    expect((await capacity.settle(success(third, tokens(0, 60)))).overage).toMatchObject({
      split: 'KNOWN',
      heldCost: 120n,
    });
    // The seller bills 40 input and 60 output tokens, 160 in all.
    expect(await cap()).toEqual({ spent: 120n, open: 140n });
    await states(second, 40n);
    await states(lost, 0n);
    expect(await cap()).toEqual({ spent: 160n, open: 0n });
  });

  it('is open as well when the late result confirms the estimate', async () => {
    const { capacity, id, lost, second, cap, bundle, states } = await beside();
    const late = await capacity.settle(success(lost, tokens(10, 90)));
    expect(late.overage).toMatchObject({ split: 'UNKNOWN' });
    expect(await bundle()).toMatchObject({ consumed: 100n, available: 0n });
    expect(await cap()).toEqual({ spent: 0n, open: 290n });
    await states(second, 100n);
    await states(lost, 0n);
    expect(await cap()).toEqual({ spent: 100n, open: 0n });
    expect(await capacity.reserve(ask(id))).toMatchObject({ ok: true, overflowHeldCost: 190n });
  });

  it('does not make the next one uncertain, for which nothing was left either way', async () => {
    const { capacity, send, cap } = await beside();
    const { overage } = await capacity.settle(success(await send(), tokens(5)));
    expect(overage).toMatchObject({ split: 'KNOWN' });
    expect(await cap()).toEqual({ spent: 5n, open: 100n });
  });

  it.each([
    ['nothing was sent', { outcome: 'NOT_SENT' as const, reason: 'log' }, 'NONE', 100n],
    ['the estimate stands', { outcome: 'KEEP_ESTIMATE' as const, reason: 'log' }, 'UNKNOWN', 290n],
  ])('is open after an operator closed the lost one: %s', async (_name, decision, split, open) => {
    const { lost, second, cap, bundle, splitOf, states } = await beside();
    await engine()
      .app.get(CapacityReservationsService)
      .resolve(lost, decision, { operatorUserId: 'op', reason: 'log of the seller' }, OPERATOR);
    expect(await splitOf(lost)).toBe(split);
    expect(await splitOf(second)).toBe('UNKNOWN');
    expect(await bundle()).toMatchObject({ consumed: 100n, available: 0n });
    expect(await cap()).toEqual({ spent: 0n, open });
    await states(second, 0n);
    expect(await cap()).toEqual({ spent: 0n, open: open - 100n });
  });

  it('is prepaid when it fits beside the whole estimate', async () => {
    const { capacity, sweep } = engine();
    const id = await account(facts(), { allowance: 200n });
    const lost = held(await capacity.reserve(ask(id)));
    await capacity.markDispatched(lost);
    world.advance(HOUR);
    await sweep();
    const other = held(await capacity.reserve(ask(id)));
    await capacity.markDispatched(other);
    expect((await capacity.settle(success(other, tokens(100)))).overage?.split).toBe('NONE');
    expect((await capacity.settle(success(lost, tokens(40)))).overage?.split).toBe('NONE');
    expect((await view(id)).windows[0]).toMatchObject({ consumed: 140n });
  });

  it('is judged by the figure of the seller once that has replaced the estimate', async () => {
    const { capacity, id, send } = await beside();
    world.advance(HOUR);
    await engine().db.supplyQuotaWindow.updateMany({
      where: { definition: { scopeId: id } },
      data: { consumed: 100n, lastSyncAt: world.now },
    });
    const { overage } = await capacity.settle(success(await send(), tokens(5)));
    expect(overage).toMatchObject({ split: 'KNOWN' });
  });
});

it('is open when another request took the room that was held for it', async () => {
  const { capacity } = engine();
  const id = await account(facts(), { allowance: 100n });
  const [first, second] = [
    held(await capacity.reserve(ask(id))),
    held(await capacity.reserve(ask(id))),
  ];
  await capacity.markDispatched(first);
  await capacity.markDispatched(second);
  expect((await capacity.settle(success(second, tokens(100)))).overage?.split).toBe('UNKNOWN');
  // One of the two was prepaid, and only the seller knows which.
  expect((await capacity.settle(success(first, tokens(10, 90)))).overage?.split).toBe('UNKNOWN');
  expect((await capacity.overflow([id])).get(id)).toMatchObject({ spentCost: 0n, openCost: 290n });
});

/** The same numbers in every run. */
function random(seed: number) {
  let state = seed;
  return (below: number): number => {
    state = (state * 48_271) % 2_147_483_647;
    return state % below;
  };
}

it('never has less on the cap than a seller with an order of its own bills, whatever is lost', async () => {
  const { capacity, sweep } = engine();
  let [billed, uncertain] = [0, 0];
  for (let seed = 1; seed <= 40; seed += 1) {
    const dice = random(seed);
    const allowance = 100 + dice(200);
    const id = await account(facts({ overflowCap: 1_000_000n }), { allowance: BigInt(allowance) });
    let left = allowance;
    let bill = 0;
    interface Sent {
      reservation: string;
      input: number;
      output: number;
      served: boolean;
    }
    const running: Sent[] = [];
    const lost: Sent[] = [];
    const take = (from: Sent[]): Sent => from.splice(dice(from.length), 1)[0]!;
    // The seller charges the end of a request beyond what is left, and output comes last.
    const atSeller = (sent: Sent): void => {
      if (sent.served) return;
      sent.served = true;
      const prepaid = Math.min(left, sent.input + sent.output);
      left -= prepaid;
      const input = Math.max(0, sent.input - prepaid);
      bill += input + 2 * (sent.input + sent.output - prepaid - input);
    };
    const close = async (from: Sent[]) => {
      const sent = take(from);
      atSeller(sent);
      await capacity.settle(success(sent.reservation, tokens(sent.input, sent.output)));
    };
    for (let step = 0; step < 24; step += 1) {
      const what = dice(8);
      if (what < 3 && running.length < 4) {
        const reservation = held(await capacity.reserve(ask(id)));
        expect(await capacity.markDispatched(reservation)).toBe(true);
        running.push({ reservation, input: dice(11), output: dice(91), served: false });
      } else if (what === 3 && running.length > 0) {
        atSeller(running[dice(running.length)]!);
      } else if (what < 6 && running.length > 0) {
        await close(running);
      } else if (what === 6 && running.length > 0) {
        for (const sent of running) atSeller(sent);
        world.advance(HOUR);
        await sweep();
        lost.push(...running.splice(0));
      } else if (what === 7 && lost.length > 0) {
        await close(lost);
      }
    }
    while (running.length > 0) await close(running);
    while (lost.length > 0) await close(lost);
    const { spentCost, openCost } = (await capacity.overflow([id])).get(id)!;
    if (bill > 0) billed += 1;
    if (openCost > 0n) uncertain += 1;
    const where = `seed ${seed}`;
    expect(spentCost + openCost, where).toBeGreaterThanOrEqual(BigInt(bill));
    expect((await view(id)).windows[0]!.available, where).toBeLessThanOrEqual(BigInt(left));
  }
  expect(Math.min(billed, uncertain), 'the runs reach the end of the bundle').toBeGreaterThan(20);
}, 60_000);
