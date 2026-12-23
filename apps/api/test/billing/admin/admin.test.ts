// Operator settings, pricing scopes, invoices, proof of payment and who may call what.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  AdminPriceDto,
  BillingSettingsDto,
  InvoiceDto,
  LedgerCheckDto,
  PaymentDetailsDto,
} from '@muxai/contracts';
import {
  call,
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
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.settings.update(null, { ...EMPTY, taxBps: 0 });
  await expectReconciled(h);
  await h.close();
});

const EMPTY = {
  sellerLegalName: null,
  sellerAddress: null,
  sellerTaxId: null,
  payeeBankName: null,
  payeeAccountHolder: null,
  payeeAccountNumber: null,
  payeeIban: null,
};
/** Checksum-valid example with an all-zero account; belongs to nobody. */
const IBAN = 'IR220000000000000000000001';
const settingsUrl = '/api/admin/billing/settings';
const patch = (body: object) => call<BillingSettingsDto>(h, operator, 'PATCH', settingsUrl, body);
const topup = async (ws: string) =>
  (
    await call<PaymentDetailsDto>(h, session(ws), 'POST', '/api/billing/payments', {
      amountToman: '3000000',
    })
  ).data;

describe('seller and payee details', () => {
  it('shows null until configured, then where to pay, and freezes the details on submission', async () => {
    await h.settings.update(null, EMPTY);
    const ws = id('ws');
    const payment = await topup(ws);
    expect(payment.seller).toEqual({ legalName: null, address: null, taxId: null });
    expect(payment.payee).toEqual({
      bankName: null,
      accountHolder: null,
      accountNumber: null,
      iban: null,
    });

    const persianIban = IBAN.replace(/\d/g, (d) =>
      String.fromCharCode(0x06f0 + d.charCodeAt(0) - 48),
    );
    const updated = await patch({
      seller: { legalName: 'Example Seller (test)', address: 'Test street 1' },
      payee: {
        bankName: 'Test Bank',
        accountNumber: '0100-200 300',
        iban: `${persianIban.slice(0, 6)} ${persianIban.slice(6)}`,
      },
    });
    expect(updated.status, updated.body).toBe(200);
    expect(updated.data).toMatchObject({
      seller: { legalName: 'Example Seller (test)', taxId: null },
      payee: {
        bankName: 'Test Bank',
        accountHolder: null,
        accountNumber: '0100200300',
        iban: IBAN,
      },
    });
    const audit = h.fakes.audits.at(-1);
    expect(audit).toMatchObject({
      action: 'billing.settings_updated',
      metadata: { changes: { payeeIban: { from: null, to: IBAN } } },
    });

    const url = `/api/billing/payments/${payment.id}`;
    const shown = await call<PaymentDetailsDto>(h, session(ws), 'GET', url);
    expect(shown.data.payee.iban).toBe(IBAN);
    await h.payments.submit(session(ws), payment.id, id('ref'));
    await patch({ payee: { bankName: 'Another Bank', iban: null } });
    const invoice = await call<InvoiceDto>(h, session(ws), 'GET', `${url}/invoice`);
    expect(invoice.data).toMatchObject({
      kind: 'PRO_FORMA',
      seller: { legalName: 'Example Seller (test)' },
      payee: { bankName: 'Test Bank', iban: IBAN },
      line: { purpose: 'TOPUP', planName: null },
    });
    expect((await topup(ws)).payee).toMatchObject({ bankName: 'Another Bank', iban: null });
    await expect(
      h.prisma.$executeRaw`UPDATE payments SET invoice_parties = '{}' WHERE id = ${payment.id}`,
    ).rejects.toThrow(/immutable/);
  });

  it('validates the values and is for operators only', async () => {
    for (const payee of [
      { iban: 'IR220000000000000000000002' },
      { iban: 'IR27' },
      { accountNumber: 'x' },
    ]) {
      expect((await patch({ payee })).status).toBe(400);
    }
    expect((await patch({ seller: { legalName: '' } })).status).toBe(400);
    expect((await patch({ taxBps: 10_001 })).status).toBe(400);
    const admin = session(id('ws'));
    expect((await call(h, admin, 'PATCH', settingsUrl, { payee: {} })).status).toBe(403);
    expect((await call(h, admin, 'GET', settingsUrl)).status).toBe(403);
  });
});

