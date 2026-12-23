// The minimum price for the target margin at publication, and volume discounts.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AdminPriceDto, WorkspaceVolumeDiscountDto } from '@muxai/contracts';
import {
  attempt,
  authorizeInput,
  balance,
  call,
  cents,
  expectReconciled,
  fund,
  id,
  operator,
  pricedModel,
  providerUsage,
  session,
  spend,
  startHarness,
  usd,
  USD,
  type Harness,
} from '../harness.ts';

let h: Harness;
let modelId: string;
let ws: string;
const NOW = new Date('2027-05-20T12:00:00.000Z');

beforeAll(async () => {
  h = await startHarness();
});
beforeEach(async () => {
  h.fakes.now = NOW;
  ws = id('ws');
  modelId = await pricedModel(h);
});
afterEach(async () => {
  h.fakes.routeCosts.length = 0;
  await discounts(null, []);
});
afterAll(async () => {
  await expectReconciled(h);
  await h.close();
});

const flat = (amount: string) => {
  const price = usd(amount);
  return { input: price, cachedInput: price, cacheWrite: price, output: price };
};
const landed = (amount: bigint) => ({
  input: amount,
  cachedInput: amount,
  cacheWrite: amount,
  output: amount,
});
const publish = (amount: string, over: object = {}) =>
  call<AdminPriceDto>(h, operator, 'POST', '/api/admin/pricing', {
    scope: 'PUBLIC',
    modelId,
    prices: flat(amount),
    targetMarginBps: 4_000,
    ...over,
  });
const discounts = (workspaceId: string | null, tiers: [string, number][]) =>
  call(h, operator, 'POST', '/api/admin/pricing/volume-discounts', {
    workspaceId,
    tiers: tiers.map(([spent, discountBps]) => ({ minMonthlySpend: usd(spent), discountBps })),
  });

describe('minimum price', () => {
  beforeEach(() => {
    // Landed 0.30 at a 40 % margin sells for at least 0.50.
    h.fakes.routeCosts.push(
      { routeId: 'cheap', modelId, landedUnitCosts: landed((2n * USD) / 10n) },
      { routeId: 'dear', modelId, landedUnitCosts: landed((3n * USD) / 10n) },
      { routeId: 'unknown', modelId, landedUnitCosts: null },
    );
  });

  it('refuses a price below it on any active route and accepts the exact minimum', async () => {
    const refused = await publish('0.499999999');
    expect(refused).toMatchObject({ status: 409, code: 'PRICE_BELOW_MINIMUM' });
    const { error } = JSON.parse(refused.body) as {
      error: { details: { violations: { routeId: string; minimum: string }[] } };
    };
    expect(new Set(error.details.violations.map((v) => v.routeId))).toEqual(new Set(['dear']));
    expect(error.details.violations[0]?.minimum).toBe('0.500000000');
    expect((await publish('0.5')).status).toBe(201);
  });

  it('checks scoped prices and a higher margin target too', async () => {
    const scoped = { scope: 'WORKSPACE', workspaceId: ws };
    expect((await publish('0.49', scoped)).code).toBe('PRICE_BELOW_MINIMUM');
    const margin = (targetMarginBps: number) =>
      call(h, operator, 'PUT', `/api/admin/pricing/models/${modelId}/margin`, { targetMarginBps });
    expect((await margin(7_001)).code).toBe('PRICE_BELOW_MINIMUM'); // 0.3 / 0.2999 > 1
    expect((await margin(7_000)).status).toBe(200);
  });

  it('lets an operator override with a note, on the audit record', async () => {
    expect((await publish('0.4', { overrideMinimumPrice: true })).status).toBe(400);
    const done = await publish('0.4', { overrideMinimumPrice: true, note: 'launch offer' });
    expect(done.status, done.body).toBe(201);
    const audit = h.fakes.audits.at(-1);
    expect(audit?.targetId).toBe(done.data.priceVersionId);
    expect(JSON.stringify(audit?.metadata)).toMatch(/dear.*0\.500000000/);
  });

  it('applies to discounts: the discounted price must still meet the margin', async () => {
    await publish('0.6');
    // 0.6 less 16.67 % is just below 0.5.
    expect((await discounts(ws, [['10', 1_667]])).code).toBe('PRICE_BELOW_MINIMUM');
    expect((await discounts(ws, [['10', 1_666]])).status).toBe(201);
    // With that discount in force the workspace's list price cannot fall either.
    const scoped = { scope: 'WORKSPACE', workspaceId: ws };
    expect((await publish('0.55', scoped)).code).toBe('PRICE_BELOW_MINIMUM');
  });
});

