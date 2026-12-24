// (a) Money twice or not at all: a request at the end of a bundle, interrupted at every write, retried,
// failed over to other capacity and back. The customer pays once, the bundle and the metered part are
// counted once, and a cap never has less than the seller took.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  atMuxai,
  atSeller,
  contracted,
  expectOneTruth,
  meteredRoute,
  recover,
  syntheticModel,
} from './contracted-world.ts';
import { WriteFaults } from './faults.ts';
import { World, type Customer } from './world.ts';

let w: World;
let customer: Customer;
let modelId: string;

beforeAll(async () => {
  w = await World.start();
  customer = await w.customer();
});
afterAll(() => w?.stop());
beforeEach(async () => {
  await w.control.contracted.faults({});
  await w.control.faults({});
  await w.retireAll();
  modelId = await syntheticModel(w);
});

const chat = (extra: object = {}) => w.chat(customer, { model: modelId, ...extra });
const make = (bundle: number, extra: Partial<Parameters<typeof contracted>[1]> = {}) =>
  contracted(w, { customers: [customer], modelId, bundle, ...extra });
const chargesOf = (requestId: string) =>
  w.t.db.usageRecord.findMany({ where: { requestId }, include: { attempts: true } });
const idOf = (res: { headers: Record<string, unknown> }) => String(res.headers['x-request-id']);

describe('a request interrupted at every one of its writes', () => {
  it.each([
    ['across the end of the bundle', 20, false],
    ['across the end of the bundle, streamed', 20, true],
    ['beyond the bundle', 0, false],
    ['beyond the bundle, streamed', 0, true],
  ])(
    '%s, is counted once everywhere',
    async (_name, bundle, stream) => {
      const faults = await WriteFaults.open(w.t.env.DATABASE_URL);
      let served = 0;
      try {
        for (let nth = 1; nth < 120; nth += 1) {
          // An account of its own for every write, so that each request meets the same bundle.
          const own = await make(bundle || 1, { mode: 'HYBRID' });
          if (bundle === 0) expect((await chat()).statusCode).toBe(200);
          const { result: res, failedAt } = await faults.during(nth, () => chat({ stream }));
          await recover(w);
          w.t.clock.reset();
          const where = `write ${nth} (${failedAt}): ${res.statusCode}`;
          const { accepted } = await atSeller(w, own.accountId);
          const records = await chargesOf(idOf(res));
          expect(records.length, where).toBeLessThanOrEqual(1);
          const before = bundle === 0 ? 1 : 0;
          expect(accepted - before, where).toBeLessThanOrEqual(1);
          if (res.statusCode === 200 && !res.payload.includes('"error"'))
            expect(records, where).toHaveLength(1);
          try {
            await expectOneTruth(w, customer, [own]);
          } catch (error) {
            throw new Error(`${where}\n${String(error)}`, { cause: error });
          }
          await w.retire(own.poolId);
          if (!failedAt) {
            served = nth;
            break;
          }
        }
      } finally {
        await faults.close();
      }
      console.warn(_name, served);
      expect(served, 'the last run had no write to fail').toBeGreaterThan(5);
    },
    600_000,
  );
});

describe('a request that cannot write one table at all', () => {
  it('is counted once everywhere after the recovery', async () => {
    const faults = await WriteFaults.open(w.t.env.DATABASE_URL);
    const wrong: string[] = [];
    try {
      const first = await make(20, { mode: 'HYBRID' });
      const { committed } = await faults.during(0, () => chat());
      await recover(w);
      w.t.clock.reset();
      await w.retire(first.poolId);
      const tables = [...new Set(committed)];
      expect(tables).toEqual(
        expect.arrayContaining(['supply_overflow_usages', 'usage_records', 'reservations']),
      );
      for (const table of tables)
        for (const stream of [false, true]) {
          const own = await make(20, { mode: 'HYBRID' });
          const { result: res } = await faults.during(-1, () => chat({ stream }), table);
          await recover(w);
          w.t.clock.reset();
          try {
            expect((await atSeller(w, own.accountId)).accepted).toBeLessThanOrEqual(1);
            expect((await chargesOf(idOf(res))).length).toBeLessThanOrEqual(1);
            await expectOneTruth(w, customer, [own]);
          } catch (error) {
            wrong.push(`${table} ${stream ? 'streamed' : ''} ${res.statusCode}: ${String(error)}`);
          }
          await w.retire(own.poolId);
        }
    } finally {
      await faults.close();
    }
    expect(wrong).toEqual([]);
  }, 600_000);
});