describe('proof of payment', () => {
  const upload = (ws: string, paymentId: string, body: Buffer, name = 'receipt.pdf') => {
    const boundary = 'test-boundary';
    return h.app.inject({
      method: 'POST',
      url: `/api/billing/payments/${paymentId}/proof`,
      headers: {
        'x-test-principal': JSON.stringify(session(ws)),
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      payload: Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: text/html\r\n\r\n`,
        ),
        body,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]),
    });
  };
  const PDF = Buffer.from('%PDF-1.7\nproof one\n%%EOF');

  it('stores, replaces and serves the file to its workspace and the operator only', async () => {
    const ws = id('ws');
    const payment = await topup(ws);
    const first = await upload(ws, payment.id, PDF, 'رسید.pdf');
    expect(first.statusCode, first.body).toBe(200);
    const second = Buffer.from('%PDF-1.7\nproof two\n%%EOF');
    expect((await upload(ws, payment.id, second)).statusCode).toBe(200);
    const url = `/payments/${payment.id}/proof`;
    const mine = await call(h, session(ws), 'GET', `/api/billing${url}`);
    expect(mine).toMatchObject({ status: 200, body: second.toString() });
    expect((await call(h, operator, 'GET', `/api/admin${url}`)).body).toBe(second.toString());
    expect((await call(h, session(id('ws')), 'GET', `/api/billing${url}`)).status).toBe(404);
    expect((await upload(id('ws'), payment.id, PDF)).statusCode).toBe(404);

    await h.payments.submit(session(ws), payment.id, id('ref'));
    await h.payments.approve(operator, payment.id);
    expect((await upload(ws, payment.id, PDF)).statusCode).toBe(409);
  });

  it('judges the content, not the declared type, and limits the size', async () => {
    const ws = id('ws');
    const { id: paymentId } = await topup(ws);
    const html = await upload(ws, paymentId, Buffer.from('<script>alert(1)</script>'));
    expect(html.statusCode).toBe(400);
    const big = Buffer.concat([PDF, Buffer.alloc(5 * 1024 * 1024)]);
    expect((await upload(ws, paymentId, big)).statusCode).toBe(413);
    expect((await h.payments.get(session(ws), paymentId)).hasProof).toBe(false);
  });
});

describe('price lists', () => {
  const prices = (amount: string) => {
    const price = usd(amount);
    return { input: price, cachedInput: price, cacheWrite: price, output: price };
  };
  const publish = (body: object) =>
    call<AdminPriceDto>(h, operator, 'POST', '/api/admin/pricing', body);

  it('resolves workspace price, then reseller price, then public price', async () => {
    const modelId = await pricedModel(h);
    const reseller = id('reseller');
    const [negotiated, customer, stranger] = [id('ws'), id('ws'), id('ws')];
    h.fakes.resellers.add(reseller);
    h.fakes.resellerOf.set(customer, reseller).set(negotiated, reseller);
    for (const ws of [negotiated, customer, stranger, reseller]) await fund(h, ws, 1_000);
    const listed = await publish({
      scope: 'RESELLER',
      workspaceId: reseller,
      modelId,
      prices: prices('0.8'),
    });
    expect(listed.status, listed.body).toBe(201);
    await publish({ scope: 'WORKSPACE', workspaceId: negotiated, modelId, prices: prices('0.5') });

    const charge = async (ws: string) => (await spend(h, ws, modelId, 100)).charged;
    expect(await charge(stranger)).toBe(USD);
    expect(await charge(customer)).toBe((8n * USD) / 10n);
    expect(await charge(reseller)).toBe((8n * USD) / 10n);
    expect(await charge(negotiated)).toBe(USD / 2n);

    await call(h, operator, 'POST', '/api/admin/pricing/withdraw', {
      scope: 'WORKSPACE',
      workspaceId: negotiated,
      modelId,
    });
    expect(await charge(negotiated)).toBe((8n * USD) / 10n);
  });

  it('keeps history, margins and future prices, and shows none of it to customers', async () => {
    const modelId = await pricedModel(h);
    const margin = await call<AdminPriceDto>(
      h,
      operator,
      'PUT',
      `/api/admin/pricing/models/${modelId}/margin`,
      {
        targetMarginBps: 5_500,
      },
    );
    expect(margin.data).toMatchObject({ targetMarginBps: 5_500, effectiveMarginBps: 5_500 });
    await publish({
      scope: 'PUBLIC',
      modelId,
      prices: prices('9'),
      effectiveAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const current = await call<AdminPriceDto[]>(h, operator, 'GET', '/api/admin/pricing/current');
    expect(current.data.find((p) => p.modelId === modelId)?.prices.input).toBe('1.000000000');
    const history = await call<AdminPriceDto[]>(
      h,
      operator,
      'GET',
      `/api/admin/pricing/history?modelId=${modelId}`,
    );
    expect(history.data).toHaveLength(3);
    const ws = id('ws');
    await fund(h, ws, 1_000);
    await spend(h, ws, modelId, 100);
    for (const path of ['usage', 'overview', 'transactions', 'payments', 'lots', 'wallet']) {
      const { status, body } = await call(h, session(ws), 'GET', `/api/billing/${path}`);
      expect(status, path).toBe(200);
      expect(body).not.toMatch(/margin|supplier|profit|platform:|PROMO_FUNDING|REVENUE_/i);
    }
  });

  it('requires a workspace for scoped lists', async () => {
    const body = { scope: 'RESELLER', modelId: 'm', prices: prices('1') };
    expect((await publish(body)).status).toBe(400);
  });
});

describe('access', () => {
  const ADMIN_ROUTES = [
    ['GET', '/api/admin/billing/summary'],
    ['GET', '/api/admin/billing/reconciliation'],
    ['GET', '/api/admin/billing/reconciliation/holds'],
    ['GET', '/api/admin/billing/reconciliation/usage'],
    ['GET', '/api/admin/billing/transactions'],
    ['GET', '/api/admin/billing/closed-wallets'],
    ['GET', '/api/admin/billing/report?groupBy=day'],
    ['GET', '/api/admin/pricing/volume-discounts'],
    ['GET', '/api/admin/billing/wallets/ws_1'],
    ['GET', '/api/admin/plans'],
    ['GET', '/api/admin/subscriptions'],
    ['GET', '/api/admin/pricing/current'],
    ['GET', '/api/admin/pricing/history'],
    ['GET', '/api/admin/payments'],
    ['POST', '/api/admin/billing/grants'],
    ['POST', '/api/admin/billing/adjustments'],
    ['POST', '/api/admin/billing/reversals'],
    ['POST', '/api/admin/billing/usage/u/refund'],
    ['POST', '/api/admin/payments/p/refund'],
    ['POST', '/api/admin/pricing'],
    ['POST', '/api/admin/plans'],
  ] as const;

  it.each(ADMIN_ROUTES)('%s %s is refused to a workspace admin', async (method, url) => {
    expect(
      (await call(h, session(id('ws')), method, url, method === 'POST' ? {} : undefined)).status,
    ).toBe(403);
  });

  it('serves every operator read without a workspace', async () => {
    const homeless = { ...operator, workspaceId: '' };
    for (const [method, url] of ADMIN_ROUTES) {
      if (method === 'GET') expect((await call(h, homeless, 'GET', url)).status, url).toBe(200);
    }
    const check = await call<LedgerCheckDto>(
      h,
      homeless,
      'GET',
      '/api/admin/billing/reconciliation',
    );
    expect(check.data).toMatchObject({ ok: true, differences: [] });
  });

  it('refuses members everything about workspace money', async () => {
    const member = session(id('ws'), { role: 'MEMBER' });
    for (const url of ['wallet', 'payments', 'transactions', 'lots', 'budgets']) {
      expect((await call(h, member, 'GET', `/api/billing/${url}`)).status, url).toBe(403);
    }
    expect((await call(h, member, 'GET', '/api/subscriptions')).status).toBe(403);
    expect((await call(h, session(id('ws')), 'GET', '/api/reseller/credit')).status).toBe(403);
  });
});
