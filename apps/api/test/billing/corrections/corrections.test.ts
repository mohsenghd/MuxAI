// Grants, credit expiry, adjustments, refunds, reversals and the reconciliation queues.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type {
  AdminTransactionDto,
  AuditEntry,
  AuditWriteOptions,
  FinancialSummaryDto,
  ResolvedDto,
} from '@muxai/contracts';
import { PrismaService } from '../../../src/common/prisma.service.ts';
import { AuditService } from '../../../src/domains/identity/audit/audit.service.ts';
import { BILLING_JOBS } from '../../../src/domains/billing/jobs/billing-jobs.ts';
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
const DAY = 86_400_000;

beforeAll(async () => {
  h = await startHarness();
  h.fakes.now = NOW;
  modelId = await pricedModel(h);
});
beforeEach(() => {
  h.fakes.now = NOW;
  ws = id('ws');
});
afterAll(async () => {
  await expectReconciled(h);
  await h.close();
});

const post = <T = AdminTransactionDto>(url: string, payload: object) =>
  call<T>(h, operator, 'POST', `/api/admin/billing/${url}`, payload);
const grant = (amount: string, over: object = {}) =>
  post('grants', {
    workspaceId: ws,
    kind: 'PROMO',
    expiresAt: null,
    amount: usd(amount),
    idempotencyKey: id('grant'),
    ...over,
  });
const summary = async () =>
  (
    await call<FinancialSummaryDto>(
      h,
      operator,
      'GET',
      `/api/admin/billing/summary?workspaceId=${ws}`,
    )
  ).data;
const paymentOf = () => h.prisma.payment.findFirstOrThrow({ where: { workspaceId: ws } });
const available = async () => (await balance(h, ws)).available;

describe('granted credit and expiry', () => {
  it('spends the earliest expiry first and reports promotional usage apart from revenue', async () => {
    await fund(h, ws, 1_000);
    const expiresAt = new Date(NOW.getTime() + 10 * DAY).toISOString();
    const key = id('grant');
    const first = await grant('2', { kind: 'TRIAL', expiresAt, idempotencyKey: key });
    expect(first.status, first.body).toBe(201);
    expect((await grant('2', { kind: 'TRIAL', expiresAt, idempotencyKey: key })).data.id).toBe(
      first.data.id,
    );
    await spend(h, ws, modelId, 300);
    expect(await summary()).toMatchObject({
      deposits: '10.000000000',
      creditGranted: '2.000000000',
      meteredUsage: '3.000000000',
      promoUsage: '2.000000000',
      paidUsage: '1.000000000',
      netServiceRevenue: '1.000000000',
    });
    expect((await grant('1', { expiresAt: '2020-01-01T00:00:00.000Z' })).status).toBe(400);
  });

  it('expires the unreserved remainder by job, and the rest when the hold closes', async () => {
    await fund(h, ws, 100);
    await grant('5', { expiresAt: new Date(NOW.getTime() + DAY).toISOString() });
    const hold = await h.billing.authorize(authorizeInput(ws, modelId, cents(200)));
    h.fakes.now = new Date(NOW.getTime() + DAY);
    await h.runJob(BILLING_JOBS.expireCredit);
    expect(await balance(h, ws)).toEqual({ available: USD, reserved: 2n * USD });
    await h.runJob(BILLING_JOBS.expireCredit);
    expect(await balance(h, ws)).toEqual({ available: USD, reserved: 2n * USD });
    await h.billing.release(hold.reservationId, 'test');
    await h.runJob(BILLING_JOBS.expireCredit);
    expect(await balance(h, ws)).toEqual({ available: USD, reserved: 0n });
    expect(await summary()).toMatchObject({
      creditExpired: '5.000000000',
      netServiceRevenue: '0.000000000',
    });
  });

  it('refuses expired credit even before the job has run', async () => {
    await grant('5', { expiresAt: new Date(NOW.getTime() + DAY).toISOString() });
    h.fakes.now = new Date(NOW.getTime() + DAY);
    await expect(h.billing.authorize(authorizeInput(ws, modelId, cents(1)))).rejects.toMatchObject({
      code: 'INSUFFICIENT_CREDIT',
    });
  });
});

