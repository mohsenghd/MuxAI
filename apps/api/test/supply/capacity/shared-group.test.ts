// Acceptance A6: accounts with their own limits under one shared limit are not more capacity.
import { describe, expect, it } from 'vitest';
import {
  admitted,
  define,
  held,
  inParallel,
  request,
  serve,
  startEngine,
  success,
  uid,
  useEngine,
  usage,
  windowOf,
} from './harness.ts';

const { world, engine } = useEngine();

const OWN = 100n;
const SHARED = 120n;

async function twoUnderOneCap() {
  const { db } = engine();
  const group = uid('grp');
  const [a, b] = [
    world.account({ quotaGroupIds: [group] }),
    world.account({ quotaGroupIds: [group] }),
  ];
  const day = { windowSeconds: 86_400 };
  const own = [
    await define(db, { scopeId: a, allowance: OWN, ...day }),
    await define(db, { scopeId: b, allowance: OWN, ...day }),
  ] as const;
  const shared = await define(db, {
    scope: 'QUOTA_GROUP',
    scopeId: group,
    allowance: SHARED,
    ...day,
  });
  return { a, b, own, shared };
}

describe('two accounts of 100 under a shared limit of 120', () => {
  it('serve 120 one after another, never 200, and the group is what refuses', async () => {
    const { capacity } = engine();
    const { a, b, own, shared } = await twoUnderOneCap();
    let onA = 0;
    let onB = 0;
    // The first account until its own limit, then the second until the shared one.
    while ((await capacity.reserve({ ...request(a), dryRun: true })).ok) {
      await serve(capacity, a);
      onA += 1;
    }
    while ((await capacity.reserve({ ...request(b), dryRun: true })).ok) {
      await serve(capacity, b);
      onB += 1;
    }
    expect([onA, onB]).toEqual([100, 20]);
    expect(await capacity.reserve(request(a))).toMatchObject({ ok: false, reason: 'capacity' });
    expect(await capacity.reserve(request(b))).toMatchObject({
      ok: false,
      reason: 'capacity',
      limitedBy: { kind: 'quota', definitionId: shared.id, scope: 'QUOTA_GROUP' },
    });
    expect(await windowOf(capacity, b, shared.id)).toMatchObject({ consumed: 120n, available: 0n });
    expect(await windowOf(capacity, b, own[1].id)).toMatchObject({ consumed: 20n, available: 80n });
  });

  it('serve exactly 120 to clients of two processes at once, five times over', async () => {
    const other = await startEngine(world);
    try {
      for (let round = 0; round < 5; round += 1) {
        const { a, b, own, shared } = await twoUnderOneCap();
        const engines = [engine(), other];
        const results = await inParallel(200, (i) =>
          engines[(i >> 1) % 2]!.capacity.reserve(request(i % 2 === 0 ? a : b)),
        );
        const taken = admitted(results);
        expect(taken).toHaveLength(120);
        await inParallel(taken.length, async (i) => {
          const { capacity } = engines[i % 2]!;
          expect(await capacity.markDispatched(taken[i]!)).toBe(true);
          await capacity.settle(success(taken[i]!));
        });
        const { capacity } = engine();
        const [onA, onB] = [
          await windowOf(capacity, a, own[0].id),
          await windowOf(capacity, b, own[1].id),
        ];
        expect(onA.consumed + onB.consumed).toBe(SHARED);
        expect(onA.consumed <= OWN && onB.consumed <= OWN).toBe(true);
        expect(await windowOf(capacity, a, shared.id)).toMatchObject({
          consumed: SHARED,
          reserved: 0n,
          available: 0n,
        });
      }
    } finally {
      await other.app.close();
    }
  });

  it('hold for tokens too: worst cases compete, and what was not used is free again', async () => {
    const { db, capacity } = engine();
    const group = uid('grp');
    const [a, b] = [
      world.account({ quotaGroupIds: [group] }),
      world.account({ quotaGroupIds: [group] }),
    ];
    for (const scopeId of [a, b])
      await define(db, { scopeId, unit: 'TOKENS_TOTAL', allowance: OWN });
    await define(db, {
      scope: 'QUOTA_GROUP',
      scopeId: group,
      unit: 'TOKENS_TOTAL',
      allowance: SHARED,
    });
    const first = held(await capacity.reserve(request(a))); // 10 in, 90 out
    expect((await capacity.reserve(request(b))).ok).toBe(false); // 100 more do not fit 20
    await capacity.markDispatched(first);
    await capacity.settle(success(first, usage({ inputTokens: 10, outputTokens: 10 })));
    const small = { estimate: { requests: 1, inputTokens: 10, maxOutputTokens: 90 } };
    const second = await inParallel(4, () => capacity.reserve(request(b, small)));
    expect(admitted(second)).toHaveLength(1); // 20 used + 100 held = 120
  });
});
