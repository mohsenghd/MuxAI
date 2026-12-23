// Every write of billing and of supply economics on a pool of one connection, in the real
// application: inside a transaction nothing may ask for a second one, neither here nor through
// another area. It fails with every run then, not only under load.
import '../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  BILLING_PORT,
  type AuthorizeInput,
  type BillingPort,
  type SupplyExpenseDto,
} from '@muxai/contracts';
import { CreditService } from '../../src/domains/billing/ledger/credit.service.ts';
import { ReconciliationService } from '../../src/domains/billing/ledger/reconciliation.service.ts';
import { WalletClosingService } from '../../src/domains/billing/ledger/wallet-closing.service.ts';
import { BillingJobs } from '../../src/domains/billing/jobs/billing-jobs.ts';
import { PaymentsService } from '../../src/domains/billing/payments/payments.service.ts';
import { PricingService } from '../../src/domains/billing/pricing/pricing.service.ts';
import { AllocationsService } from '../../src/domains/supply/economics/allocations.service.ts';
import { ProcurementReconciliationService } from '../../src/domains/supply/economics/procurement-reconciliation.service.ts';
import type { SessionClient, TestApp } from '../identity/helpers.ts';
import { unservedWrites } from '../single-connection.ts';
import { activeAccount, approved, BASE, startInventory } from '../supply/inventory/harness.ts';
import { attempt, authorizeInput, cents, DOLLAR_PRICES, providerUsage } from './harness.ts';
import { keepSharedState } from './shared-state.ts';
import { billingWrites, works, type Actors, type Request } from './write-routes.ts';

const CONTROLLERS = [
  'AdminBillingController',
  'AdminPlansController',
  'AdminPricingController',
  'AdminPaymentsController',
  'BillingController',
  'BudgetsController',
  'ExportsController',
  'CustomerReportsController',
  'ResellerCreditController',
  'SubscriptionsController',
  'SupplyEconomicsController',
];
let i: Awaited<ReturnType<typeof startInventory>>;
let t: TestApp;
let who: Actors;
let session: SessionClient;
let modelId: string;
let writes: ReturnType<typeof billingWrites>;
let restoreSharedState: () => Promise<void>;
const service = <T>(type: new (...args: never[]) => T): T => t.app.get<T>(type);

beforeAll(async () => {
  i = await startInventory({ realCosts: true, singleConnection: true });
  t = i.t;
  restoreSharedState = await keepSharedState(t.db);
  modelId = `model_${randomUUID()}`;
  await service(PricingService).publishPublicPrice(null, { modelId, prices: DOLLAR_PRICES });
  writes = billingWrites(t, modelId);
  ({ session, ...who } = await writes.plain());
});
afterAll(async () => {
  await restoreSharedState();
  await t.app.close();
});

it('payments, holds, plans, prices, settings, subscriptions, budgets and transfers', async () => {
  await works(session, await writes.money(who));
  await works(session, await writes.terms(who));
  await works(session, await writes.rest(who));
});

it('a hold, its repeat, settlement and release, from the wallet and from an allowance', async () => {
  const billing = t.app.get<BillingPort>(BILLING_PORT);
  const { workspaceId, userId } = who.reseller;
  const subscription = await t.db.subscription.findFirstOrThrow({
    where: { workspaceId, status: 'ACTIVE' },
    include: { seats: true },
  });
  await works(session, [
    [
      'POST',
      `/api/subscriptions/${subscription.id}/seats/${subscription.seats[0]!.id}/assign`,
      { userId },
    ],
  ]);
  for (const funding of ['wallet', 'subscription'] as const) {
    const request = (): AuthorizeInput =>
      authorizeInput(workspaceId, modelId, cents(10), { principal: who.reseller, funding });
    const [settled, released] = [request(), request()];
    const { reservationId } = await billing.authorize(settled);
    expect((await billing.authorize(settled)).reservationId).toBe(reservationId);
    const usage = providerUsage({ outputTokens: cents(10) });
    const end = { reservationId, usage, outcome: 'completed' as const };
    const first = await billing.settle({ ...end, attempts: [attempt({ usage })] });
    expect(await billing.settle({ ...end, attempts: [attempt({ usage })] })).toEqual(first);
    await billing.release((await billing.authorize(released)).reservationId, 'no attempt');
  }
});