describe('adjustments, refunds and reversals', () => {
  it('adjusts both ways, never below zero, once per key', async () => {
    await fund(h, ws, 1_000);
    const key = id('adjust');
    const body = {
      workspaceId: ws,
      direction: 'DEBIT',
      amount: usd('4'),
      reason: 'duplicate transfer',
    };
    const done = await post('adjustments', { ...body, idempotencyKey: key });
    expect(done.status, done.body).toBe(201);
    expect((await post('adjustments', { ...body, idempotencyKey: key })).data.id).toBe(
      done.data.id,
    );
    expect(await available()).toBe(6n * USD);
    expect(
      (await post('adjustments', { ...body, amount: usd('7'), idempotencyKey: id('adjust') }))
        .status,
    ).toBe(402);
    await post('adjustments', { ...body, direction: 'CREDIT', idempotencyKey: id('adjust') });
    expect(await available()).toBe(10n * USD);
    // The operator's reason is not shown to the customer.
    const own = await call(h, session(ws), 'GET', '/api/billing/transactions');
    expect(own.body).not.toContain('duplicate transfer');
    expect(
      h.fakes.audits.filter((a) => a.workspaceId === ws && a.action === 'credit.adjusted'),
    ).toHaveLength(2);
    expect(
      (await post('adjustments', { ...body, workspaceId: ws, reason: '', idempotencyKey: id('a') }))
        .status,
    ).toBe(400);
  });

  it('refunds the unspent part of a top-up and nothing more', async () => {
    await fund(h, ws, 1_000);
    await spend(h, ws, modelId, 400);
    const payment = await paymentOf();
    const refund = (amount: string, key = id('refund-key')) =>
      call<AdminTransactionDto>(h, operator, 'POST', `/api/admin/payments/${payment.id}/refund`, {
        amount: usd(amount),
        reason: 'customer request',
        idempotencyKey: key,
      });
    expect((await refund('6.01')).code).toBe('NOT_REFUNDABLE');
    const key = id('refund-key');
    const [a, b] = await Promise.all([refund('6', key), refund('6', key)]);
    expect([a.status, b.status], a.body + b.body).toEqual([200, 200]);
    expect(a.data.id).toBe(b.data.id);
    expect(a.data.relatedTransactionId).toBe(payment.ledgerTransactionId);
    expect(await available()).toBe(0n);
    expect(await summary()).toMatchObject({
      deposits: '10.000000000',
      depositRefunds: '6.000000000',
    });
  });

  it('refunds a charge to the kind of credit that paid it, up to the charge', async () => {
    await fund(h, ws, 1_000);
    await grant('1', { expiresAt: new Date(NOW.getTime() + DAY).toISOString() });
    const { usageRecordId } = await spend(h, ws, modelId, 300); // 1 promotional + 2 paid
    const refund = (amount: string) =>
      post(`usage/${usageRecordId}/refund`, {
        amount: usd(amount),
        reason: 'bad answer',
        idempotencyKey: id('refund-key'),
      });
    expect((await refund('3.01')).code).toBe('NOT_REFUNDABLE');
    expect((await refund('1.5')).status).toBe(201);
    expect((await refund('1.5')).status).toBe(201);
    expect((await refund('0.01')).code).toBe('NOT_REFUNDABLE');
    expect(await available()).toBe(11n * USD);
    expect(await summary()).toMatchObject({
      meteredUsage: '3.000000000',
      usageRefunds: '3.000000000',
      netServiceRevenue: '0.000000000',
    });
    const record = await h.prisma.usageRecord.findUniqueOrThrow({ where: { id: usageRecordId } });
    expect(record).toMatchObject({ charged: 3n * USD, refunded: 3n * USD, refundedPaid: 2n * USD });
  });

  it('reverses unspent grants and payments, but not usage or reversals', async () => {
    const { data } = await grant('5');
    await spend(h, ws, modelId, 200);
    const reverse = (transactionId: string) =>
      post('reversals', { transactionId, reason: 'mistake', idempotencyKey: id('reversal') });
    const done = await reverse(data.id);
    expect(done.data.legs[0]?.amount).toBe('3.000000000');
    expect(await available()).toBe(0n);
    expect((await reverse(done.data.id)).code).toBe('NOT_REVERSIBLE');
    expect((await reverse('missing')).status).toBe(404);
  });

  it('rolls a correction back when it cannot be audited', async () => {
    await fund(h, ws, 1_000);
    const payment = await paymentOf();
    h.fakes.auditFails = true;
    try {
      const input = { amount: USD, reason: 'x', idempotencyKey: id('refund-key') };
      await expect(h.corrections.refundPayment(operator, payment.id, input)).rejects.toThrow(
        'audit store',
      );
    } finally {
      h.fakes.auditFails = false;
    }
    expect(await available()).toBe(10n * USD);
  });
});

