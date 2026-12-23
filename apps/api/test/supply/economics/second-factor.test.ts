// H3 on what operators commit to the books: payments, refunds, credit, corrections, the bank account
// customers pay into, supplier expenses and cost rates need a recent proof of the second factor once
// the operator has one, and nothing more before that.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  BILLING_PORT,
  type BillingPort,
  type BillingSettingsDto,
  type SecondFactorEnrolmentDto,
  type SessionPrincipal,
  type SupplyAccountDto,
  type SupplyExpenseDto,
} from '@muxai/contracts';
import { totpCode, totpStep } from '../../../src/common/security/totp.ts';
import { CreditService } from '../../../src/domains/billing/ledger/credit.service.ts';
import { ReconciliationService } from '../../../src/domains/billing/ledger/reconciliation.service.ts';
import { PaymentsService } from '../../../src/domains/billing/payments/payments.service.ts';
import { PricingService } from '../../../src/domains/billing/pricing/pricing.service.ts';
import { PROOF_TTL_MS } from '../../../src/domains/identity/auth/second-factor.service.ts';
import { DOLLAR_PRICES, spend, type Harness } from '../../billing/harness.ts';
import { keepSharedState } from '../../billing/shared-state.ts';
import { createUser, createWorkspaceWith } from '../../identity/helpers.ts';
import {
  activeAccount,
  approved,
  BASE,
  startInventory,
  type Inventory,
} from '../inventory/harness.ts';

const SETTINGS = '/api/admin/billing/settings';
let i: Inventory;
let admin: SessionPrincipal;
let account: SupplyAccountDto;
let restoreSharedState: () => Promise<void>;
beforeAll(async () => {
  i = await startInventory({ realCosts: true });
  restoreSharedState = await keepSharedState(i.t.db);
  const user = await createUser(i.t);
  admin = {
    kind: 'session',
    userId: user.userId,
    sessionId: 'test',
    workspaceId: await createWorkspaceWith(i.t, user),
    role: 'ADMIN',
    isPlatformOperator: false,
    workspaceIsReseller: false,
  };
  account = await activeAccount(i, (await approved(i)).id);
});
afterAll(async () => {
  await restoreSharedState();
  expect(await i.t.app.get(ReconciliationService).findDifferences()).toEqual([]);
  await i.t.app.close();
});

async function submittedPayment(): Promise<string> {
  const payments = i.t.app.get(PaymentsService);
  const { id } = await payments.create(admin, { purpose: 'TOPUP', amountToman: '3000000' });
  await payments.submit(admin, id, `ref-${randomUUID()}`);
  return id;
}
/** One dollar of usage, paid from the wallet; returns its record. */
async function servedRequest(): Promise<string> {
  const modelId = `model_${randomUUID()}`;
  await i.t.app.get(PricingService).publishPublicPrice(null, { modelId, prices: DOLLAR_PRICES });
  const billing = { billing: i.t.app.get<BillingPort>(BILLING_PORT) } as Harness;
  await spend(billing, admin.workspaceId, modelId, 100, { principal: admin });
  return (await i.t.db.usageRecord.findFirstOrThrow({ where: { modelId } })).id;
}
type Request = [method: 'POST' | 'PATCH', path: string, body?: object];
const send = async ([method, path, body]: Request) => {
  const res = await i.operator.request(method, path, body);
  return { status: res.statusCode, code: res.json<{ error?: { code: string } }>().error?.code };
};
const expense = () => ({
  kind: 'OTHER_FEE',
  amount: '5',
  currency: 'USD',
  paidAt: i.at(-1000),
  accountId: account.id,
  recognition: 'IMMEDIATE',
  idempotencyKey: `fee-${randomUUID()}`,
});

/** Every guarded request, each with something new to commit. */
async function guarded(): Promise<Request[]> {
  const tax = await i.t.db.supplyExpense.findFirstOrThrow({
    where: { accountId: account.id, kind: 'PROCUREMENT_TAX', reversal: null },
  });
  const term = await i.t.db.supplyTerm.findFirstOrThrow({ where: { accountId: account.id } });
  const operator = { ...admin, userId: i.actor.userId, isPlatformOperator: true };
  const paid = await submittedPayment();
  await i.t.app.get(PaymentsService).approve(operator, paid);
  const { workspaceId } = admin;
  const usageId = await servedRequest(); // before the grant, which it would spend
  const granted = await i.t.app.get(CreditService).grant(operator, {
    workspaceId,
    kind: 'PROMO',
    amount: 1_000_000_000n,
    expiresAt: null,
    idempotencyKey: randomUUID(),
  });
  const correction = () => ({ amount: '1', reason: 'agreed', idempotencyKey: randomUUID() });
  return [
    ['POST', `/api/admin/payments/${await submittedPayment()}/approve`],
    ['POST', `/api/admin/payments/${paid}/refund`, correction()],
    [
      'POST',
      '/api/admin/billing/grants',
      { workspaceId, kind: 'PROMO', amount: '1', expiresAt: null, idempotencyKey: randomUUID() },
    ],
    [
      'POST',
      '/api/admin/billing/adjustments',
      { workspaceId, direction: 'CREDIT', ...correction() },
    ],
    [
      'POST',
      '/api/admin/billing/reversals',
      { transactionId: granted.id, reason: 'granted twice', idempotencyKey: randomUUID() },
    ],
    ['POST', `/api/admin/billing/usage/${usageId}/refund`, correction()],
    ['PATCH', SETTINGS, { payee: { bankName: `Synthetic bank ${randomUUID()}` } }],
    ['POST', `${BASE}/expenses`, expense()],
    [
      'POST',
      `${BASE}/cost-rates`,
      {
        accountId: account.id,
        termId: term.id,
        allowance: '100000000',
        allowanceUnit: 'TOKENS_TOTAL',
        targetUtilizationBps: 8_000,
      },
    ],
    ['POST', `${BASE}/expenses/${tax.id}/reverse`, { reason: 'entered twice' }],
  ];
}
const books = async () => ({
  expenses: await i.t.db.supplyExpense.count({ where: { accountId: account.id } }),
  rates: await i.t.db.supplyCostRate.count({ where: { accountId: account.id } }),
  paid: await i.t.db.payment.count({
    where: { workspaceId: admin.workspaceId, status: 'APPROVED' },
  }),
  posted: await i.t.db.ledgerTransaction.count({ where: { workspaceId: admin.workspaceId } }),
  payee: (await i.t.db.billingSettings.findUniqueOrThrow({ where: { id: 'default' } }))
    .payeeBankName,
});

