// Everything at once: two processes reserve, dispatch, settle, fail, release, vanish, sweep, report
// and edit limits over nested scopes while time moves. Seeded, so a failure can be repeated.
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { SupplyFailureClass } from '@muxai/contracts';
import {
  define,
  MINUTE,
  request,
  SECOND,
  startEngine,
  success,
  usage,
  useEngine,
  type Engine,
} from './harness.ts';

const { world, engine } = useEngine();
let other: Engine;
beforeAll(async () => {
  other = await startEngine(world, 'api');
});
afterAll(() => other.app.close());

function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return state / 4_294_967_296;
  };
}

it.each([1, 2, 3, 4])(
  'no limit is ever exceeded and nothing is orphaned (seed %i)',
  async (seed) => {
    const { db } = engine();
    const next = random(seed);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
    const accounts = [
      world.account({ agreementId: 'A', quotaGroupIds: ['a1', 'a0'], accountMaxConcurrency: 8 }),
      world.account({ agreementId: 'A', quotaGroupIds: ['a1', 'a0'] }),
      world.account({ agreementId: 'A', quotaGroupIds: ['a0'], groupMaxConcurrency: { a0: 15 } }),
      world.account({ agreementId: 'A' }),
      world.account({ agreementId: 'B', quotaGroupIds: ['b0'] }),
    ];
    for (const scopeId of accounts) await define(db, { scopeId, allowance: 12n });
    await define(db, { scope: 'QUOTA_GROUP', scopeId: 'a1', allowance: 15n });
    await define(db, { scope: 'QUOTA_GROUP', scopeId: 'a0', allowance: 20n, windowSeconds: 300 });
    await define(db, {
      scope: 'AGREEMENT',
      scopeId: 'A',
      allowance: 40n,
      windowKind: 'ROLLING',
      windowSeconds: 120,
      bucketSeconds: 10,
    });
    const editable = await define(db, { scope: 'AGREEMENT', scopeId: 'B', allowance: 10n });

    // Exhaustion is rare: it closes a limit for a while, and then little else happens.
    const failures: SupplyFailureClass[] = [
      ...Array.from({ length: 9 }, () => 'NETWORK_TIMEOUT' as const),
      'QUOTA_EXHAUSTED',
    ];
    const one = async (dice: number, account: string, failure: SupplyFailureClass, i: number) => {
      const [first, second] = i % 2 === 0 ? [engine(), other] : [other, engine()];
      if (dice < 0.05) return void (await first.sweep());
      if (dice < 0.08) {
        return void (await db.supplyQuotaDefinition.update({
          where: { id: editable.id },
          data: { allowance: BigInt(5 + (i % 6)) },
        }));
      }
      const result = await first.capacity.reserve(request(account, { holdForMs: 30 * SECOND }));
      if (!result.ok) return;
      const id = result.reservationId;
      if (dice < 0.15) return; // the process dies before dispatch
      if (dice < 0.25) return second.capacity.release(id, 'not needed');
      if (!(await first.capacity.markDispatched(id))) return second.capacity.release(id, 'fenced');
      if (dice < 0.35) return; // the process dies after dispatch
      if (dice < 0.5) {
        const failed = { ...success(id, null), failure, definitiveError: dice < 0.42 };
        return void (await second.capacity.settle(failed));
      }
      const settle = success(id, usage({ inputTokens: 5 }));
      await Promise.all([first.capacity.settle(settle), second.capacity.settle(settle)]);
    };

    for (let round = 0; round < 12; round += 1) {
      await Promise.all(
        Array.from({ length: 40 }, (_, i) => one(next(), pick(accounts), pick(failures), i)),
      );
      const left = await engine().capacity.invariants();
      expect(left.filter((d) => d.invariant !== 5)).toEqual([]);
      const windows = await db.supplyQuotaWindow.findMany({ include: { definition: true } });
      for (const w of windows) {
        if (w.definitionId === editable.id) continue; // lowered below what was already used
        expect(w.consumed + w.reserved).toBeLessThanOrEqual(w.definition.allowance);
      }
      const buckets = await db.supplyQuotaBucket.aggregate({
        _sum: { amount: true },
        where: { startsAt: { gt: new Date(world.now.getTime() - 130 * SECOND) } },
      });
      expect(buckets._sum.amount ?? 0n).toBeLessThanOrEqual(40n);
      world.advance(Math.floor(next() * MINUTE));
    }
    // The run was a real one: every ending occurred.
    const endings = await db.supplyCapacityReservation.groupBy({ by: ['state'], _count: true });
    expect(endings.map((e) => e.state)).toEqual(
      expect.arrayContaining(['SETTLED', 'RELEASED', 'RECONCILE']),
    );
  },
);
