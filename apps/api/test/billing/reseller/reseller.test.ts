// Acceptance test G on real PostgreSQL, with the exact figures of the specification.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  FinancialSummaryDto,
  ResellerCreditDto,
  ResellerCustomerUsageDto,
  SessionPrincipal,
  TransferDto,
} from '@muxai/contracts';
import {
  authorizeInput,
  balance,
  call,
  cents,
  expectReconciled,
  fund,
  id,
  operator,
  pricedModel,
  session,
  spend,
  startHarness,
  usd,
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

const asReseller = (ws: string): SessionPrincipal => session(ws, { workspaceIsReseller: true });
function link() {
  const reseller = id('reseller');
  const customer = id('customer');
  h.fakes.resellers.add(reseller);
  h.fakes.resellerOf.set(customer, reseller);
  return { reseller, customer };
}
const transfer = (reseller: string, customer: string, amount: string, key = id('transfer-key')) =>
  call<TransferDto>(h, asReseller(reseller), 'POST', '/api/reseller/credit/transfers', {
    customerWorkspaceId: customer,
    amount: usd(amount),
    idempotencyKey: key,
  });

describe('acceptance G: reseller credit', () => {
  it('100 funded, 30 transferred, 4 spent: 70 / 26, total 96, deposits 100, revenue 4', async () => {
    const { reseller, customer } = link();
    await fund(h, reseller, 10_000);
    const key = id('transfer-key');
    const done = await transfer(reseller, customer, '30', key);
    expect(done.status, done.body).toBe(201);
    expect((await transfer(reseller, customer, '30', key)).data.id).toBe(done.data.id);
    expect((await transfer(reseller, customer, '31', key)).code).toBe('IDEMPOTENCY_KEY_REUSED');
    await spend(h, customer, modelId, 400);

    const [left, theirs] = [await balance(h, reseller), await balance(h, customer)];
    expect(left).toEqual({ available: 70n * USD, reserved: 0n });
    expect(theirs).toEqual({ available: 26n * USD, reserved: 0n });
    expect(left.available + theirs.available).toBe(96n * USD);

    const summary = async (ws: string) =>
      (
        await call<FinancialSummaryDto>(
          h,
          operator,
          'GET',
          `/api/admin/billing/summary?workspaceId=${ws}`,
        )
      ).data;
    expect(await summary(reseller)).toMatchObject({
      deposits: '100.000000000',
      resellerTransfers: '30.000000000',
      meteredUsage: '0.000000000',
      netServiceRevenue: '0.000000000',
      creditLiability: '70.000000000',
    });
    // The customer's credit is neither a deposit nor a sale; only its usage is revenue.
    expect(await summary(customer)).toMatchObject({
      deposits: '0.000000000',
      meteredUsage: '4.000000000',
      netServiceRevenue: '4.000000000',
      creditLiability: '26.000000000',
    });

    const view = await call<ResellerCreditDto>(
      h,
      asReseller(reseller),
      'GET',
      '/api/reseller/credit',
    );
    expect(view.data).toMatchObject({
      available: '70.000000000',
      distributable: '70.000000000',
      allocatedTotal: '30.000000000',
      customers: [
        {
          workspaceId: customer,
          available: '26.000000000',
          spend30d: '4.000000000',
          requests30d: 1,
        },
      ],
    });
    const usage = await call<ResellerCustomerUsageDto>(
      h,
      asReseller(reseller),
      'GET',
      `/api/reseller/credit/customers/${customer}/usage`,
    );
    expect(usage.data).toMatchObject({
      spend30d: '4.000000000',
      byModel: [{ modelId, amount: '4.000000000', requests: 1 }],
    });
    for (const secret of [`key_${customer}`, 'user_', 'supplier', 'margin', 'requestId']) {
      expect(usage.body).not.toContain(secret);
      expect(view.body).not.toContain(secret);
    }
  });

  it('transfers paid credit only', async () => {
    const { reseller, customer } = link();
    await fund(h, reseller, 1_000);
    await h.credits.grant(operator, {
      workspaceId: reseller,
      kind: 'TRIAL',
      amount: 5n * USD,
      idempotencyKey: id('grant'),
    });
    const refused = await transfer(reseller, customer, '10.000000001');
    expect(refused).toMatchObject({ status: 409, code: 'INSUFFICIENT_TRANSFERABLE_CREDIT' });
    expect(refused.body).toContain('"transferable":"10.000000000"');
    expect((await transfer(reseller, customer, '10')).status).toBe(201);
    expect((await transfer(reseller, customer, '0.01')).code).toBe(
      'INSUFFICIENT_TRANSFERABLE_CREDIT',
    );
    expect(await h.prisma.creditLot.findMany({ where: { workspaceId: customer } })).toMatchObject([
      { kind: 'PAID', remaining: 10n * USD },
    ]);
  });

  it('does not transfer credit that an open request holds', async () => {
    const { reseller, customer } = link();
    await fund(h, reseller, 1_000);
    await h.billing.authorize(authorizeInput(reseller, modelId, cents(700)));
    expect((await transfer(reseller, customer, '3.01')).code).toBe(
      'INSUFFICIENT_TRANSFERABLE_CREDIT',
    );
    expect((await transfer(reseller, customer, '3')).status).toBe(201);
  });

  it('refuses upward, circular, foreign and suspended transfers', async () => {
    const { reseller, customer } = link();
    await fund(h, reseller, 1_000);
    await transfer(reseller, customer, '5');
    // Upward: a customer is not a reseller; even with a forged flag it has no customers.
    expect(
      (await call(h, session(customer), 'POST', '/api/reseller/credit/transfers', {})).status,
    ).toBe(403);
    expect((await transfer(customer, reseller, '1')).status).toBe(404);
    // Circular link: both are resellers of each other.
    h.fakes.resellers.add(customer);
    h.fakes.resellerOf.set(reseller, customer);
    expect((await transfer(customer, reseller, '1')).code).toBe('TRANSFER_NOT_ALLOWED');
    expect((await transfer(reseller, customer, '1')).code).toBe('TRANSFER_NOT_ALLOWED');
    h.fakes.resellers.delete(customer);
    h.fakes.resellerOf.delete(reseller);
    // Somebody else's customer and itself.
    expect((await transfer(reseller, link().customer, '1')).status).toBe(404);
    expect((await transfer(reseller, reseller, '1')).status).toBe(404);
    h.fakes.suspended.add(customer);
    expect((await transfer(reseller, customer, '1')).code).toBe('WORKSPACE_SUSPENDED');
    expect((await balance(h, reseller)).available).toBe(5n * USD);
  });

  it('never overdraws under parallel transfers', async () => {
    const { reseller, customer } = link();
    const second = id('customer');
    h.fakes.resellerOf.set(second, reseller);
    await fund(h, reseller, 1_000);
    const results = await Promise.all([
      transfer(reseller, customer, '6'),
      transfer(reseller, second, '6'),
      transfer(reseller, customer, '6'),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect(await balance(h, reseller)).toEqual({ available: 4n * USD, reserved: 0n });
  });

  it('returns credit only by an operator reversal, bounded by what is unspent', async () => {
    const { reseller, customer } = link();
    await fund(h, reseller, 1_000);
    const { data } = await transfer(reseller, customer, '5');
    await spend(h, customer, modelId, 100);
    const reverse = (amount?: string) =>
      call(h, operator, 'POST', '/api/admin/billing/reversals', {
        transactionId: data.id,
        reason: 'wrong customer',
        idempotencyKey: id('reversal'),
        ...(amount ? { amount: usd(amount) } : {}),
      });
    expect(await reverse('4.01')).toMatchObject({ status: 409, code: 'NOT_REVERSIBLE' });
    expect((await reverse()).status).toBe(201);
    expect((await reverse()).code).toBe('NOT_REVERSIBLE');
    expect((await balance(h, reseller)).available).toBe(9n * USD);
    expect((await balance(h, customer)).available).toBe(0n);
    // Returned credit is still paid credit.
    expect((await transfer(reseller, customer, '9')).status).toBe(201);
    const history = await h.reseller.listTransfers(asReseller(reseller), { limit: 10 });
    expect(history.data.map((t) => [t.type, t.amount])).toEqual([
      ['TRANSFER', '9.000000000'],
      ['REVERSAL', '4.000000000'],
      ['TRANSFER', '5.000000000'],
    ]);
  });
});