describe('an open split that operators close', () => {
  it.each([
    ['the settlement arrived', null],
    ['the settlement never arrived', 'supply_usage_events'],
  ])('has one figure in both books when %s, whoever is first', async (_name, table) => {
    const own = await make(20, { mode: 'HYBRID' });
    const faults = await WriteFaults.open(w.t.env.DATABASE_URL);
    let res: Awaited<ReturnType<typeof chat>>;
    try {
      ({ result: res } = await faults.during(table ? -1 : 0, () => chat(), table));
    } finally {
      await faults.close();
    }
    const [record] = await chargesOf(idOf(res));
    const { charged } = record!;
    const billed = Number((await atSeller(w, own.accountId)).overflow.costNanoUsd);
    const resolve = (nano: number, extra: object = {}) =>
      w.operator.request('POST', `/api/admin/billing/reconciliation/usage/${record!.id}/resolve`, {
        supplierCost: (nano / 1e9).toFixed(9),
        reason: 'invoice of the seller',
        ...extra,
      });
    // Before the engine knows the result it takes no figure.
    if (table) expect((await resolve(billed)).statusCode).toBe(409);
    await w.advance(3 * 3_600_000);
    await w.sweep();
    w.t.clock.reset();
    const four = () =>
      Promise.all([resolve(billed), resolve(billed + 100), resolve(billed), resolve(billed + 200)]);
    if (table) {
      // Swept, and nobody has decided what the lost settlement took of the bundle: no cost is booked.
      const { capacityReservationId } = record!.attempts[0]!;
      const books = async () => [await chargesOf(idOf(res)), await atMuxai(w, own)];
      const before = await books();
      const early = await four();
      expect(early.map(({ statusCode }) => statusCode)).toEqual([409, 409, 409, 409]);
      for (const answer of early)
        expect(answer.json()).toMatchObject({
          error: {
            code: 'CAPACITY_IN_RECONCILE',
            details: { reservationIds: [capacityReservationId] },
          },
        });
      expect(await books()).toEqual(before);
      await w.ok('POST', `/capacity/reservations/${capacityReservationId}/resolve`, {
        outcome: 'KEEP_ESTIMATE',
        reason: 'nothing else is known',
      });
    }
    const above = await resolve(5_000_000);
    expect(above.statusCode, above.body).toBe(409);
    const answers = await four();
    expect(answers.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409, 409, 409]);
    const again = await resolve(billed + 300, { confirmAboveBound: true });
    expect(again.statusCode, again.body).toBe(409);
    const [after] = await chargesOf(idOf(res));
    expect(after!.charged, 'the customer pays nothing more').toBe(charged);
    const usage = await w.t.db.supplyOverflowUsage.findUniqueOrThrow({
      where: { reservationId: after!.attempts[0]!.capacityReservationId! },
    });
    expect(usage.cost).toBe(after!.supplierCost);
    expect(after!.attempts[0]!.overflowResolvedCost).toBe(usage.cost);
    expect((await atMuxai(w, own)).counted).toEqual([usage.cost]);
    await expectOneTruth(w, customer, [own]);
  });
});

