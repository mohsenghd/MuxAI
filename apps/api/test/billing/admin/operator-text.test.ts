// Words of an operator stay for ever in the ledger and the audit log: no key may be among them.
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  call,
  expectReconciled,
  fund,
  id,
  operator,
  pricedModel,
  session,
  startHarness,
  type Harness,
} from '../harness.ts';

const ADMIN = '/api/admin/billing';
const KEY = 'syn_somebody_0123456789abcdef0123456789abcdef';
let h: Harness;
let ws: string;
let modelId: string;
beforeAll(async () => {
  h = await startHarness();
  modelId = await pricedModel(h);
  ws = id('ws');
  await fund(h, ws, 1_000);
});
afterAll(async () => {
  await expectReconciled(h);
  await h.close();
});

it('refuses a key in every free text, naming the field and never the text', async () => {
  const base = { amount: '1', reason: KEY, idempotencyKey: id('key') };
  const payment = await h.payments.create(session(ws), {
    purpose: 'TOPUP',
    amountToman: '1000000',
  });
  const prices = { input: '1', cachedInput: '1', cacheWrite: '1', output: '1' };
  const list = { scope: 'PUBLIC', modelId };
  const requests: [method: 'POST' | 'PATCH' | 'PUT', path: string, body: object, field: string][] =
    [
      ['POST', `/api/admin/payments/${payment.id}/reject`, { reason: KEY }, 'reason'],
      ['POST', `/api/admin/payments/${payment.id}/refund`, base, 'reason'],
      [
        'POST',
        `${ADMIN}/grants`,
        { ...base, workspaceId: ws, kind: 'PROMO', expiresAt: null, note: KEY },
        'note',
      ],
      ['POST', `${ADMIN}/adjustments`, { ...base, workspaceId: ws, direction: 'CREDIT' }, 'reason'],
      ['POST', `${ADMIN}/reversals`, { ...base, transactionId: 'x' }, 'reason'],
      ['POST', `${ADMIN}/usage/x/refund`, base, 'reason'],
      [
        'POST',
        `${ADMIN}/reconciliation/holds/x/resolve`,
        { action: 'release', supplierCost: null, reason: KEY },
        'reason',
      ],
      ['PATCH', `${ADMIN}/settings`, { payee: { bankName: KEY } }, 'payee.bankName'],
      ['PATCH', `${ADMIN}/settings`, { seller: { address: KEY } }, 'seller.address'],
      ['POST', '/api/admin/pricing', { ...list, prices, note: KEY }, 'note'],
      ['POST', '/api/admin/pricing/withdraw', { ...list, note: KEY }, 'note'],
      ['POST', '/api/admin/subscriptions/x/cancel', { reason: KEY }, 'reason'],
    ];
  const before = [
    await h.prisma.ledgerTransaction.count(),
    await h.prisma.priceVersion.count(),
    h.fakes.audits.length,
  ];
  for (const [method, path, body, field] of requests) {
    const response = await call(h, operator, method, path, body);
    expect([response.status, response.code], path).toEqual([400, 'SECRET_NOT_ALLOWED']);
    expect(response.body, path).toContain(`"${field}"`);
    expect(response.body, path).not.toContain('0123456789abcdef');
  }
  expect([
    await h.prisma.ledgerTransaction.count(),
    await h.prisma.priceVersion.count(),
    h.fakes.audits.length,
  ]).toEqual(before);
});

it('accepts account numbers and payment references', async () => {
  for (const reason of [
    'IR22 0000 0000 0000 0000 0000 01',
    'IR220000000000000000000001',
    '0000-1111-2222-3333',
    '0000111122223333',
    'TRX 140309281234567890',
    'SWIFT ABCDIRTHXXX, invoice INV-2026-000123',
    'b279ae4b-c019-4d8a-acf2-cf9af93d51f4',
    'واریز کارت به کارت، شماره پیگیری 123456789012',
  ]) {
    const { status, body } = await call(h, operator, 'POST', `${ADMIN}/adjustments`, {
      workspaceId: ws,
      direction: 'CREDIT',
      amount: '0.01',
      reason,
      idempotencyKey: id('key'),
    });
    expect(status, `${reason}: ${body}`).toBe(201);
  }
});