describe('audit trail', () => {
  it('commits with the change it describes and disappears when that is rolled back', async () => {
    const audit = new AuditService(h.app.get(PrismaService), h.fakes.clock);
    const fake = h.fakes.audit.record;
    let recorded = 0;
    h.fakes.audit.record = async (entry: AuditEntry, options?: AuditWriteOptions) => {
      await audit.record(entry, options);
      recorded += 1;
    };
    const entries = () => h.prisma.auditLogEntry.count({ where: { workspaceId: ws } });
    try {
      // Fails at COMMIT, which is after everything the service does.
      await h.observer.$executeRawUnsafe(`
        CREATE FUNCTION test_fail_commit() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'forced rollback'; END $$`);
      await h.observer.$executeRawUnsafe(`
        CREATE CONSTRAINT TRIGGER test_fail_commit AFTER INSERT ON ledger_transactions
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
        WHEN (NEW.workspace_id = '${ws}') EXECUTE FUNCTION test_fail_commit()`);
      expect((await grant('5')).status).toBe(500);
      expect(recorded).toBe(1);
      expect(await entries()).toBe(0);
      expect(await available()).toBe(0n);
      await h.observer.$executeRaw`DROP FUNCTION test_fail_commit CASCADE`;
      expect((await grant('5')).status).toBe(201);
      expect(await entries()).toBe(1);
      expect(await available()).toBe(5n * USD);
    } finally {
      h.fakes.audit.record = fake;
      await h.observer.$executeRaw`DROP FUNCTION IF EXISTS test_fail_commit CASCADE`;
    }
  });
});

