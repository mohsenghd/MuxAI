// The procurement book on PostgreSQL: vectors A8 and A10, append-only, reversals, HTTP.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  supplyAccountEconomicsSchema,
  supplyExpenseSchema,
  type SupplyAccountEconomicsDto,
  type SupplyExpenseDto,
} from '@muxai/contracts';
import {
  authorizeInput,
  call,
  expectReconciled,
  fund,
  id,
  operator,
  pricedModel,
  session,
  USD,
} from '../../billing/harness.ts';
import {
  addAccount,
  BASE,
  line,
  recordTerm,
  startSupplyHarness,
  term120,
  termInput,
  type SupplyHarness,
} from './harness.ts';

let h: SupplyHarness;
beforeAll(async () => {
  h = await startSupplyHarness();
});
afterAll(async () => {
  expect(await h.procurement.findDifferences()).toEqual([]);
  await expectReconciled(h);
  await h.close();
});

const rowsOf = (termId: string) =>
  h.prisma.supplyExpense.findMany({ where: { termId }, orderBy: { id: 'asc' } });
const economics = async (accountId: string, query = '') => {
  const response = await call<SupplyAccountEconomicsDto>(
    h,
    operator,
    'GET',
    `${BASE}/accounts/${accountId}/economics${query}`,
  );
  expect(response.status).toBe(200);
  return supplyAccountEconomicsSchema.strict().parse(response.data);
};

describe('A8: a purchase is recorded once', () => {
  it('returns the first entries when the same keys are recorded again', async () => {
    const input = termInput(addAccount(h), [line('PURCHASE', '100'), line('OTHER_FEE', '20.00')]);
    const first = await recordTerm(h, input);
    expect(first.landedCost).toBe(120n * USD);
    expect(first.expenseIds).toHaveLength(2);
    expect(await recordTerm(h, input)).toEqual(first);
    expect(await rowsOf(input.termId)).toHaveLength(2);
    expect((await h.costs.termLandedCosts([input.termId, 'unknown'])).get(input.termId)).toBe(
      120n * USD,
    );
  });

  it('writes one entry when eight transactions race', async () => {
    const input = termInput(addAccount(h), [line('PURCHASE', '100')]);
    const results = await Promise.all(Array.from({ length: 8 }, () => recordTerm(h, input)));
    expect(new Set(results.map((r) => r.expenseIds.join())).size).toBe(1);
    expect(results.every((r) => r.landedCost === 100n * USD)).toBe(true);
    expect(await rowsOf(input.termId)).toHaveLength(1);
  });

  it('refuses the same key for another amount or another term', async () => {
    const input = termInput(addAccount(h), [line('PURCHASE', '100')]);
    await recordTerm(h, input);
    const [purchase] = input.lines;
    if (!purchase) throw new Error('no line');
    for (const other of [
      { ...input, lines: [{ ...purchase, originalAmount: '101' }] },
      { ...input, termId: id('term') },
    ]) {
      await expect(recordTerm(h, other)).rejects.toMatchObject({
        status: 409,
        code: 'IDEMPOTENCY_KEY_REUSED',
      });
    }
    expect(await rowsOf(input.termId)).toHaveLength(1);
  });

  it('disappears with the transaction that creates the term', async () => {
    const input = termInput(addAccount(h), [line('PURCHASE', '100')]);
    await expect(
      h.prisma.$transaction(async (transaction) => {
        await h.costs.recordTermExpenses(input, { transaction });
        throw new Error('the term was not created');
      }),
    ).rejects.toThrow('the term was not created');
    expect(await rowsOf(input.termId)).toHaveLength(0);
  });

  it('records nothing for a zero cost and refuses invalid lines as a whole', async () => {
    const account = addAccount(h);
    const free = termInput(account, [line('PURCHASE', '5'), line('OTHER_FEE', '0.00')]);
    expect((await recordTerm(h, free)).expenseIds).toHaveLength(1);
    const bad = [
      line('PURCHASE', '-5'),
      line('REFUND', '5'),
      line('INCREMENTAL_USAGE', '5'),
      line('PURCHASE', '5', { currency: 'ZZQ', rateToUsd: '1' }),
      line('PURCHASE', '5', { currency: 'EUR' }),
      line('PURCHASE', '5', { rateToUsd: '1.1' }),
      line('PURCHASE', '5', { currency: 'EUR', rateToUsd: '0' }),
      line('PURCHASE', '1e3'),
      line('PURCHASE', '0.000000001', { currency: 'EUR', rateToUsd: '0.1' }),
    ];
    for (const invalid of bad) {
      const input = termInput(account, [line('PURCHASE', '5'), invalid]);
      await expect(recordTerm(h, input), JSON.stringify(invalid)).rejects.toMatchObject({
        status: 400,
        code: 'VALIDATION_ERROR',
      });
      expect(await rowsOf(input.termId)).toHaveLength(0);
    }
  });
});

