// Acceptance test E — concurrent spending — on truly parallel PostgreSQL connections.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  attempt,
  authorizeInput,
  balance,
  cents,
  expectReconciled,
  fund,
  id,
  legs,
  pricedModel,
  providerUsage,
  startHarness,
  waitForBlockedBackends,
  type Harness,
} from '../harness.ts';

let h: Harness;
let modelId: string;
beforeAll(async () => {
  h = await startHarness();
  modelId = await pricedModel(h);
});
afterAll(async () => {
  await expectReconciled(h);
  await h.close();
});

function expectOneWinner(outcomes: PromiseSettledResult<unknown>[]) {
  expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
  const [loser] = outcomes.filter((o) => o.status === 'rejected');
  expect(loser?.reason).toMatchObject({ code: 'INSUFFICIENT_CREDIT' });
}
const settled = (outputTokens: number) => {
  const usage = providerUsage({ outputTokens });
  return { usage, attempts: [attempt({ usage })], outcome: 'completed' as const };
};

describe('Test E — concurrent spending', () => {
  it('two $0.80 reserves waiting on the same $1.00 wallet lock: one succeeds', async () => {
    const ws = id('ws');
    await fund(h, ws, 100);
    let race: Promise<PromiseSettledResult<unknown>[]> | undefined;
    await h.observer.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT workspace_id FROM wallet_balances WHERE workspace_id = ${ws} FOR UPDATE`;
        race = Promise.allSettled([
          h.billing.authorize(authorizeInput(ws, modelId, cents(80))),
          h.billing.authorize(authorizeInput(ws, modelId, cents(80))),
        ]);
        await waitForBlockedBackends(h, 2); // both are in flight on their own connections
      },
      { timeout: 15_000 },
    );
    expectOneWinner((await race) ?? []);
    expect(await balance(h, ws)).toEqual({ available: 200_000_000n, reserved: 800_000_000n });
  });

  it('100 rounds: exactly one succeeds, available is $0.20, never negative', async () => {
    for (let round = 0; round < 100; round += 1) {
      const ws = id('ws');
      await fund(h, ws, 100);
      const outcomes = await Promise.allSettled([
        h.billing.authorize(authorizeInput(ws, modelId, cents(80))),
        h.billing.authorize(authorizeInput(ws, modelId, cents(80))),
      ]);
      expectOneWinner(outcomes);
      expect(await balance(h, ws)).toEqual({ available: 200_000_000n, reserved: 800_000_000n });
    }
  }, 120_000);

  it('20 parallel requests of $0.10 on $1.00: exactly ten succeed', async () => {
    const ws = id('ws');
    await fund(h, ws, 100);
    const outcomes = await Promise.allSettled(
      Array.from({ length: 20 }, () => h.billing.authorize(authorizeInput(ws, modelId, cents(10)))),
    );
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(10);
    expect(await balance(h, ws)).toEqual({ available: 0n, reserved: 1_000_000_000n });
  });
});

describe('concurrent closing', () => {
  it('parallel duplicate settles charge once and agree on the result', async () => {
    for (let round = 0; round < 20; round += 1) {
      const ws = id('ws');
      await fund(h, ws, 1_000);
      const input = authorizeInput(ws, modelId, cents(300));
      const { reservationId } = await h.billing.authorize(input);
      const results = await Promise.all(
        Array.from({ length: 4 }, () =>
          h.billing.settle({ reservationId, ...settled(cents(125)) }),
        ),
      );
      for (const result of results) expect(result).toEqual(results[0]);
      expect(await balance(h, ws)).toEqual({ available: 8_750_000_000n, reserved: 0n });
      expect(await legs(h, { relatedRequestId: input.requestId })).toHaveLength(2);
    }
  });

  it('settle racing release closes the hold once', async () => {
    for (let round = 0; round < 20; round += 1) {
      const ws = id('ws');
      await fund(h, ws, 1_000);
      const input = authorizeInput(ws, modelId, cents(300));
      const { reservationId } = await h.billing.authorize(input);
      const [settlement] = await Promise.all([
        h.billing.settle({ reservationId, ...settled(cents(125)) }),
        h.billing.release(reservationId, 'race'),
      ]);
      expect([0n, 1_250_000_000n]).toContain(settlement.charged);
      expect(await balance(h, ws)).toEqual({
        available: 10_000_000_000n - settlement.charged,
        reserved: 0n,
      });
      expect(await legs(h, { relatedRequestId: input.requestId })).toHaveLength(2);
    }
  });

  it('parallel authorizes with one request ID create one hold', async () => {
    const ws = id('ws');
    await fund(h, ws, 1_000);
    const input = authorizeInput(ws, modelId, cents(300));
    const results = await Promise.all(Array.from({ length: 5 }, () => h.billing.authorize(input)));
    expect(new Set(results.map((r) => r.reservationId)).size).toBe(1);
    expect(await balance(h, ws)).toEqual({ available: 7_000_000_000n, reserved: 3_000_000_000n });
  });

  it('first use of a new wallet from many connections creates it once', async () => {
    const ws = id('ws');
    await Promise.all(
      Array.from({ length: 8 }, () =>
        h.credits.grant(null, {
          workspaceId: ws,
          amount: 1n,
          kind: 'TRIAL',
          idempotencyKey: id('grant'),
        }),
      ),
    );
    expect(await balance(h, ws)).toEqual({ available: 8n, reserved: 0n });
  });

  it('mixed parallel traffic reconciles', async () => {
    const wallets = Array.from({ length: 5 }, () => id('ws'));
    for (const ws of wallets) await fund(h, ws, 500);
    await Promise.all(
      Array.from({ length: 100 }, async (_, i) => {
        const ws = wallets[i % wallets.length] ?? '';
        try {
          const { reservationId } = await h.billing.authorize(
            authorizeInput(ws, modelId, cents(40)),
          );
          if (i % 3 === 0) await h.billing.release(reservationId, 'mixed');
          else await h.billing.settle({ reservationId, ...settled(cents(5 + (i % 60))) });
        } catch (error) {
          expect(error).toMatchObject({ code: 'INSUFFICIENT_CREDIT' });
        }
      }),
    );
    await expectReconciled(h);
    for (const ws of wallets) expect((await balance(h, ws)).reserved).toBe(0n);
  });
});

describe('the reconciliation query itself', () => {
  it('detects a cached balance that drifted from the ledger', async () => {
    const ws = id('ws');
    await fund(h, ws, 100);
    await h.prisma.walletBalance.update({
      where: { workspaceId: ws },
      data: { available: { increment: 1n } },
    });
    expect(await h.reconciliation.findDifferences()).toEqual([
      { check: 'wallet_available', subject: ws, expected: 1_000_000_000n, actual: 1_000_000_001n },
    ]);
    await h.prisma.walletBalance.update({
      where: { workspaceId: ws },
      data: { available: { decrement: 1n } },
    });
  });
});