describe('sweeper and reconciliation', () => {
  const hold = async (usdCents: number) => {
    const auth = await h.billing.authorize(authorizeInput(ws, modelId, cents(usdCents)));
    h.fakes.now = new Date(NOW.getTime() + DAY);
    await h.runJob(BILLING_JOBS.sweepReservations);
    await h.runJob(BILLING_JOBS.sweepReservations);
    return auth.reservationId;
  };
  const resolve = (reservationId: string, payload: object) =>
    post<ResolvedDto>(`reconciliation/holds/${reservationId}/resolve`, payload);

  it('registers its jobs with an interval', () => {
    expect(Object.fromEntries(h.fakes.schedules)).toEqual({
      'billing.sweep-reservations': 60,
      'billing.expire-credit': 300,
      'billing.deliver-alerts': 60,
      'billing.subscription-lifecycle': 300,
    });
  });

  it('parks expired holds without freeing them; an operator charges stated usage', async () => {
    await fund(h, ws, 1_000);
    const reservationId = await hold(500);
    expect(await balance(h, ws)).toEqual({ available: 5n * USD, reserved: 5n * USD });
    const queue = await call<{ reservationId: string; reason: string }[]>(
      h,
      operator,
      'GET',
      '/api/admin/billing/reconciliation/holds?limit=100',
    );
    expect(queue.data.find((r) => r.reservationId === reservationId)?.reason).toBe('EXPIRED_HOLD');
    const decision = {
      action: 'settle',
      usage: { ...statedUsage, outputTokens: cents(200) },
      supplierCost: usd('1'),
      reason: 'provider log',
    };
    const done = await resolve(reservationId, decision);
    expect(done.status, done.body).toBe(200);
    expect(done.data).toMatchObject({
      charged: '2.000000000',
      released: '3.000000000',
      reconciliation: 'none',
    });
    expect((await resolve(reservationId, decision)).code).toBe('ALREADY_RESOLVED');
    expect(await balance(h, ws)).toEqual({ available: 8n * USD, reserved: 0n });
  });

  it('gives expired holds of requests that were never sent back, once', async () => {
    await fund(h, ws, 1_000);
    const requestId = id('req');
    h.fakes.undispatched.add(requestId);
    const input = authorizeInput(ws, modelId, cents(300), { requestId });
    const unsent = await h.billing.authorize(input);
    const reservationId = await hold(500);
    expect(await balance(h, ws)).toEqual({ available: 5n * USD, reserved: 5n * USD });
    const rows = await h.prisma.reservation.findMany({ where: { workspaceId: ws } });
    expect(rows.find((r) => r.id === unsent.reservationId)).toMatchObject({
      status: 'RELEASED',
      statusReason: 'UNDISPATCHED',
    });
    expect(rows.find((r) => r.id === reservationId)).toMatchObject({
      status: 'RECONCILE',
      statusReason: 'EXPIRED_HOLD',
    });
  });

  it('releases a parked hold, and accepts the real settlement if it arrives first', async () => {
    await fund(h, ws, 1_000);
    const released = await hold(500);
    await resolve(released, { action: 'release', supplierCost: null, reason: 'never sent' });
    expect(await balance(h, ws)).toEqual({ available: 10n * USD, reserved: 0n });
    h.fakes.now = NOW;
    const late = await hold(500);
    await h.billing.settle({
      reservationId: late,
      usage: providerUsage({ outputTokens: cents(100) }),
      outcome: 'completed',
      attempts: [attempt()],
    });
    expect(await balance(h, ws)).toEqual({ available: 9n * USD, reserved: 0n });
    expect(
      (await resolve(late, { action: 'release', supplierCost: null, reason: 'x x' })).code,
    ).toBe('ALREADY_RESOLVED');
  });

  it('resolves an unknown supplier cost and excludes write-offs from revenue', async () => {
    await fund(h, ws, 100);
    const auth = await h.billing.authorize(authorizeInput(ws, modelId, cents(100)));
    const settled = await h.billing.settle({
      reservationId: auth.reservationId,
      usage: providerUsage({ outputTokens: cents(150) }),
      outcome: 'completed',
      attempts: [attempt({ landedUnitCosts: null })],
    });
    expect(settled).toMatchObject({ charged: USD, reconciliation: 'pending' });
    expect(await summary()).toMatchObject({
      meteredUsage: '1.000000000',
      writtenOff: '0.500000000',
      netServiceRevenue: '1.000000000',
      pendingCostRecords: 1,
    });
    const url = `reconciliation/usage/${settled.usageRecordId}/resolve`;
    const body = { supplierCost: usd('0.4'), collectUncharged: false, reason: 'supplier invoice' };
    const done = await post<ResolvedDto>(url, body);
    expect(done.status, done.body).toBe(200);
    expect((await post(url, body)).code).toBe('ALREADY_RESOLVED');
    expect(await summary()).toMatchObject({
      supplierCost: '0.400000000',
      grossProfit: '0.600000000',
      grossMarginBps: 6_000,
      pendingCostRecords: 0,
    });
  });
});

const statedUsage = {
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  images: 0,
  audioSeconds: 0,
  videoSeconds: 0,
  requests: 1,
};
