// CSV exports: content, spreadsheet safety and who may export what.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { SessionPrincipal } from '@muxai/contracts';
import { csvCell } from '../../../src/domains/billing/exports/csv.ts';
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
  type Harness,
} from '../harness.ts';

let h: Harness;
let modelId: string;
let ws: string;

beforeAll(async () => {
  h = await startHarness();
  modelId = await pricedModel(h);
});
beforeEach(() => {
  ws = id('ws');
});
afterAll(async () => {
  await expectReconciled(h);
  await h.close();
});

/** A small RFC 4180 reader, independent of the writer. */
function parse(body: string): Record<string, string>[] {
  expect(body.startsWith('\uFEFF')).toBe(true);
  const rows: string[][] = [[]];
  let cell = '';
  let quoted = false;
  const text = body.slice(1);
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i] ?? '';
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ',' || c === '\n') {
      rows.at(-1)?.push(cell);
      cell = '';
      if (c === '\n') rows.push([]);
    } else if (c !== '\r') cell += c;
  }
  rows.pop();
  const [header = [], ...data] = rows;
  return data.map((row) => {
    expect(row).toHaveLength(header.length);
    return Object.fromEntries(header.map((name, i) => [name, row[i] ?? '']));
  });
}
async function download(principal: SessionPrincipal, url: string) {
  const { status, body } = await call(h, principal, 'GET', url);
  expect(status, body).toBe(200);
  return parse(body);
}

describe('cells', () => {
  it.each([
    ['=1+1', "'=1+1"],
    ['+1', "'+1"],
    ['-1', "'-1"],
    ['@SUM(A1)', "'@SUM(A1)"],
    [' =1', "' =1"],
    ['\t=1', "'\t=1"],
    ['=HYPERLINK("x","y")', `"'=HYPERLINK(""x"",""y"")"`],
    ['a,b', '"a,b"'],
    ['a\nb', '"a\nb"'],
    ['رسید', 'رسید'],
  ])('%j becomes %j', (value, expected) => {
    expect(csvCell(value, true)).toBe(expected);
  });

  it('writes own amounts as numbers', () => {
    expect(csvCell('-1.000000000', false)).toBe('-1.000000000');
    expect(csvCell(null, false)).toBe('');
  });
});

