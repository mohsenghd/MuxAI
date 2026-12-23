// Acceptance test D — accurate settlement — plus every closing path of a reservation.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emptyUsage, usageRecordDtoSchema, type RouteAttempt } from '@muxai/contracts';
import {
  attempt,
  authorizeInput,
  balance,
  cents,
  DOLLAR_PRICES,
  expectReconciled,
  fund,
  id,
  legs,
  pricedModel,
  providerUsage,
  session,
  startHarness,
  USD,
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

const REVENUE = 'platform:REVENUE_USAGE';

async function held(fundCents: number, reserveCents: number) {
  const ws = id('ws');
  await fund(h, ws, fundCents);
  const input = authorizeInput(ws, modelId, cents(reserveCents));
  const authorization = await h.billing.authorize(input);
  return { ws, input, authorization, reservationId: authorization.reservationId };
}
const success = (outputTokens: number, over: Partial<RouteAttempt> = {}) => {
  const usage = providerUsage({ outputTokens });
  return { usage, attempts: [attempt({ usage, ...over })], outcome: 'completed' as const };
};
const record = (reservationId: string) =>
  h.prisma.usageRecord.findUniqueOrThrow({
    where: { reservationId },
    include: { attempts: { orderBy: { position: 'asc' } } },
  });
const status = async (reservationId: string) =>
  (await h.prisma.reservation.findUniqueOrThrow({ where: { id: reservationId } })).status;

describe('Test D — accurate settlement', () => {
  it('$10.00, reserve $3.00, actual $1.25: available $8.75, reserved $0, revenue $1.25', async () => {
    const { ws, input, authorization, reservationId } = await held(1_000, 300);
    expect(authorization.reserved).toBe(3_000_000_000n);
    expect(await balance(h, ws)).toEqual({ available: 7_000_000_000n, reserved: 3_000_000_000n });

    const revenueBefore = await h.ledger.accountBalance({ platform: 'REVENUE_USAGE' });
    const settlement = await h.billing.settle({ reservationId, ...success(cents(125)) });
    expect(settlement).toMatchObject({
      charged: 1_250_000_000n,
      released: 1_750_000_000n,
      reconciliation: 'none',
    });
    expect(await balance(h, ws)).toEqual({ available: 8_750_000_000n, reserved: 0n });
    expect((await h.ledger.accountBalance({ platform: 'REVENUE_USAGE' })) - revenueBefore).toBe(
      1_250_000_000n,
    );

    const [available, reserved] = [`wallet:${ws}:available`, `wallet:${ws}:reserved`];
    expect(await legs(h, { relatedRequestId: input.requestId })).toEqual([
      { type: 'RESERVE', legs: [[available, reserved, 3_000_000_000n]] },
      {
        type: 'SETTLE',
        legs: [
          [reserved, REVENUE, 1_250_000_000n],
          [reserved, available, 1_750_000_000n],
        ],
      },
    ]);
    // Landed cost is half the price in this fixture.
    expect(await record(reservationId)).toMatchObject({
      charged: 1_250_000_000n,
      chargedPaid: 1_250_000_000n,
      chargedPromo: 0n,
      supplierCost: 625_000_000n,
      grossProfit: 625_000_000n,
      grossMarginBps: 5000,
      reconciliation: 'NONE',
      priceVersionId: authorization.priceVersionId,
      apiKeyId: `key_${ws}`,
      surface: 'api',
    });
  });
});

describe('exactly once', () => {
  it('a duplicate settle returns the stored result and posts nothing', async () => {
    const { ws, input, reservationId } = await held(1_000, 300);
    const first = await h.billing.settle({ reservationId, ...success(cents(125)) });
    const second = await h.billing.settle({ reservationId, ...success(cents(200)) });
    expect(second).toEqual(first);
    expect(await balance(h, ws)).toEqual({ available: 8_750_000_000n, reserved: 0n });
    expect(await legs(h, { relatedRequestId: input.requestId })).toHaveLength(2);
  });

  it('release after settle changes nothing', async () => {
    const { ws, reservationId } = await held(1_000, 300);
    await h.billing.settle({ reservationId, ...success(cents(125)) });
    await h.billing.release(reservationId, 'late');
    expect(await status(reservationId)).toBe('SETTLED');
    expect(await balance(h, ws)).toEqual({ available: 8_750_000_000n, reserved: 0n });
  });

  it('release is idempotent and returns the whole hold', async () => {
    const { ws, input, reservationId } = await held(1_000, 300);
    await h.billing.release(reservationId, 'no route');
    await h.billing.release(reservationId, 'no route');
    expect(await status(reservationId)).toBe('RELEASED');
    expect(await balance(h, ws)).toEqual({ available: 10_000_000_000n, reserved: 0n });
    expect((await legs(h, { relatedRequestId: input.requestId })).map((t) => t.type)).toEqual([
      'RESERVE',
      'RELEASE',
    ]);
  });

  it('settle after release moves no money but keeps the usage for reconciliation', async () => {
    const { ws, reservationId } = await held(1_000, 300);
    await h.billing.release(reservationId, 'crashed');
    const late = await h.billing.settle({ reservationId, ...success(cents(125)) });
    expect(late).toMatchObject({
      charged: 0n,
      released: 3_000_000_000n,
      reconciliation: 'pending',
    });
    expect(await h.billing.settle({ reservationId, ...success(cents(125)) })).toEqual(late);
    expect(await balance(h, ws)).toEqual({ available: 10_000_000_000n, reserved: 0n });
    expect(await record(reservationId)).toMatchObject({
      computedCharge: 1_250_000_000n,
      charged: 0n,
      supplierCost: 625_000_000n,
      reconciliationReasons: ['SETTLED_AFTER_RELEASE'],
    });
  });

  it('refuses unknown reservations', async () => {
    const error = { code: 'RESERVATION_NOT_FOUND' };
    await expect(h.billing.settle({ reservationId: 'nope', ...success(1) })).rejects.toMatchObject(
      error,
    );
    await expect(h.billing.release('nope', 'x')).rejects.toMatchObject(error);
  });
});

describe('actual cost above the reservation', () => {
  it('takes the excess from available credit', async () => {
    const { ws, input, reservationId } = await held(1_000, 300);
    const settlement = await h.billing.settle({ reservationId, ...success(cents(450)) });
    expect(settlement).toMatchObject({
      charged: 4_500_000_000n,
      released: 0n,
      reconciliation: 'none',
    });
    expect(await balance(h, ws)).toEqual({ available: 5_500_000_000n, reserved: 0n });
    expect((await legs(h, { relatedRequestId: input.requestId }))[1]?.legs).toEqual([
      [`wallet:${ws}:reserved`, REVENUE, 3_000_000_000n],
      [`wallet:${ws}:available`, REVENUE, 1_500_000_000n],
    ]);
  });

  it('writes off what cannot be collected and never goes negative', async () => {
    const { ws, input, reservationId } = await held(400, 300);
    const settlement = await h.billing.settle({ reservationId, ...success(cents(450)) });
    expect(settlement).toMatchObject({
      charged: 4_000_000_000n,
      released: 0n,
      reconciliation: 'pending',
    });
    expect(await balance(h, ws)).toEqual({ available: 0n, reserved: 0n });
    expect((await legs(h, { relatedRequestId: input.requestId }))[1]?.legs.at(-1)).toEqual([
      'platform:WRITE_OFF',
      REVENUE,
      500_000_000n,
    ]);
    expect(await record(reservationId)).toMatchObject({
      computedCharge: 4_500_000_000n,
      charged: 4_000_000_000n,
      writtenOff: 500_000_000n,
      reconciliationReasons: ['WRITTEN_OFF'],
    });
  });
});

describe('failures and uncertainty', () => {
  const failed = (attempts: RouteAttempt[]) => ({
    usage: emptyUsage('unknown'),
    attempts,
    outcome: 'failed' as const,
  });

  it('releases in full when nothing reached a provider', async () => {
    const { ws, reservationId } = await held(1_000, 300);
    const settlement = await h.billing.settle({
      reservationId,
      ...failed([attempt({ result: 'error', reachedProvider: false })]),
    });
    expect(settlement).toMatchObject({
      charged: 0n,
      released: 3_000_000_000n,
      reconciliation: 'none',
    });
    expect(await status(reservationId)).toBe('RELEASED');
    expect(await balance(h, ws)).toEqual({ available: 10_000_000_000n, reserved: 0n });
    expect(await record(reservationId)).toMatchObject({
      outcome: 'FAILED',
      supplierCost: 0n,
      grossMarginBps: null,
    });
  });

  it('releases the customer on a provider error but keeps the supplier cost open', async () => {
    const { ws, reservationId } = await held(1_000, 300);
    const settlement = await h.billing.settle({
      reservationId,
      ...failed([attempt({ result: 'error' })]),
    });
    expect(settlement).toMatchObject({
      charged: 0n,
      released: 3_000_000_000n,
      reconciliation: 'pending',
    });
    expect((await balance(h, ws)).available).toBe(10_000_000_000n);
    expect(await record(reservationId)).toMatchObject({
      supplierCost: null,
      reconciliationReasons: ['SUPPLIER_COST_UNKNOWN'],
    });
  });

  it('keeps the hold after a timeout: never assumed free', async () => {
    const { ws, reservationId } = await held(1_000, 300);
    const settlement = await h.billing.settle({
      reservationId,
      ...failed([attempt({ result: 'timeout' })]),
    });
    expect(settlement).toMatchObject({ charged: 0n, released: 0n, reconciliation: 'pending' });
    expect(await status(reservationId)).toBe('RECONCILE');
    expect(await balance(h, ws)).toEqual({ available: 7_000_000_000n, reserved: 3_000_000_000n });
    await h.billing.release(reservationId, 'cleanup'); // release is for HELD only
    expect((await balance(h, ws)).reserved).toBe(3_000_000_000n);
  });

  it('keeps the hold when a completed request has unknown or malformed usage', async () => {
    for (const usage of [
      emptyUsage('unknown'),
      { ...emptyUsage('provider'), outputTokens: Number.NaN },
    ]) {
      const { ws, reservationId } = await held(1_000, 300);
      const settlement = await h.billing.settle({
        reservationId,
        usage,
        attempts: [attempt()],
        outcome: 'completed',
      });
      expect(settlement).toMatchObject({ charged: 0n, reconciliation: 'pending' });
      expect(await balance(h, ws)).toEqual({ available: 7_000_000_000n, reserved: 3_000_000_000n });
    }
  });

  it('settles an expired hold parked in RECONCILE when its usage arrives late', async () => {
    const { ws, reservationId } = await held(1_000, 300);
    await h.prisma.reservation.update({
      where: { id: reservationId },
      data: { status: 'RECONCILE' },
    });
    const settlement = await h.billing.settle({ reservationId, ...success(cents(125)) });
    expect(settlement).toMatchObject({ charged: 1_250_000_000n, reconciliation: 'none' });
    expect(await balance(h, ws)).toEqual({ available: 8_750_000_000n, reserved: 0n });
  });

  it('charges estimated usage of a cut stream and flags it', async () => {
    const { ws, reservationId } = await held(1_000, 300);
    const settlement = await h.billing.settle({
      reservationId,
      usage: { ...providerUsage({ outputTokens: cents(50) }), source: 'estimated' },
      attempts: [attempt({ result: 'aborted' })],
      outcome: 'partial',
    });
    expect(settlement).toMatchObject({ charged: 500_000_000n, reconciliation: 'pending' });
    expect((await balance(h, ws)).available).toBe(9_500_000_000n);
    expect(await record(reservationId)).toMatchObject({
      outcome: 'PARTIAL',
      usageSource: 'ESTIMATED',
      supplierCost: null,
    });
  });

  it('charges the customer once and sums supplier cost over a failover', async () => {
    const { reservationId } = await held(1_000, 300);
    const usage = providerUsage({ outputTokens: cents(100) });
    await h.billing.settle({
      reservationId,
      usage,
      attempts: [
        attempt({
          routeId: 'r1',
          result: 'error',
          usage: providerUsage({ inputTokens: cents(10) }),
        }),
        attempt({ routeId: 'r2', result: 'rate_limited' }),
        attempt({ routeId: 'r3', usage }),
      ],
      outcome: 'completed',
    });
    const stored = await record(reservationId);
    expect(stored).toMatchObject({
      charged: 1_000_000_000n,
      supplierCost: 550_000_000n,
      reconciliation: 'NONE',
    });
    expect(stored.attempts.map((a) => a.supplierCost)).toEqual([50_000_000n, 0n, 500_000_000n]);
  });

  it('marks unknown landed costs for reconciliation without a guess', async () => {
    const { reservationId } = await held(1_000, 300);
    const settlement = await h.billing.settle({
      reservationId,
      ...success(cents(125), { landedUnitCosts: null }),
    });
    expect(settlement).toMatchObject({ charged: 1_250_000_000n, reconciliation: 'pending' });
    expect(await record(reservationId)).toMatchObject({
      supplierCost: null,
      grossProfit: null,
      grossMarginBps: null,
    });
  });
});

describe('authorize', () => {
  it('refuses when credit is short and leaves no trace', async () => {
    const ws = id('ws');
    await fund(h, ws, 100);
    const input = authorizeInput(ws, modelId, cents(101));
    await expect(h.billing.authorize(input)).rejects.toMatchObject({ code: 'INSUFFICIENT_CREDIT' });
    expect(await balance(h, ws)).toEqual({ available: USD, reserved: 0n });
    expect(await h.prisma.reservation.count({ where: { workspaceId: ws } })).toBe(0);
    // The exact balance is spendable.
    await h.billing.authorize(authorizeInput(ws, modelId, cents(100)));
    expect(await balance(h, ws)).toEqual({ available: 0n, reserved: USD });
  });

  it('is idempotent on the request ID while the hold is open, and refuses reuse afterwards', async () => {
    const { ws, input, authorization } = await held(1_000, 300);
    expect(await h.billing.authorize(input)).toEqual(authorization);
    expect((await balance(h, ws)).reserved).toBe(3_000_000_000n);
    const otherWs = id('ws');
    await fund(h, otherWs, 1_000);
    const stolen = { ...authorizeInput(otherWs, modelId, cents(1)), requestId: input.requestId };
    await expect(h.billing.authorize(stolen)).rejects.toMatchObject({
      code: 'REQUEST_ID_CONFLICT',
    });
    await h.billing.settle({ reservationId: authorization.reservationId, ...success(cents(1)) });
    await expect(h.billing.authorize(input)).rejects.toMatchObject({ code: 'REQUEST_ID_CONFLICT' });
  });

  it('never touches the wallet for subscription funding', async () => {
    const ws = id('ws');
    await fund(h, ws, 1_000);
    await expect(
      h.billing.authorize(
        authorizeInput(ws, modelId, 1, { funding: 'subscription', principal: session(ws) }),
      ),
    ).rejects.toMatchObject({ code: 'NO_ACTIVE_SUBSCRIPTION' });
    expect(await balance(h, ws)).toEqual({ available: 10n * USD, reserved: 0n });
  });

  it('refuses suspended workspaces, unpriced models and unpriced dimensions', async () => {
    const ws = id('ws');
    await fund(h, ws, 1_000);
    await expect(h.billing.authorize(authorizeInput(ws, 'no-such-model', 1))).rejects.toMatchObject(
      {
        code: 'MODEL_NOT_PRICED',
      },
    );
    await expect(
      h.billing.authorize(
        authorizeInput(ws, modelId, 1, {
          estimate: { inputTokens: 0, maxOutputTokens: 0, images: 1 },
        }),
      ),
    ).rejects.toMatchObject({ code: 'MODEL_NOT_PRICED', details: { dimensions: ['perImage'] } });
    h.fakes.suspended.add(ws);
    await expect(h.billing.authorize(authorizeInput(ws, modelId, 1))).rejects.toMatchObject({
      code: 'WORKSPACE_SUSPENDED',
    });
  });

  it('estimates the same maximum without side effects', async () => {
    const ws = id('ws');
    const { requestId: _requestId, ...input } = authorizeInput(ws, modelId, cents(300));
    expect(await h.billing.estimateCost(input)).toBe(3_000_000_000n);
    expect(await h.prisma.walletBalance.count({ where: { workspaceId: ws } })).toBe(0);
  });

  it('settles a free model without ledger entries', async () => {
    const free = await pricedModel(h, { input: 0n, cachedInput: 0n, cacheWrite: 0n, output: 0n });
    const ws = id('ws');
    const input = authorizeInput(ws, free, 1_000);
    const { reservationId } = await h.billing.authorize(input);
    expect(await h.billing.settle({ reservationId, ...success(10) })).toMatchObject({
      charged: 0n,
      released: 0n,
    });
    expect(await legs(h, { relatedRequestId: input.requestId })).toEqual([]);
  });
});

describe('Test J — price versions', () => {
  it('returns the margin guard and keeps old records on their price version', async () => {
    const model = id('model');
    const v1 = await h.pricing.publishPublicPrice(null, {
      modelId: model,
      prices: DOLLAR_PRICES,
      targetMarginBps: 4000,
    });
    const ws = id('ws');
    await fund(h, ws, 1_000);

    const old = await h.billing.authorize(authorizeInput(ws, model, cents(100)));
    expect(old).toMatchObject({ priceVersionId: v1.priceVersionId, unitPrices: DOLLAR_PRICES });
    expect(old.maxLandedUnitCosts?.output).toBe(600_000_000n);
    await h.billing.settle({ reservationId: old.reservationId, ...success(cents(100)) });
    const inFlight = await h.billing.authorize(authorizeInput(ws, model, cents(100)));
    const before = await record(old.reservationId);

    const doubled = {
      input: 2n * USD,
      cachedInput: 2n * USD,
      cacheWrite: 2n * USD,
      output: 2n * USD,
    };
    const v2 = await h.pricing.publishPublicPrice(null, { modelId: model, prices: doubled });

    expect(await record(old.reservationId)).toEqual(before);
    expect(before).toMatchObject({ priceVersionId: v1.priceVersionId, charged: USD });
    // A hold accepted at the old price settles at the old price.
    expect(
      await h.billing.settle({ reservationId: inFlight.reservationId, ...success(cents(100)) }),
    ).toMatchObject({
      charged: USD,
    });
    const next = await h.billing.authorize(authorizeInput(ws, model, cents(100)));
    expect(next).toMatchObject({ priceVersionId: v2.priceVersionId, reserved: 2n * USD });
    await h.billing.release(next.reservationId, 'done');
    expect(
      (await h.pricingPort.getCustomerPrices(session(ws), [model, 'unpriced'])).get(model),
    ).toEqual(doubled);
  });

  it('applies a future version only from its effective time', async () => {
    const model = await pricedModel(h);
    const future = new Date(Date.now() + 3_600_000);
    const later = { ...DOLLAR_PRICES, output: 5n * USD };
    await h.pricing.publishPublicPrice(null, {
      modelId: model,
      prices: later,
      effectiveAt: future,
    });
    const price = async () =>
      (await h.pricing.resolve('ws', [model])).get(model)?.unitPrices.output;
    expect(await price()).toBe(USD);
    h.fakes.now = future;
    expect(await price()).toBe(5n * USD);
    h.fakes.now = null;
  });
});

describe('credit lots', () => {
  it('spends the earliest expiry first and separates paid from promotional usage', async () => {
    const ws = id('ws');
    await fund(h, ws, 200);
    const grant = {
      workspaceId: ws,
      amount: USD,
      kind: 'PROMO' as const,
      expiresAt: new Date('2030-01-01'),
      idempotencyKey: id('g'),
    };
    await h.credits.grant(null, grant);
    await h.credits.grant(null, grant); // repeated key: one grant
    expect((await balance(h, ws)).available).toBe(3n * USD);
    const { reservationId } = await h.billing.authorize(authorizeInput(ws, modelId, cents(300)));
    await h.billing.settle({ reservationId, ...success(cents(150)) });
    expect(await record(reservationId)).toMatchObject({ chargedPromo: USD, chargedPaid: USD / 2n });
  });
});

describe('append-only storage', () => {
  it('rejects UPDATE, DELETE and TRUNCATE on ledger and price tables', async () => {
    await held(1_000, 300);
    for (const [table, column] of [
      ['ledger_transactions', 'note'],
      ['ledger_legs', 'amount'],
      ['ledger_accounts', 'kind'],
      ['price_versions', 'note'],
      ['price_entries', 'input'],
    ]) {
      for (const sql of [
        `UPDATE ${table} SET ${column} = ${column}`,
        `DELETE FROM ${table}`,
        `TRUNCATE ${table} CASCADE`,
      ]) {
        await expect(h.observer.$executeRawUnsafe(sql), sql).rejects.toThrow(/append-only/);
      }
    }
  });

  it('rejects negative balances, non-positive legs and edits to a payment snapshot', async () => {
    const { ws } = await held(1_000, 300);
    const run = (sql: string) => h.observer.$executeRawUnsafe(sql);
    await expect(
      run(`UPDATE wallet_balances SET available = -1 WHERE workspace_id = '${ws}'`),
    ).rejects.toThrow(/wallet_balances_available_check/);
    await expect(
      run(`UPDATE wallet_balances SET reserved = -1 WHERE workspace_id = '${ws}'`),
    ).rejects.toThrow(/wallet_balances_reserved_check/);
    await expect(
      run(`INSERT INTO ledger_legs (id, transaction_id, position, from_account_id, to_account_id, amount)
           SELECT 'bad', id, 99, 'platform:WRITE_OFF', 'platform:BREAKAGE', 0 FROM ledger_transactions LIMIT 1`),
    ).rejects.toThrow(/ledger_legs_amount_check/);
    await expect(
      run(`UPDATE credit_lots SET remaining = -1 WHERE workspace_id = '${ws}'`),
    ).rejects.toThrow(/credit_lots_amounts_check/);
    await expect(
      run(`UPDATE payments SET credit_amount = credit_amount + 1 WHERE workspace_id = '${ws}'`),
    ).rejects.toThrow(/immutable/);
  });
});

describe('customer reports', () => {
  const get = async (url: string, principal = session('x')) =>
    (
      await h.app.inject({
        method: 'GET',
        url,
        headers: { 'x-test-principal': JSON.stringify(principal) },
      })
    ).json();

  it('shows usage and spend without cost or margin, and limits members to their own', async () => {
    const ws = id('ws');
    await fund(h, ws, 1_000);
    const member = session(ws, { role: 'MEMBER', userId: id('member') });
    for (const [principal, amount] of [
      [session(ws), 100],
      [member, 25],
    ] as const) {
      const { reservationId } = await h.billing.authorize(
        authorizeInput(ws, modelId, cents(200), { principal, surface: 'studio_playground' }),
      );
      await h.billing.settle({ reservationId, ...success(cents(amount)) });
    }
    const usage = await get('/api/billing/usage', session(ws));
    expect(usage.data).toHaveLength(2);
    for (const row of usage.data) usageRecordDtoSchema.strict().parse(row);
    expect(JSON.stringify(usage)).not.toMatch(/cost|margin|profit|supplier|route|provider_1/i);

    const overview = await get('/api/billing/overview', session(ws));
    expect(overview.data).toMatchObject({ spend30d: '1.250000000', requests30d: 2 });
    expect(overview.data.dailySpend).toHaveLength(30);
    expect(overview.data.dailySpend.at(-1)).toEqual({
      date: new Date().toISOString().slice(0, 10),
      amount: '1.250000000',
      requests: 2,
    });

    expect((await get('/api/billing/usage', member)).data).toMatchObject([
      { userId: member.userId, charged: '0.250000000' },
    ]);
    expect((await get('/api/billing/overview', member)).data).toMatchObject({
      spend30d: '0.250000000',
      requests30d: 1,
    });

    const transactions = await get('/api/billing/transactions', session(ws));
    expect(transactions.data.map((t: { type: string }) => t.type)).toEqual([
      'SETTLE',
      'RESERVE',
      'SETTLE',
      'RESERVE',
      'PAYMENT',
    ]);
    expect(transactions.data[0]).toMatchObject({
      availableDelta: '1.750000000',
      reservedDelta: '-2.000000000',
    });
    expect(JSON.stringify(transactions)).not.toMatch(/platform:|REVENUE/);
  });
});