describe('failover', () => {
  it('from a hybrid account to a second one and to a metered provider charges once', async () => {
    const poolId = await w.pool([customer.workspaceId]);
    const one = await make(20, { mode: 'HYBRID', poolId });
    const two = await make(20, { mode: 'HYBRID', poolId });
    const metered = await meteredRoute(w, modelId);
    const faults: [string, object][] = [
      ['a server error', { serverError: 500 }],
      ['a malformed answer', { malformedBody: true }],
      ['a used-up shared limit', { sharedQuotaExhausted: true }],
      ['a rate limit', { rateLimit: { resetSeconds: 1 } }],
    ];
    for (const [name, fault] of faults)
      for (const stream of [false, true]) {
        await w.control.contracted.faults(fault);
        const res = await chat({ stream });
        await w.control.contracted.faults({});
        const records = await chargesOf(idOf(res));
        expect(records, name).toHaveLength(1);
        const { attempts, charged, supplierCost, reconciliation } = records[0]!;
        const tried = attempts.map(({ result, supplyAccountId }) => [result, supplyAccountId]);
        const last = attempts.find(({ result }) => result === 'success');
        if (last) {
          expect(last.supplyAccountId, JSON.stringify(tried)).toBeNull();
          expect(charged).toBeGreaterThan(0n);
        } else expect(charged, JSON.stringify(tried)).toBe(0n);
        // What a failed attempt may have cost is open or known, never left out in silence.
        const open = attempts.some(({ overflowSplit }) => overflowSplit === 'UNKNOWN');
        expect(supplierCost === null, `${name} ${reconciliation}`).toBe(open);
        await w.advance(61_000);
        await w.t.db.supplyEnforcementHold.updateMany({
          where: { scopeId: { in: [one.accountId, two.accountId] }, liftedAt: null },
          data: { liftedAt: new Date() },
        });
        await w.t.db.supplyQuotaWindow.updateMany({
          where: { definitionId: { in: [one.definitionId, two.definitionId] } },
          data: { exhaustedAt: null, exhaustedUntil: null },
        });
      }
    expect((await w.supplierSideOf(metered)).accepted).toBeGreaterThan(0);
    await recover(w);
    await expectOneTruth(w, customer, [one, two]);
    w.t.clock.reset();
  }, 180_000);

  it('from a failing metered provider back to the bundle counts the bundle once', async () => {
    const own = await make(5_000);
    const metered = await meteredRoute(w, modelId, 1);
    const { id } = await w.ok('POST', '/routing/policies', {
      scope: 'MODEL',
      scopeId: modelId,
      strategy: 'API_PREFERRED',
    });
    await w.ok('POST', `/routing/policies/${id}/activate`);
    await w.control.faults({ accountId: metered.supplierAccount, serverError: 500 });
    const res = await chat();
    await w.control.faults({});
    expect(res.statusCode, res.body).toBe(200);
    const [record] = await chargesOf(idOf(res));
    expect(record!.attempts.at(-1)).toMatchObject({ supplyAccountId: own.accountId });
    expect((await atSeller(w, own.accountId)).accepted).toBe(1);
    await expectOneTruth(w, customer, [own]);
  }, 60_000);

  it('of many clients at the end of a bundle loses and doubles nothing', async () => {
    for (let round = 0; round < 3; round += 1) {
      modelId = await syntheticModel(w);
      const poolId = await w.pool([customer.workspaceId]);
      const own = await make(300, { mode: 'HYBRID', poolId, overflowCap: '0.00002' });
      const other = await make(300, { mode: 'HYBRID', poolId, overflowCap: '0.00002' });
      await w.control.contracted.faults({ serverError: 500, times: 5 });
      const answers = await Promise.all(
        Array.from({ length: 30 }, (_, i) => chat({ stream: i % 2 === 0 })),
      );
      const counts = new Map<number, number>();
      for (const { statusCode } of answers)
        counts.set(statusCode, (counts.get(statusCode) ?? 0) + 1);
      for (const res of answers) expect((await chargesOf(idOf(res))).length).toBeLessThanOrEqual(1);
      await recover(w);
      w.t.clock.reset();
      await expectOneTruth(w, customer, [own, other]);
      for (const account of [own, other]) {
        const { counted } = await atMuxai(w, account);
        for (const amount of counted) expect(amount).toBeLessThanOrEqual(20_000n);
      }
      expect(counts.get(200) ?? 0, JSON.stringify([...counts])).toBeGreaterThan(5);
      await w.retire(poolId);
    }
  }, 180_000);
});