describe('exports', () => {
  it('carry the money of the workspace as exact decimals and neutralize formulas', async () => {
    const customer = session(ws);
    const payment = await h.payments.create(customer, { purpose: 'TOPUP', amountToman: '3000000' });
    await h.payments.submit(customer, payment.id, id('ref'));
    // Whatever the reference parser accepts today, a stored formula must not reach a sheet.
    await h.prisma.payment.update({
      where: { id: payment.id },
      data: { proofFileName: 'x', rejectionReason: `=cmd|'/c calc'!A1` },
    });
    await h.payments.approve(operator, payment.id);
    await spend(h, ws, modelId, 123);
    const [paid] = await download(customer, '/api/billing/exports/payments');
    expect(paid).toMatchObject({
      status: 'APPROVED',
      amount_toman: '3000000',
      wallet_credit_usd: '10.000000000',
      rejection_reason: `'=cmd|'/c calc'!A1`,
    });
    const usage = await download(customer, '/api/billing/exports/usage');
    expect(usage).toMatchObject([
      { model: modelId, charged_usd: '1.230000000', api_key_id: `key_${ws}`, outcome: 'completed' },
    ]);
    expect(Object.keys(usage[0] ?? {}).join()).not.toMatch(/supplier|written|workspace/);
    const transactions = await download(customer, '/api/billing/exports/transactions');
    const total = transactions.reduce(
      (sum, row) =>
        sum +
        BigInt((row.available_change_usd ?? '').replace('.', '')) +
        BigInt((row.reserved_change_usd ?? '').replace('.', '')),
      0n,
    );
    expect(total).toBe(8_770_000_000n);
    const audits = h.fakes.audits.filter((a) => a.action === 'billing.exported');
    expect(audits.map((a) => a.workspaceId)).toEqual([ws, ws, ws]);
  });

  it('stream every row across batches, once, and honour the range', async () => {
    await fund(h, ws, 100);
    await spend(h, ws, modelId, 1);
    const row = await h.prisma.usageRecord.findFirstOrThrow({ where: { workspaceId: ws } });
    const { reconciliationReasons, ...rest } = row;
    const start = Date.parse('2020-01-01T00:00:00.000Z');
    // Rows without money that share timestamps in groups of seven.
    const bulk = Array.from({ length: 1_203 }, (_, i) => ({
      ...rest,
      reconciliationReasons,
      id: randomUUID(),
      requestId: `bulk_${randomUUID()}`,
      reservationId: `bulk_${randomUUID()}`,
      charged: 0n,
      chargedPaid: 0n,
      supplierCost: 0n,
      createdAt: new Date(start + Math.floor(i / 7) * 1_000),
    }));
    const model = await h.prisma.reservation.findUniqueOrThrow({
      where: { id: row.reservationId },
    });
    const { estimate, ...closed } = model;
    const reservations = bulk.map(({ reservationId, requestId, createdAt }) => ({
      ...closed,
      estimate: estimate as object,
      id: reservationId,
      requestId,
      createdAt,
      charged: 0n,
      released: model.amount,
    }));
    // Written past the triggers: these requests never moved money.
    await h.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
      // In parts: Prisma sends the statements of a large createMany at once on the one connection.
      for (let from = 0; from < bulk.length; from += 200) {
        await tx.reservation.createMany({ data: reservations.slice(from, from + 200) });
        await tx.usageRecord.createMany({ data: bulk.slice(from, from + 200) });
      }
    });
    try {
      const all = await download(session(ws), '/api/billing/exports/usage');
      expect(all).toHaveLength(1_204);
      expect(new Set(all.map((r) => r.request_id)).size).toBe(1_204);
      const ranged = await download(
        session(ws),
        '/api/billing/exports/usage?from=2020-01-01T00:00:00.000Z&to=2020-01-01T00:00:10.000Z',
      );
      expect(ranged).toHaveLength(70);
    } finally {
      await h.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
        await tx.usageRecord.deleteMany({
          where: { workspaceId: ws, requestId: { startsWith: 'bulk_' } },
        });
        await tx.reservation.deleteMany({
          where: { workspaceId: ws, requestId: { startsWith: 'bulk_' } },
        });
      });
    }
  });

  it('are isolated between workspaces, members, resellers and operators', async () => {
    const [other, reseller, customer] = [id('ws'), id('reseller'), id('customer')];
    h.fakes.resellers.add(reseller);
    h.fakes.resellerOf.set(customer, reseller);
    for (const w of [ws, other, customer]) {
      await fund(h, w, 1_000);
      await spend(h, w, modelId, 100);
    }
    const asReseller = session(reseller, { workspaceIsReseller: true });
    for (const kind of ['usage', 'payments', 'transactions']) {
      const url = `/api/billing/exports/${kind}`;
      expect((await download(session(ws), url)).length).toBeGreaterThan(0);
      // A foreign workspace in the query changes nothing.
      for (const asked of [url, `${url}?workspaceId=${other}`]) {
        expect((await call(h, session(ws), 'GET', asked)).body).not.toContain(other);
      }
      const member = session(ws, { role: 'MEMBER' });
      expect((await call(h, member, 'GET', url)).status).toBe(403);

      const resellerUrl = (w: string) => `/api/reseller/credit/customers/${w}/exports/${kind}`;
      const linked = await download(asReseller, resellerUrl(customer));
      expect(linked.length).toBeGreaterThan(0);
      expect(Object.keys(linked[0] ?? {}).join()).not.toMatch(
        /user|api_key|request|reference|note|rejection|supplier|workspace/,
      );
      expect((await call(h, asReseller, 'GET', resellerUrl(ws))).status).toBe(404);
      expect((await call(h, session(ws), 'GET', resellerUrl(ws))).status).toBe(403);

      const adminUrl = `/api/admin/billing/exports/${kind}`;
      expect((await call(h, session(ws), 'GET', adminUrl)).status).toBe(403);
      const seen = new Set((await download(operator, adminUrl)).map((r) => r.workspace_id));
      for (const w of [ws, other, customer]) expect(seen).toContain(w);
      const one = await download(operator, `${adminUrl}?workspaceId=${ws}`);
      expect(new Set(one.map((r) => r.workspace_id))).toEqual(new Set([ws]));
    }
    const [row] = await download(operator, `/api/admin/billing/exports/usage?workspaceId=${ws}`);
    expect(row?.supplier_cost_usd).toBe('0.500000000');
    expect((await call(h, session(ws), 'GET', '/api/billing/exports/secrets')).status).toBe(400);
  });

  it('are not made when they cannot be audited', async () => {
    h.fakes.auditFails = true;
    try {
      expect((await call(h, session(ws), 'GET', '/api/billing/exports/usage')).status).toBe(500);
    } finally {
      h.fakes.auditFails = false;
    }
  });
});
