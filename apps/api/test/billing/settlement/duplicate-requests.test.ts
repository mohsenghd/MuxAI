// H1, billing side: repeats of one request, in sequence and at once, are charged once, and the
// gateway can read how the original ended.
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import type { AuthorizeInput } from '@muxai/contracts';
import {
  REQUEST_CHARGE_PORT,
  type RequestChargePort,
} from '../../../src/domains/billing/gateway-ports.ts';
import {
  attempt,
  authorizeInput,
  balance,
  cents,
  expectReconciled,
  fund,
  id,
  pricedModel,
  providerUsage,
  startHarness,
  USD,
  waitForBlockedBackends,
  type Harness,
} from '../harness.ts';

let h: Harness;
let charges: RequestChargePort;
let modelId: string;
let ws: string;
let input: AuthorizeInput;

beforeAll(async () => {
  h = await startHarness();
  charges = h.app.get<RequestChargePort>(REQUEST_CHARGE_PORT);
  modelId = await pricedModel(h);
});
beforeEach(async () => {
  ws = id('ws');
  await fund(h, ws, 1_000);
  input = authorizeInput(ws, modelId, cents(300));
});
afterAll(async () => {
  await expectReconciled(h);
  await h.close();
});

const settle = (reservationId: string) => {
  const usage = providerUsage({ outputTokens: cents(125) });
  return h.billing.settle({
    reservationId,
    usage,
    outcome: 'completed',
    attempts: [attempt({ usage })],
  });
};
/** Everything the request left behind in billing. */
async function traces() {
  const { requestId } = input;
  const [reservations, usage, postings] = await Promise.all([
    h.prisma.reservation.findMany({ where: { requestId } }),
    h.prisma.usageRecord.findMany({ where: { requestId } }),
    h.prisma.ledgerTransaction.findMany({
      where: { relatedRequestId: requestId },
      include: { legs: true },
      orderBy: { type: 'asc' },
    }),
  ]);
  return { reservations, usage, postings };
}
async function expectChargedOnce() {
  const { reservations, usage, postings } = await traces();
  expect(reservations).toMatchObject([{ status: 'SETTLED', charged: (USD * 125n) / 100n }]);
  expect(usage).toMatchObject([{ charged: (USD * 125n) / 100n }]);
  expect(postings.map((row) => row.type)).toEqual(['RESERVE', 'SETTLE']);
  expect(await balance(h, ws)).toEqual({ available: (USD * 875n) / 100n, reserved: 0n });
}

it('a repeat after completion reads the original charge and posts nothing', async () => {
  const { requestId } = input;
  expect(await charges.find(ws, requestId)).toBeNull();
  const { reservationId } = await h.billing.authorize(input);
  expect(await charges.find(ws, requestId)).toEqual({ requestId, state: 'OPEN', charged: null });
  await settle(reservationId);
  const before = await traces();
  const original = { requestId, state: 'SETTLED', charged: (USD * 125n) / 100n };
  for (let repeat = 0; repeat < 3; repeat += 1) {
    expect(await charges.find(ws, requestId)).toEqual(original);
    // Even a gateway that forgot the first request cannot open a second hold for it.
    await expect(h.billing.authorize(input)).rejects.toMatchObject({ code: 'REQUEST_ID_CONFLICT' });
    await settle(reservationId);
  }
  expect(await traces()).toEqual(before);
  await expectChargedOnce();
  expect(await charges.find(id('ws'), requestId)).toBeNull(); // not another workspace's business
});

it('20 concurrent repeats leave one hold, one usage record and one charge', async () => {
  const twenty = Array.from({ length: 20 });
  const holds = await Promise.all(twenty.map(() => h.billing.authorize(input)));
  expect(new Set(holds.map((hold) => hold.reservationId)).size).toBe(1);
  expect(await balance(h, ws)).toEqual({ available: 7n * USD, reserved: 3n * USD });
  const settlements = await Promise.all(holds.map((hold) => settle(hold.reservationId)));
  expect(new Set(settlements.map((s) => s.usageRecordId)).size).toBe(1);
  await expectChargedOnce();
  const found = await Promise.all(twenty.map(() => charges.find(ws, input.requestId)));
  expect(new Set(found.map((charge) => charge?.charged))).toEqual(new Set([(USD * 125n) / 100n]));
});

it('20 concurrent whole requests with one ID are charged once', async () => {
  const results = await Promise.allSettled(
    Array.from({ length: 20 }, async () =>
      settle((await h.billing.authorize(input)).reservationId),
    ),
  );
  // A repeat that arrives after the settlement is refused; the others share the one result.
  for (const result of results)
    if (result.status === 'rejected')
      expect(result.reason, String(result.reason)).toMatchObject({ code: 'REQUEST_ID_CONFLICT' });
  const settled = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value.usageRecordId] : []));
  expect(new Set(settled).size).toBe(1);
  await expectChargedOnce();
});

it('repeats answer when every connection of the pool waits for the wallet', async () => {
  const { reservationId } = await h.billing.authorize(input);
  let repeats: Promise<string[]> | undefined;
  await h.observer.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT workspace_id FROM wallet_balances WHERE workspace_id = ${ws} FOR UPDATE`;
      repeats = Promise.all(
        Array.from({ length: 40 }, async () => (await h.billing.authorize(input)).reservationId),
      );
      repeats.catch(() => undefined); // reported by the await below
      await waitForBlockedBackends(h, 20); // the pool of the API is full
    },
    { timeout: 15_000 },
  );
  // Whoever gets the wallet must finish on the connection it has: there is no second one.
  expect(new Set(await repeats)).toEqual(new Set([reservationId]));
  await settle(reservationId);
  await expectChargedOnce();
});

it('tells a failed request from one whose usage is unknown', async () => {
  const { requestId } = input;
  const failed = await h.billing.authorize(input);
  await h.billing.release(failed.reservationId, 'UPSTREAM_FAILED');
  expect(await charges.find(ws, requestId)).toEqual({ requestId, state: 'RELEASED', charged: 0n });

  const unknown = authorizeInput(ws, modelId, cents(100));
  const { reservationId } = await h.billing.authorize(unknown);
  await h.billing.settle({
    reservationId,
    usage: { ...providerUsage({}), source: 'unknown' },
    outcome: 'completed',
    attempts: [attempt()],
  });
  expect(await charges.find(ws, unknown.requestId)).toEqual({
    requestId: unknown.requestId,
    state: 'UNDER_RECONCILIATION',
    charged: null,
  });
});