it('changes nothing for an operator without a second factor', async () => {
  for (const request of await guarded()) {
    const { status } = await send(request);
    expect([200, 201], request[1]).toContain(status);
  }
  expect(await books()).toMatchObject({ rates: 1, paid: 2, payee: expect.any(String) });
});

it('needs a recent proof once there is one, commits nothing without it, and still reads', async () => {
  const own = async <T>(path: string, body: object) => {
    const res = await i.operator.request('POST', `/api/me/second-factor/${path}`, body);
    expect(res.statusCode, res.body).toBe(200);
    return res.json<{ data: T }>().data;
  };
  account = await activeAccount(i, (await approved(i)).id);
  const { otpauthUrl } = await own<SecondFactorEnrolmentDto>('enrolment', {
    password: i.actor.password,
  });
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...(new URL(otpauthUrl).searchParams.get('secret') ?? '')]
    .map((c) => alphabet.indexOf(c).toString(2).padStart(5, '0'))
    .join('');
  const secret = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)));
  const code = () => ({ code: totpCode(secret, totpStep(i.t.clock.now())) });
  await own('confirm', code());
  i.t.clock.advance(PROOF_TTL_MS + 1000);

  const requests = await guarded();
  const before = await books();
  const newBank = (
    requests.find(([, path]) => path === SETTINGS)?.[2] as
      { payee: { bankName: string } } | undefined
  )?.payee.bankName;
  expect(newBank).not.toBe(before.payee);
  for (const request of requests) {
    expect(await send(request), request[1]).toEqual({ status: 403, code: 'SECOND_FACTOR_STEP_UP' });
  }
  expect(await books()).toEqual(before);
  // The rest of the billing settings is not all terms: a warning threshold needs no proof.
  expect(await send(['PATCH', SETTINGS, { alerts: { marginWarningBps: 1_000 } }])).toMatchObject({
    status: 200,
  });
  const list = await i.operator.request('GET', `${BASE}/expenses?accountId=${account.id}`);
  expect(list.statusCode).toBe(200);
  expect(list.json<{ data: SupplyExpenseDto[] }>().data).toHaveLength(before.expenses);

  await own('verify', code());
  for (const request of requests) {
    const { status } = await send(request);
    expect([200, 201], request[1]).toContain(status);
  }
  expect(await books()).toEqual({
    expenses: before.expenses + 2,
    rates: before.rates + 1,
    paid: before.paid + 1,
    // Approval, refund, grant, adjustment, reversal and the refund of a request.
    posted: before.posted + 6,
    payee: newBank,
  });
});

it('records who changed the bank account, from what to what', async () => {
  const change = async (payee: object) => {
    const res = await i.operator.request('PATCH', SETTINGS, { payee });
    expect(res.statusCode, res.body).toBe(200);
    return res.json<{ data: BillingSettingsDto }>().data.payee;
  };
  const old = {
    bankName: 'Synthetic bank A',
    accountHolder: 'Synthetic holder A',
    accountNumber: '0000000001',
    iban: 'IR220000000000000000000001',
  };
  await change(old);
  const none = { bankName: null, accountHolder: null, accountNumber: null, iban: null };
  expect(await change(none)).toEqual(none);
  const entry = await i.t.db.auditLogEntry.findFirstOrThrow({
    where: { action: 'billing.settings_updated', actorId: i.actor.userId },
    orderBy: { occurredAt: 'desc' },
  });
  expect(entry).toMatchObject({
    actorId: i.actor.userId,
    metadata: {
      changes: {
        payeeBankName: { from: old.bankName, to: null },
        payeeAccountHolder: { from: old.accountHolder, to: null },
        payeeAccountNumber: { from: old.accountNumber, to: null },
        payeeIban: { from: old.iban, to: null },
      },
    },
  });
});