describe('A10: the rate of the day is final', () => {
  it('keeps the nano-USD amount when a later payment uses another rate', async () => {
    const input = termInput(addAccount(h), [
      line('PURCHASE', '92.50', { currency: 'EUR', rateToUsd: '1.08' }),
    ]);
    await recordTerm(h, input);
    const [before] = await rowsOf(input.termId);
    expect(before).toMatchObject({
      originalAmount: '92.5',
      currency: 'EUR',
      rateToUsd: '1.08',
      amount: 99_900_000_000n,
    });
    const later = {
      ...input,
      lines: [line('OTHER_FEE', '10', { currency: 'EUR', rateToUsd: '2' })],
    };
    expect((await recordTerm(h, later)).landedCost).toBe(119_900_000_000n);
    expect((await rowsOf(input.termId)).find((row) => row.id === before?.id)).toEqual(before);
  });
});

describe('append-only', () => {
  it('refuses UPDATE, DELETE and TRUNCATE on every table', async () => {
    const { termId } = await term120(h);
    const before = await rowsOf(termId);
    const { data: rates } = await call<unknown[]>(h, operator, 'POST', `${BASE}/cost-rates`, {
      accountId: before[0]?.accountId,
      termId,
      allowance: '1000',
      allowanceUnit: 'REQUESTS',
      targetUtilizationBps: 5000,
    });
    expect(rates).toHaveLength(1);
    await h.prisma.supplyRevenueAllocation.create({
      data: {
        accountId: id('acct'),
        periodStart: new Date(0),
        periodEnd: new Date(1),
        line: 'UNUSED',
        unit: 'TOKENS_TOTAL',
        allocatedCost: 0n,
      },
    });
    for (const table of ['supply_expenses', 'supply_cost_rates', 'supply_revenue_allocations']) {
      for (const statement of [
        `UPDATE ${table} SET created_at = now()`,
        `DELETE FROM ${table}`,
        `TRUNCATE ${table} CASCADE`,
      ]) {
        await expect(h.prisma.$executeRawUnsafe(statement), statement).rejects.toThrow(
          /append-only/,
        );
      }
    }
    expect(await rowsOf(termId)).toEqual(before);
  });

  it('refuses an entry whose amount does not follow from what was paid', async () => {
    const { termId } = await term120(h);
    const [row] = await rowsOf(termId);
    if (!row) throw new Error('no row');
    const copy = (over: object) =>
      h.prisma.supplyExpense.create({
        data: { ...row, id: id('exp'), idempotencyKey: id('key'), ...over },
      });
    await expect(copy({ amount: row.amount + 1n })).rejects.toThrow(/amount_check/);
    await expect(
      copy({ amount: -row.amount, originalAmount: `-${row.originalAmount}` }),
    ).rejects.toThrow(/sign_check/);
    await expect(copy({ currency: 'EUR' })).rejects.toThrow(/format_check/);
    await expect(copy({ servicePeriodStart: null, servicePeriodEnd: null })).rejects.toThrow(
      /period_check/,
    );
    await expect(copy({ accountId: null })).rejects.toThrow(/subject_check/);
    await expect(
      copy({
        reversalOfId: row.id,
        originalAmount: `-${row.originalAmount}`,
        amount: -row.amount,
        paidAt: new Date(0),
      }),
    ).rejects.toThrow(/reversal must mirror/);
  });
});

