// Acceptance test C — wallet funding — and the manual payment workflow over HTTP.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { adminPaymentDtoSchema, paymentDtoSchema, type SessionPrincipal } from '@muxai/contracts';
import {
  balance,
  expectReconciled,
  id,
  legs,
  operator,
  session,
  startHarness,
  waitForBlockedBackends,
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
beforeEach(async () => {
  h.fakes.auditFails = false;
  h.fakes.notificationFails = false;
  await h.settings.update(null, { tomanPerUsd: 300_000n, taxBps: 0 });
});

function call(
  principal: SessionPrincipal | null,
  method: 'GET' | 'POST',
  url: string,
  payload?: object,
) {
  return h.app.inject({
    method,
    url,
    ...(payload ? { payload } : {}),
    headers: principal ? { 'x-test-principal': JSON.stringify(principal) } : {},
  });
}

async function submitted(ws: string, amountToman = '3000000'): Promise<string> {
  const customer = session(ws);
  const created = await h.payments.create(customer, { purpose: 'TOPUP', amountToman });
  await h.payments.submit(customer, created.id, id('ref'));
  return created.id;
}

const creditLegs = (ws: string, amount: bigint) => [
  { type: 'PAYMENT', legs: [['platform:EXTERNAL_PAYMENTS', `wallet:${ws}:available`, amount]] },
];

describe('Test C — wallet funding', () => {
  it('3,000,000 TOMAN at 300,000 credits exactly $10.00', async () => {
    const ws = id('ws');
    const paymentId = await submitted(ws);
    const result = await h.payments.approve(operator, paymentId);
    expect(result).toMatchObject({
      status: 'APPROVED',
      creditUsd: '10.000000000',
      tomanPerUsd: '300000',
    });
    expect(await balance(h, ws)).toEqual({ available: 10_000_000_000n, reserved: 0n });
    expect(await legs(h, { idempotencyKey: `payment:${paymentId}` })).toEqual(
      creditLegs(ws, 10_000_000_000n),
    );
    const transaction = await h.prisma.ledgerTransaction.findUniqueOrThrow({
      where: { idempotencyKey: `payment:${paymentId}` },
    });
    expect(transaction).toMatchObject({
      id: result.ledgerTransactionId,
      originalAmount: 3_000_000n,
      originalCurrency: 'TOMAN',
      tomanPerUsd: 300_000n,
      actorUserId: 'operator',
    });
    expect(await h.prisma.creditLot.findMany({ where: { workspaceId: ws } })).toMatchObject([
      { kind: 'PAID', originalAmount: 10_000_000_000n, remaining: 10_000_000_000n },
    ]);
  });

  it('two approvals held at the same lock produce one credit', async () => {
    const ws = id('ws');
    const paymentId = await submitted(ws);
    let approvals: Promise<unknown[]> | undefined;
    await h.observer.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM payments WHERE id = ${paymentId} FOR UPDATE`;
        approvals = Promise.all([
          h.payments.approve(operator, paymentId),
          h.payments.approve(operator, paymentId),
        ]);
        await waitForBlockedBackends(h, 2);
      },
      { timeout: 15_000 },
    );
    const results = await approvals;
    expect(results).toHaveLength(2);
    expect(results?.[0]).toEqual(results?.[1]);
    expect(await balance(h, ws)).toEqual({ available: 10_000_000_000n, reserved: 0n });
    expect(await legs(h, { idempotencyKey: `payment:${paymentId}` })).toEqual(
      creditLegs(ws, 10_000_000_000n),
    );
    expect(await h.prisma.creditLot.count({ where: { workspaceId: ws } })).toBe(1);
    expect(
      h.fakes.audits.filter((a) => a.action === 'payment.approved' && a.targetId === paymentId),
    ).toHaveLength(1);
    expect(h.fakes.notifications.filter((n) => n.workspaceId === ws)).toHaveLength(1);
  });

  it('concurrent HTTP approvals, 20 rounds of 4', async () => {
    for (let round = 0; round < 20; round += 1) {
      const ws = id('ws');
      const paymentId = await submitted(ws);
      const responses = await Promise.all(
        Array.from({ length: 4 }, () =>
          call(operator, 'POST', `/api/admin/payments/${paymentId}/approve`),
        ),
      );
      expect(responses.map((r) => r.statusCode)).toEqual([200, 200, 200, 200]);
      expect(await balance(h, ws)).toEqual({ available: 10_000_000_000n, reserved: 0n });
      expect(await h.prisma.ledgerTransaction.count({ where: { workspaceId: ws } })).toBe(1);
    }
  });

  it('approve racing reject has exactly one outcome', async () => {
    for (let round = 0; round < 20; round += 1) {
      const ws = id('ws');
      const paymentId = await submitted(ws);
      const outcomes = await Promise.allSettled([
        h.payments.approve(operator, paymentId),
        h.payments.reject(operator, paymentId, 'not received'),
      ]);
      expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
      const { status } = await h.prisma.payment.findUniqueOrThrow({ where: { id: paymentId } });
      expect((await balance(h, ws)).available).toBe(status === 'APPROVED' ? 10_000_000_000n : 0n);
    }
  });
});

describe('manual payment workflow', () => {
  it('runs request, submit, approve over HTTP with tax as presentation only', async () => {
    await h.settings.update(null, { taxBps: 1000 });
    const ws = id('ws');
    const customer = session(ws);
    const created = await call(customer, 'POST', '/api/billing/payments', {
      amountToman: '3000000',
    });
    expect(created.statusCode).toBe(201);
    const payment = paymentDtoSchema.parse(created.json().data);
    expect(payment).toMatchObject({
      status: 'REQUESTED',
      amountToman: '3000000',
      taxBps: 1000,
      taxToman: '300000',
      totalToman: '3300000',
      creditUsd: '10.000000000',
    });
    expect(payment.invoiceNumber).toMatch(/^MUX-\d{4}-\d{6,}$/);

    const early = await call(operator, 'POST', `/api/admin/payments/${payment.id}/approve`);
    expect(early.statusCode).toBe(409);

    const submit = await call(customer, 'POST', `/api/billing/payments/${payment.id}/submit`, {
      bankReference: ' ۱۲۳۴-۵۶ ',
    });
    expect(submit.json().data).toMatchObject({ status: 'SUBMITTED', bankReference: '123456' });

    // Changing the rate afterwards must not touch this payment.
    await h.settings.update(null, { tomanPerUsd: 600_000n });
    const queue = await call(operator, 'GET', '/api/admin/payments?status=SUBMITTED&limit=100');
    expect(queue.json().data.map((p: { id: string }) => p.id)).toContain(payment.id);

    const approved = await call(operator, 'POST', `/api/admin/payments/${payment.id}/approve`);
    expect(approved.statusCode).toBe(200);
    expect(adminPaymentDtoSchema.parse(approved.json().data)).toMatchObject({
      status: 'APPROVED',
      tomanPerUsd: '300000',
      creditUsd: '10.000000000',
      workspaceName: `Workspace ${ws}`,
      requestedByEmail: `user_${ws}@example.test`,
      decidedByEmail: 'operator@example.test',
    });
    expect((await call(customer, 'GET', '/api/billing/wallet')).json()).toEqual({
      data: { available: '10.000000000', reserved: '0.000000000', tomanPerUsd: '600000' },
    });
    const transactions = await call(customer, 'GET', '/api/billing/transactions');
    expect(transactions.json()).toMatchObject({
      data: [
        {
          type: 'PAYMENT',
          availableDelta: '10.000000000',
          reservedDelta: '0.000000000',
          externalReference: '123456',
          original: { amount: '3000000', currency: 'TOMAN', tomanPerUsd: '300000' },
        },
      ],
      nextCursor: null,
    });
    expect(h.fakes.events).toContainEqual({
      type: 'payment.approved',
      workspaceId: ws,
      paymentId: payment.id,
    });
  });

  it('accepts a bank reference once per workspace and warns the operator across workspaces', async () => {
    const [wsA, wsB] = [id('ws'), id('ws')];
    const reference = id('REF');
    const request = async (ws: string) =>
      (await h.payments.create(session(ws), { purpose: 'TOPUP', amountToman: '300000' })).id;
    const first = await request(wsA);
    await h.payments.submit(session(wsA), first, reference);
    // Repeating the same submission is harmless; a different reference is not accepted.
    await h.payments.submit(session(wsA), first, reference.toLowerCase());
    await expect(h.payments.submit(session(wsA), first, id('other'))).rejects.toMatchObject({
      code: 'PAYMENT_ALREADY_SUBMITTED',
    });
    await expect(
      h.payments.submit(session(wsA), await request(wsA), reference),
    ).rejects.toMatchObject({
      status: 409,
      code: 'BANK_REFERENCE_ALREADY_USED',
    });
    const other = await request(wsB);
    await h.payments.submit(session(wsB), other, reference);
    const rejected = await h.payments.reject(operator, other, 'duplicate');
    expect(rejected).toMatchObject({
      status: 'REJECTED',
      rejectionReason: 'duplicate',
      referenceUsedElsewhere: true,
    });
    await expect(h.payments.approve(operator, other)).rejects.toMatchObject({ status: 409 });
    expect((await balance(h, wsB)).available).toBe(0n);
  });

  it('rejects invalid amounts', async () => {
    for (const amountToman of ['0', '-5', '1.5', 'abc', '', '1000000000001', '9'.repeat(400), 5]) {
      const res = await call(session(id('ws')), 'POST', '/api/billing/payments', { amountToman });
      expect(res.statusCode, String(amountToman)).toBe(400);
    }
  });

  it('rolls the credit back when the audit entry cannot be written', async () => {
    const ws = id('ws');
    const paymentId = await submitted(ws);
    h.fakes.auditFails = true;
    await expect(h.payments.approve(operator, paymentId)).rejects.toThrow('audit store is down');
    expect(await balance(h, ws)).toEqual({ available: 0n, reserved: 0n });
    expect((await h.prisma.payment.findUniqueOrThrow({ where: { id: paymentId } })).status).toBe(
      'SUBMITTED',
    );
    h.fakes.auditFails = false;
    await h.payments.approve(operator, paymentId);
    expect((await balance(h, ws)).available).toBe(10_000_000_000n);
  });

  it('keeps the credit when only the notification fails', async () => {
    const ws = id('ws');
    const paymentId = await submitted(ws);
    h.fakes.notificationFails = true;
    expect((await h.payments.approve(operator, paymentId)).status).toBe('APPROVED');
    expect((await balance(h, ws)).available).toBe(10_000_000_000n);
  });
});

describe('access', () => {
  it('isolates workspaces and roles', async () => {
    const [wsA, wsB] = [id('ws'), id('ws')];
    const paymentId = await submitted(wsA);
    await h.payments.approve(operator, paymentId);
    const outsider = session(wsB);
    expect((await call(outsider, 'GET', `/api/billing/payments/${paymentId}`)).statusCode).toBe(
      404,
    );
    expect(
      (
        await call(outsider, 'POST', `/api/billing/payments/${paymentId}/submit`, {
          bankReference: 'abc123',
        })
      ).statusCode,
    ).toBe(404);
    for (const list of ['payments', 'transactions', 'usage']) {
      expect((await call(outsider, 'GET', `/api/billing/${list}`)).json()).toEqual({
        data: [],
        nextCursor: null,
      });
    }
    expect((await call(outsider, 'GET', '/api/billing/wallet')).json().data.available).toBe(
      '0.000000000',
    );

    // Workspace admins are not operators, and members do not see payments or transactions.
    for (const [method, url] of [
      ['GET', '/api/admin/payments'],
      ['POST', `/api/admin/payments/${paymentId}/approve`],
      ['POST', `/api/admin/payments/${paymentId}/reject`],
    ] as const) {
      expect(
        (await call(session(wsA), method, url, method === 'POST' ? { reason: 'x' } : undefined))
          .statusCode,
      ).toBe(403);
    }
    const member = session(wsA, { role: 'MEMBER' });
    expect((await call(member, 'GET', '/api/billing/payments')).statusCode).toBe(403);
    expect(
      (await call(member, 'POST', '/api/billing/payments', { amountToman: '1000' })).statusCode,
    ).toBe(403);
    expect((await call(member, 'GET', '/api/billing/transactions')).statusCode).toBe(403);
    expect((await call(null, 'GET', '/api/billing/wallet')).statusCode).toBe(401);
  });

  it('paginates without gaps or repeats', async () => {
    const ws = id('ws');
    h.fakes.now = new Date('2026-05-05T05:05:05.555Z'); // equal timestamps exercise the ID tie-break
    const created: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      created.push(
        (await h.payments.create(session(ws), { purpose: 'TOPUP', amountToman: '1000' })).id,
      );
    }
    h.fakes.now = null;
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const url: string = `/api/billing/payments?limit=2${cursor ? `&cursor=${cursor}` : ''}`;
      const page = (await call(session(ws), 'GET', url)).json() as {
        data: { id: string }[];
        nextCursor: string | null;
      };
      seen.push(...page.data.map((p) => p.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(5);
    expect(new Set(seen)).toEqual(new Set(created));
    expect(
      (await call(session(ws), 'GET', '/api/billing/payments?cursor=garbage')).statusCode,
    ).toBe(400);
  });
});