describe('volume discounts', () => {
  const charge = async (usdCents: number) => (await spend(h, ws, modelId, usdCents)).charged;
  const own = async () =>
    (await call<WorkspaceVolumeDiscountDto>(h, session(ws), 'GET', '/api/billing/volume-discount'))
      .data;

  it('apply from the tier reached, until the month ends', async () => {
    await fund(h, ws, 10_000);
    const general = await discounts(null, [
      ['10', 500],
      ['20', 1_000],
    ]);
    expect(general.status, general.body).toBe(201);
    expect(await charge(999)).toBe((999n * USD) / 100n);
    expect(await charge(1)).toBe(USD / 100n);
    expect(await charge(1_000)).toBe((950n * USD) / 100n); // 19.50 spent so far
    expect(await own()).toMatchObject({
      monthlySpend: '19.500000000',
      currentDiscountBps: 500,
      resetAt: '2027-06-01T00:00:00.000Z',
    });
    expect(await charge(100)).toBe((95n * USD) / 100n);
    h.fakes.now = new Date(NOW.getTime() + 1_000);
    expect(await charge(100)).toBe((90n * USD) / 100n);
    const usage = await call<{ discountBps: number }[]>(
      h,
      session(ws),
      'GET',
      '/api/billing/usage',
    );
    expect(usage.data[0]?.discountBps).toBe(1_000);
    h.fakes.now = new Date('2027-06-01T00:00:00.000Z');
    expect(await charge(100)).toBe(USD);
  });

  it('are fixed when the request is accepted', async () => {
    await fund(h, ws, 1_000);
    await discounts(ws, [['0', 5_000]]);
    const auth = await h.billing.authorize(authorizeInput(ws, modelId, cents(200)));
    expect((await balance(h, ws)).reserved).toBe(USD);
    await discounts(ws, []);
    const usage = providerUsage({ outputTokens: cents(200) });
    const settled = await h.billing.settle({
      reservationId: auth.reservationId,
      usage,
      outcome: 'completed',
      attempts: [attempt({ usage })],
    });
    expect(settled.charged).toBe(USD);
    expect(await charge(100)).toBe(USD); // the workspace's own empty schedule
  });

  it("let a workspace's own schedule replace the general one", async () => {
    await fund(h, ws, 1_000);
    await discounts(null, [['0', 1_000]]);
    expect(await charge(100)).toBe((90n * USD) / 100n);
    await discounts(ws, [['0', 2_000]]);
    expect(await charge(100)).toBe((80n * USD) / 100n);
    await discounts(ws, []);
    expect(await charge(100)).toBe(USD);
  });

  it('must rise from tier to tier, are append-only, and are set by operators', async () => {
    const invalid: [string, number][][] = [
      [
        ['10', 500],
        ['10', 600],
      ],
      [
        ['10', 500],
        ['20', 500],
      ],
      [['10', 10_000]],
    ];
    for (const tiers of invalid) expect((await discounts(null, tiers)).status).toBe(400);
    const url = '/api/admin/pricing/volume-discounts';
    const refused = await call(h, session(ws), 'POST', url, { workspaceId: ws, tiers: [] });
    expect(refused.status).toBe(403);
    await discounts(ws, [['1', 100]]);
    await expect(
      h.prisma.$executeRaw`DELETE FROM volume_discount_versions WHERE scope_workspace_id = ${ws}`,
    ).rejects.toThrow(/append-only/);
  });
});
