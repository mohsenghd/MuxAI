// H3 on what operators commit to the books: payment approval, supplier expenses and cost rates need
// a recent proof of the second factor once the operator has one, and nothing more before that.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type {
  SecondFactorEnrolmentDto,
  SessionPrincipal,
  SupplyAccountDto,
  SupplyExpenseDto,
} from '@muxai/contracts';
import { totpCode, totpStep } from '../../../src/common/security/totp.ts';
import { ReconciliationService } from '../../../src/domains/billing/ledger/reconciliation.service.ts';
import { PaymentsService } from '../../../src/domains/billing/payments/payments.service.ts';
import { PROOF_TTL_MS } from '../../../src/domains/identity/auth/second-factor.service.ts';
import { createUser, createWorkspaceWith } from '../../identity/helpers.ts';
import {
  activeAccount,
  approved,
  BASE,
  startInventory,
  type Inventory,
} from '../inventory/harness.ts';

let i: Inventory;
let admin: SessionPrincipal;
let account: SupplyAccountDto;
beforeAll(async () => {
  i = await startInventory({ realCosts: true });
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
  expect(await i.t.app.get(ReconciliationService).findDifferences()).toEqual([]);
  await i.t.app.close();
});

async function submittedPayment(): Promise<string> {
  const payments = i.t.app.get(PaymentsService);
  const { id } = await payments.create(admin, { purpose: 'TOPUP', amountToman: '3000000' });
  await payments.submit(admin, id, `ref-${randomUUID()}`);
  return id;
}
const send = async (path: string, body?: object) => {
  const res = await i.operator.request('POST', path, body);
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
async function guarded(): Promise<[path: string, body?: object][]> {
  const tax = await i.t.db.supplyExpense.findFirstOrThrow({
    where: { accountId: account.id, kind: 'PROCUREMENT_TAX', reversal: null },
  });
  const term = await i.t.db.supplyTerm.findFirstOrThrow({ where: { accountId: account.id } });
  return [
    [`/api/admin/payments/${await submittedPayment()}/approve`],
    [`${BASE}/expenses`, expense()],
    [
      `${BASE}/cost-rates`,
      {
        accountId: account.id,
        termId: term.id,
        allowance: '100000000',
        allowanceUnit: 'TOKENS_TOTAL',
        targetUtilizationBps: 8_000,
      },
    ],
    [`${BASE}/expenses/${tax.id}/reverse`, { reason: 'entered twice' }],
  ];
}
const books = async () => ({
  expenses: await i.t.db.supplyExpense.count({ where: { accountId: account.id } }),
  rates: await i.t.db.supplyCostRate.count({ where: { accountId: account.id } }),
  paid: await i.t.db.payment.count({
    where: { workspaceId: admin.workspaceId, status: 'APPROVED' },
  }),
});

it('changes nothing for an operator without a second factor', async () => {
  for (const [path, body] of await guarded()) {
    const { status } = await send(path, body);
    expect([200, 201], path).toContain(status);
  }
  expect(await books()).toMatchObject({ rates: 1, paid: 1 });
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
  for (const [path, body] of requests) {
    expect(await send(path, body), path).toEqual({ status: 403, code: 'SECOND_FACTOR_STEP_UP' });
  }
  expect(await books()).toEqual(before);
  const list = await i.operator.request('GET', `${BASE}/expenses?accountId=${account.id}`);
  expect(list.statusCode).toBe(200);
  expect(list.json<{ data: SupplyExpenseDto[] }>().data).toHaveLength(before.expenses);

  await own('verify', code());
  for (const [path, body] of requests) {
    const { status } = await send(path, body);
    expect([200, 201], path).toContain(status);
  }
  expect(await books()).toEqual({
    expenses: before.expenses + 2,
    rates: before.rates + 1,
    paid: before.paid + 1,
  });
});