describe('operator endpoints', () => {
  const post = (body: object, principal = operator) =>
    call<SupplyExpenseDto>(h, principal, 'POST', `${BASE}/expenses`, body);
  const body = (over: object = {}) => ({
    kind: 'OTHER_FEE',
    amount: '5.5',
    currency: 'USD',
    paidAt: '2026-01-05T00:00:00.000Z',
    recognition: 'STRAIGHT_LINE',
    idempotencyKey: id('op'),
    ...over,
  });

  it('records a fee on a term once, with the service period of the term', async () => {
    const { account, input, termId } = await term120(h);
    const fee = body({ accountId: account.id, termId, reference: 'INV-77' });
    const first = await post(fee);
    expect(first.status).toBe(201);
    expect(supplyExpenseSchema.strict().parse(first.data)).toMatchObject({
      amount: '5.500000000',
      accountName: 'Synthetic account',
      agreementId: account.agreementId,
      servicePeriodStart: input.servicePeriodStart,
      servicePeriodEnd: input.servicePeriodEnd,
      recordedByUserId: operator.userId,
      allowedActions: [{ action: 'reverse', allowed: true }],
    });
    const audits = () => h.fakes.audits.filter((a) => a.targetId === first.data.id).length;
    expect(audits()).toBe(1);
    expect((await post(fee)).data).toEqual(first.data);
    expect(audits()).toBe(1);
    expect(await rowsOf(termId)).toHaveLength(4);
    expect((await economics(account.id)).actual.landedCost).toBe('125.500000000');
  });

  it('records refunds and supplier credits as negative', async () => {
    const { account, termId } = await term120(h);
    for (const kind of ['REFUND', 'SUPPLIER_CREDIT']) {
      const { data } = await post(body({ kind, amount: '10', accountId: account.id, termId }));
      expect(data).toMatchObject({ amount: '-10.000000000', originalAmount: '-10' });
    }
    expect((await economics(account.id)).actual).toMatchObject({
      purchaseCost: '100.000000000',
      landedCost: '100.000000000',
    });
  });

  it('reverses an entry once; the reversal itself cannot be reversed', async () => {
    const { account, termId } = await term120(h);
    const { data } = await post(body({ accountId: account.id, termId }));
    const reverse = (expenseId: string) =>
      call<SupplyExpenseDto>(h, operator, 'POST', `${BASE}/expenses/${expenseId}/reverse`, {
        reason: 'typed twice',
      });
    const attempts = await Promise.all([reverse(data.id), reverse(data.id), reverse(data.id)]);
    expect(attempts.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    const reversal = attempts.find((r) => r.status === 201)?.data;
    expect(reversal).toMatchObject({
      amount: '-5.500000000',
      reversalOfId: data.id,
      note: 'typed twice',
      allowedActions: [
        { action: 'reverse', allowed: false, disabledReason: { code: 'IS_REVERSAL' } },
      ],
    });
    expect((await reverse(reversal?.id ?? '')).code).toBe('SUPPLY_ACTION_REFUSED');
    expect((await reverse('nope')).status).toBe(404);
    // The pair is worth nothing at any date.
    for (const query of ['', '?asOf=2026-01-11T00:00:00Z']) {
      const { actual } = await economics(account.id, query);
      expect(actual.landedCost).toBe('120.000000000');
      expect(actual.recognizedExpense).toBe(query ? '40.000000000' : '120.000000000');
    }
  });

  it('refuses unknown references, future payments and incomplete bodies', async () => {
    const { account, termId } = await term120(h);
    const other = await term120(h);
    const cases: [object, string][] = [
      [{ accountId: 'nope' }, 'UNKNOWN_REFERENCE'],
      [{ agreementId: 'nope' }, 'UNKNOWN_REFERENCE'],
      [{ accountId: account.id, termId: other.termId }, 'UNKNOWN_REFERENCE'],
      [{ accountId: account.id, termId: 'nope' }, 'UNKNOWN_REFERENCE'],
      [{ accountId: account.id, termId, paidAt: '2999-01-01T00:00:00Z' }, 'VALIDATION_ERROR'],
      [{ accountId: account.id }, 'VALIDATION_ERROR'], // straight-line without a period
      [{}, 'VALIDATION_ERROR'],
      [{ termId }, 'VALIDATION_ERROR'],
      [{ accountId: account.id, termId, amount: '-5' }, 'VALIDATION_ERROR'],
      [{ accountId: account.id, termId, amount: 5 }, 'VALIDATION_ERROR'],
      [{ accountId: account.id, termId, currency: 'EUR' }, 'VALIDATION_ERROR'],
    ];
    for (const [over, code] of cases) {
      const response = await post(body(over));
      expect([response.status, response.code], JSON.stringify(over)).toEqual([400, code]);
    }
  });

  it('keeps an expense of the agreement out of every account', async () => {
    const { account } = await term120(h);
    const { status, data } = await post(
      body({ agreementId: account.agreementId, recognition: 'IMMEDIATE' }),
    );
    expect(status).toBe(201);
    expect(data).toMatchObject({
      accountId: null,
      accountName: null,
      recognizedToDate: '5.500000000',
    });
    expect((await economics(account.id)).actual.landedCost).toBe('120.000000000');
  });

  it('filters and pages the list', async () => {
    const { account, termId } = await term120(h);
    await post(body({ accountId: account.id, termId, reference: 'Needle-9' }));
    const list = (query: string) =>
      h.app
        .inject({
          method: 'GET',
          url: `${BASE}/expenses?accountId=${account.id}${query}`,
          headers: { 'x-test-principal': JSON.stringify(operator) },
        })
        .then((r) => r.json<{ data: SupplyExpenseDto[]; nextCursor: string | null }>());
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<typeof list>> = await list(
        `&limit=2${cursor ? `&cursor=${cursor}` : ''}`,
      );
      seen.push(...page.data.map((row) => row.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(new Set(seen).size).toBe(4);
    expect(seen).toHaveLength(4);
    expect((await list('&search=needle')).data).toHaveLength(1);
    expect((await list('&kind=PURCHASE')).data).toHaveLength(1);
    expect((await list('&from=2026-01-02T00:00:00Z')).data).toHaveLength(1);
    expect((await list('&to=2026-01-02T00:00:00Z')).data).toHaveLength(3);
  });

  it('serves platform operators only', async () => {
    const routes = [
      ['GET', 'expenses'],
      ['POST', 'expenses'],
      ['POST', 'expenses/x/reverse'],
      ['GET', 'cost-rates'],
      ['POST', 'cost-rates'],
      ['GET', 'accounts/x/economics'],
      ['GET', 'economics/reconciliation'],
    ] as const;
    const outsiders = [
      session('ws_a'),
      session('ws_a', { role: 'MEMBER' }),
      session('ws_a', { workspaceIsReseller: true }),
    ];
    for (const [method, path] of routes) {
      const url = `${BASE}/${path}`;
      const payload = method === 'POST' ? {} : undefined;
      for (const principal of outsiders) {
        expect((await call(h, principal, method, url, payload)).status, url).toBe(403);
      }
      for (const headers of [{}, { authorization: 'Bearer mux_key' }]) {
        const response = await h.app.inject({
          method,
          url,
          headers,
          ...(payload ? { payload } : {}),
        });
        expect(response.statusCode, url).toBe(401);
      }
    }
  });
});

describe('procurement reconciliation', () => {
  it('finds a fixed expense that names a customer request', async () => {
    const { termId } = await term120(h);
    const [, second] = await rowsOf(termId);
    if (!second) throw new Error('no row');
    const trigger = async (action: 'ENABLE' | 'DISABLE') =>
      h.prisma.$executeRawUnsafe(
        `ALTER TABLE supply_expenses ${action} TRIGGER supply_expenses_append_only`,
      );
    const reference = async (value: string | null) => {
      await trigger('DISABLE');
      await h.prisma.supplyExpense.update({ where: { id: second.id }, data: { reference: value } });
      await trigger('ENABLE');
    };
    const requestId = id('req');
    const ws = id('ws');
    await fund(h, ws, 100);
    await h.billing.authorize(authorizeInput(ws, await pricedModel(h), 10, { requestId }));
    await reference(requestId);
    expect(await h.procurement.findDifferences()).toEqual([
      {
        check: 'expense_request_reference',
        subject: second.id,
        expected: 'none',
        actual: requestId,
      },
    ]);
    await reference(second.reference);
    const { data } = await call(h, operator, 'GET', `${BASE}/economics/reconciliation`);
    expect(data).toMatchObject({ ok: true, differences: [] });
  });
});

it('refuses a key in the words of an operator and keeps ordinary references', async () => {
  const { account, input } = await term120(h);
  const KEY = 'syn_somebody_0123456789abcdef0123456789abcdef';
  const [entry] = await rowsOf(input.termId);
  const expense = (over: object) => ({
    kind: 'VERIFICATION',
    amount: '1',
    currency: 'USD',
    paidAt: '2026-01-05T00:00:00.000Z',
    accountId: account.id,
    recognition: 'IMMEDIATE',
    idempotencyKey: id('fee'),
    ...over,
  });
  const card = {
    accountId: account.id,
    termId: input.termId,
    allowance: '1000000',
    allowanceUnit: 'TOKENS_TOTAL',
    targetUtilizationBps: 5_000,
  };
  const count = () => h.prisma.supplyExpense.count();
  const before = await count();
  for (const [path, body] of [
    ['expenses', expense({ reference: KEY })],
    ['expenses', expense({ note: `login: a@example.test:${KEY}` })],
    [`expenses/${entry?.id ?? ''}/reverse`, { reason: KEY }],
    ['cost-rates', { ...card, note: KEY }],
  ] as const) {
    const response = await call(h, operator, 'POST', `${BASE}/${path}`, body);
    expect([response.status, response.code], path).toEqual([400, 'SECRET_NOT_ALLOWED']);
    expect(response.body).not.toContain('0123456789abcdef');
  }
  expect(await count()).toBe(before);
  expect(await h.prisma.supplyCostRate.count({ where: { accountId: account.id } })).toBe(0);

  for (const reference of [
    'INV-2026-000123',
    'IR220000000000000000000001',
    '0000 1111 2222 3333',
  ]) {
    const body = expense({ reference, note: 'card fee, see invoice' });
    const { status } = await call(h, operator, 'POST', `${BASE}/expenses`, body);
    expect(status, reference).toBe(201);
  }
});