it('proofs, refunds and corrections', async () => {
  const { workspaceId } = who.reseller;
  const pay = async () => {
    const payments = service(PaymentsService);
    const { id } = await payments.create(who.reseller, {
      purpose: 'TOPUP',
      amountToman: '3000000',
    });
    return id;
  };
  const [proven, approved, refunded] = [await pay(), await pay(), await pay()];
  // The route only reads the multipart body before it calls this.
  await service(PaymentsService).attachProof(who.reseller, proven, {
    name: 'receipt.pdf',
    body: Buffer.from('%PDF-1.7\nproof\n%%EOF'),
  });
  const submit = (id: string): Request => [
    'POST',
    `/api/billing/payments/${id}/submit`,
    { bankReference: `ref-${randomUUID()}` },
  ];
  await works(session, [submit(approved), submit(refunded)]);
  await works(session, [
    ['POST', `/api/admin/payments/${approved}/approve`],
    ['POST', `/api/admin/payments/${refunded}/approve`],
  ]);
  const used = await t.db.usageRecord.findFirstOrThrow({
    where: { workspaceId, funding: 'WALLET', charged: { gt: 0n }, refunded: 0n },
    orderBy: { createdAt: 'desc' },
  });
  const granted = await service(CreditService).grant(who.operator, {
    workspaceId,
    kind: 'PROMO',
    amount: 1_000_000_000n,
    expiresAt: null,
    idempotencyKey: randomUUID(),
  });
  const correction = () => ({ amount: '0.01', reason: 'agreed', idempotencyKey: randomUUID() });
  const admin = '/api/admin/billing';
  await works(session, [
    ['POST', `/api/admin/payments/${refunded}/refund`, correction()],
    [
      'POST',
      `${admin}/grants`,
      { workspaceId, kind: 'PROMO', amount: '1', expiresAt: null, idempotencyKey: randomUUID() },
    ],
    ['POST', `${admin}/adjustments`, { workspaceId, direction: 'CREDIT', ...correction() }],
    [
      'POST',
      `${admin}/reversals`,
      { transactionId: granted.id, reason: 'twice', idempotencyKey: randomUUID() },
    ],
    ['POST', `${admin}/usage/${used.id}/refund`, correction()],
  ]);
});

it('terms, expenses, rates and the close of a month', async () => {
  const account = await activeAccount(i, (await approved(i)).id);
  const { id: termId } = await t.db.supplyTerm.findFirstOrThrow({
    where: { accountId: account.id },
  });
  const { data: fee } = (
    await session.request('POST', `${BASE}/expenses`, {
      kind: 'OTHER_FEE',
      amount: '5',
      currency: 'USD',
      paidAt: i.at(-1000),
      accountId: account.id,
      recognition: 'IMMEDIATE',
      idempotencyKey: `fee-${randomUUID()}`,
    })
  ).json<{ data: SupplyExpenseDto }>();
  await works(session, [
    ['POST', `${BASE}/expenses/${fee.id}/reverse`, { reason: 'entered twice' }],
    [
      'POST',
      `${BASE}/cost-rates`,
      {
        accountId: account.id,
        termId,
        allowance: '100000000',
        allowanceUnit: 'TOKENS_TOTAL',
        targetUtilizationBps: 8_000,
      },
    ],
  ]);
  // A renewal at another price publishes the rate again, on the connection of the renewal.
  await works(session, [
    [
      'POST',
      `/api/admin/supply/accounts/${account.id}/renewals`,
      { endsAt: i.at(60 * 86_400_000), purchasedAt: i.at(0), currency: 'USD', price: '77' },
    ],
  ]);
  expect(await t.db.supplyCostRate.count({ where: { accountId: account.id } })).toBe(2);
  const month = new Date(Date.UTC(2020, 0, 1)); // before the term: it closes with nothing to carry
  expect(await service(AllocationsService).close(account.id, month)).toBe(true);
  expect(await service(ProcurementReconciliationService).findDifferences()).toEqual([]);
});

it('the jobs, the end of a workspace, and a pass over the books', async () => {
  const jobs = service(BillingJobs);
  await jobs.sweepReservations();
  await jobs.expireCredit();
  await jobs.subscriptionLifecycle();
  await jobs.deliverAlerts();
  await service(WalletClosingService).close(who.reseller.workspaceId);
  expect(await service(ReconciliationService).findDifferences()).toEqual([]);
});

it('no write of these areas was left out', () => {
  // Called at its service above.
  expect(unservedWrites(t, CONTROLLERS)).toEqual(['POST /api/billing/payments/:id/proof']);
});
