// Amounts typed by a person: one to nine fraction digits in, exact nano-USD stored, nine digits out.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createAdjustmentRequestSchema,
  createGrantRequestSchema,
  createReversalRequestSchema,
  createTransferRequestSchema,
  planInputSchema,
  publishVolumeDiscountRequestSchema,
  refundRequestSchema,
  resolveHoldRequestSchema,
  resolveUsageRequestSchema,
  setBudgetRequestSchema,
  type AdminPriceDto,
  type VolumeDiscountDto,
} from '@muxai/contracts';
import {
  call,
  expectReconciled,
  id,
  operator,
  pricedModel,
  startHarness,
  type Harness,
} from '../harness.ts';

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await expectReconciled(h);
  await h.close();
});

const REFUSED = [
  '2.5000000001',
  '2.0000000000',
  '2e0',
  '2.5e1',
  '1E3',
  '-2',
  '+2',
  '.5',
  '2.',
  '2,5',
  '0x2',
  '',
  2,
];

const publish = async (input: unknown) => {
  const modelId = await pricedModel(h);
  const prices = { input, cachedInput: '0', cacheWrite: '0', output: input };
  const response = await call<AdminPriceDto>(h, operator, 'POST', '/api/admin/pricing', {
    modelId,
    prices,
  });
  return { modelId, response };
};

describe('amounts typed by a person', () => {
  it.each([
    ['2', 2_000_000_000n, '2.000000000'],
    ['2.0', 2_000_000_000n, '2.000000000'],
    ['2.000000000', 2_000_000_000n, '2.000000000'],
    ['2.5', 2_500_000_000n, '2.500000000'],
    ['2.500000000', 2_500_000_000n, '2.500000000'],
    ['0.000000001', 1n, '0.000000001'],
  ])('publishes %s as exactly %s nano-USD', async (typed, nano, shown) => {
    const { response } = await publish(typed);
    expect(response.status, response.body).toBe(201);
    expect(response.data.prices).toMatchObject({ input: shown, output: shown });
    const row = await h.prisma.priceEntry.findFirstOrThrow({
      where: { priceVersionId: response.data.priceVersionId },
    });
    expect(row.input).toBe(nano);
  });

  it.each(REFUSED)('refuses %j', async (typed) => {
    const { response } = await publish(typed);
    expect(response.status, response.body).toBe(400);
  });

  it('applies the upper bound to the amount, not to its notation', async () => {
    expect((await publish('10000000')).response.status).toBe(201);
    expect((await publish('10000000.000000001')).response.status).toBe(400);
  });

  it('compares discount tiers by amount and refuses a malformed one', async () => {
    const workspaceId = id('ws');
    const tiers = (...spend: string[]) =>
      call<VolumeDiscountDto>(h, operator, 'POST', '/api/admin/pricing/volume-discounts', {
        workspaceId,
        tiers: spend.map((minMonthlySpend, i) => ({ minMonthlySpend, discountBps: i + 1 })),
      });
    const published = await tiers('9', '10.5');
    expect(published.status, published.body).toBe(201);
    expect(published.data.tiers.map((t) => t.minMonthlySpend)).toEqual([
      '9.000000000',
      '10.500000000',
    ]);
    expect((await tiers('10', '10.0')).status).toBe(400);
    expect((await tiers('10', '1e3')).status).toBe(400);
    // An active discount raises the minimum public price of every model: leave none behind.
    expect((await tiers()).status).toBe(201);
  });

  const shared = { reason: 'test', idempotencyKey: 'amount-input-1' };
  const plan = {
    name: 'Plan',
    description: '',
    monthlyPrice: '20',
    annualPrice: null,
    seatCount: 1,
    allowancePerSeat: '20',
    allowedModels: null,
    rateLimits: [],
    tools: [],
    renewalRule: 'MANUAL',
    apiCreditGrant: '0',
  };
  const usage = {};
  it.each([
    ['budget limit', setBudgetRequestSchema, 'limit', { period: 'MONTHLY' }],
    [
      'reseller transfer',
      createTransferRequestSchema,
      'amount',
      { ...shared, customerWorkspaceId: 'w' },
    ],
    [
      'grant',
      createGrantRequestSchema,
      'amount',
      { ...shared, workspaceId: 'w', kind: 'PROMO', expiresAt: null },
    ],
    [
      'adjustment',
      createAdjustmentRequestSchema,
      'amount',
      { ...shared, workspaceId: 'w', direction: 'CREDIT' },
    ],
    ['reversal', createReversalRequestSchema, 'amount', { ...shared, transactionId: 't' }],
    ['refund', refundRequestSchema, 'amount', shared],
    ['plan monthly price', planInputSchema, 'monthlyPrice', plan],
    ['plan annual price', planInputSchema, 'annualPrice', plan],
    ['plan allowance', planInputSchema, 'allowancePerSeat', plan],
    ['plan API credit', planInputSchema, 'apiCreditGrant', plan],
    [
      'supplier cost of a hold',
      resolveHoldRequestSchema,
      'supplierCost',
      { ...shared, action: 'settle', usage },
    ],
    [
      'supplier cost of a release',
      resolveHoldRequestSchema,
      'supplierCost',
      { ...shared, action: 'release' },
    ],
    ['supplier cost of usage', resolveUsageRequestSchema, 'supplierCost', shared],
    ['discount tier', publishVolumeDiscountRequestSchema, 'tiers', { workspaceId: null }],
  ] as const)('uses the same rule for: %s', (_name, schema, field, body) => {
    const wrap = (amount: unknown) =>
      field === 'tiers' ? [{ minMonthlySpend: amount, discountBps: 1 }] : amount;
    const parse = (amount: unknown) => schema.safeParse({ ...body, [field]: wrap(amount) });
    for (const typed of ['2.5', '2.500000000']) {
      const result = parse(typed);
      expect(result.error).toBeUndefined();
      expect(result.data).toMatchObject({ [field]: wrap('2.500000000') });
    }
    for (const typed of REFUSED) expect(parse(typed).success, String(typed)).toBe(false);
  });
});
