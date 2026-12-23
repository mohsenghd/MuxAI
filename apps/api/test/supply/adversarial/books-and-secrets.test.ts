// Two promises of the inventory and economics areas under attack: money paid to a supplier is in
// the books once, and a supplier credential is nowhere but encrypted in its own row.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { SupplyExpenseDto, SupplyReconciliationDto } from '@muxai/contracts';
import { SUPPLY_IMPORT_COLUMNS } from '@muxai/contracts';
import { listRoutes } from '../../isolation/route-map.ts';
import { at, supplierName, World, type Customer } from './world.ts';

let w: World;
let customer: Customer;
beforeAll(async () => {
  w = await World.start();
  customer = await w.customer();
});
afterEach(async () => {
  await w.control.faults({});
  await w.retireAll();
});
afterAll(async () => {
  await w.stop();
});

const times = <T>(count: number, action: (i: number) => Promise<T>): Promise<T[]> =>
  Promise.all(Array.from({ length: count }, (_, i) => action(i)));
const statuses = (answers: { statusCode: number }[]) =>
  answers.map((res) => res.statusCode).sort((a, b) => a - b);

async function booked(accountId: string): Promise<bigint> {
  const { _sum } = await w.t.db.supplyExpense.aggregate({
    where: { accountId },
    _sum: { amount: true },
  });
  return _sum.amount ?? 0n;
}
const usd = (dollars: number): bigint => BigInt(dollars) * 1_000_000_000n;

describe('the expense book', () => {
  const expense = (accountId: string, idempotencyKey: string) => ({
    kind: 'VERIFICATION',
    amount: '3',
    currency: 'USD',
    paidAt: at(-0.5),
    accountId,
    recognition: 'IMMEDIATE',
    idempotencyKey,
  });

  it('takes one payment from twenty equal requests, five times', async () => {
    const { accounts } = await w.supply(customer, 1);
    const [id = ''] = accounts;
    const start = await booked(id);
    for (let run = 1; run <= 5; run += 1) {
      const key = `retry-${randomUUID()}`;
      const body = expense(id, key);
      const answers = await times(20, () => w.raw('POST', '/expenses', body));
      expect(
        answers.every((res) => res.statusCode < 300),
        answers[0]?.body,
      ).toBe(true);
      const ids = answers.map((res) => res.json<{ data: SupplyExpenseDto }>().data.id);
      expect(new Set(ids).size).toBe(1);
      expect(await booked(id)).toBe(start + usd(3 * run));
      // The key again with another amount is another payment under a used name.
      const other = await w.raw('POST', '/expenses', { ...body, amount: '4' });
      expect(other.statusCode).toBe(409);
    }
  });

  it('reverses once, however often and in parallel it is asked', async () => {
    const { accounts } = await w.supply(customer, 1);
    const [id = ''] = accounts;
    const start = await booked(id);
    const entry = await w.ok<SupplyExpenseDto>(
      'POST',
      '/expenses',
      expense(id, `once-${randomUUID()}`),
    );
    const answers = await times(20, () =>
      w.raw('POST', `/expenses/${entry.id}/reverse`, { reason: 'recorded by mistake' }),
    );
    expect(answers.filter((res) => res.statusCode < 300)).toHaveLength(1);
    expect(new Set(statuses(answers).slice(1))).toEqual(new Set([409]));
    expect(await booked(id)).toBe(start);
  });

  it('buys a term once and renews it once, under twenty parallel clicks', async () => {
    const { accounts } = await w.supply(customer, 1);
    const [id = ''] = accounts;
    const start = await booked(id);
    const terms = () => w.t.db.supplyTerm.count({ where: { accountId: id } });
    // The same period again: every click states the start the operator saw.
    const term = {
      startsAt: at(29),
      endsAt: at(59),
      purchasedAt: at(-0.1),
      currency: 'USD',
      price: '7',
    };
    expect(statuses(await times(20, () => w.raw('POST', `/accounts/${id}/terms`, term)))).toEqual([
      expect.toBeOneOf([200, 201]),
      ...Array<number>(19).fill(409),
    ]);
    expect(await terms()).toBe(2);
    const renewal = { ...term, startsAt: at(59), endsAt: at(89) };
    expect(
      statuses(await times(20, () => w.raw('POST', `/accounts/${id}/renewals`, renewal))),
    ).toEqual([expect.toBeOneOf([200, 201]), ...Array<number>(19).fill(409)]);
    expect(await terms()).toBe(3);
    expect(await booked(id)).toBe(start + usd(14));
  });

  it('serving customers books nothing, and the procurement books agree', async () => {
    const { accounts } = await w.supply(customer, 2);
    const before = await w.t.db.supplyExpense.count();
    await w.control.faults({ errorRate: 0.3 });
    await times(60, () => w.chat(customer));
    await w.control.faults({});
    expect(await w.t.db.supplyExpense.count()).toBe(before);
    const { differences } = await w.ok<SupplyReconciliationDto>('GET', '/economics/reconciliation');
    expect(differences).toEqual([]);
    const records = await w.t.db.usageRecord.findMany({
      where: { workspaceId: customer.workspaceId },
    });
    expect(records.every((record) => (record.supplierCost ?? 0n) === 0n)).toBe(true);
    await w.expectClosedBooks(customer, accounts);
  });
});

/** Every column of every table that contains the text. Encrypted bytes are searched as text too. */
async function storedIn(text: string): Promise<string[]> {
  const columns = await w.t.db.$queryRaw<{ table: string; column: string }[]>`
    SELECT c.table_name AS "table", c.column_name AS "column"
      FROM information_schema.columns c JOIN information_schema.tables t
        ON t.table_schema = c.table_schema AND t.table_name = c.table_name
     WHERE c.table_schema NOT IN ('pg_catalog', 'information_schema') AND c.table_schema = 'public'
       AND t.table_type = 'BASE TABLE'
       AND c.data_type IN ('text', 'character varying', 'json', 'jsonb', 'ARRAY', 'bytea')`;
  expect(columns.length).toBeGreaterThan(300);
  const found: string[] = [];
  for (const { table, column } of columns) {
    const [row] = await w.t.db.$queryRawUnsafe<{ hit: boolean }[]>(
      `SELECT EXISTS (SELECT 1 FROM "${table}" WHERE position($1 IN
         CASE WHEN pg_typeof("${column}")::text = 'bytea'
              THEN encode("${column}"::text::bytea, 'escape') ELSE "${column}"::text END) > 0) AS hit`,
      text,
    );
    if (row?.hit) found.push(`${table}.${column}`);
  }
  return found;
}

describe('credentials', () => {
  it('are in no answer, log line, export or readable column', async () => {
    const secret = `canary-${randomUUID()}`;
    const { accounts, agreementId, poolId } = await w.supply(customer, 1, { supplier: { secret } });
    const [id = ''] = accounts;
    const answers: string[] = [];
    const call = async (...args: Parameters<World['raw']>) => {
      const res = await w.raw(...args);
      answers.push(`${args[0]} ${args[1]}: ${JSON.stringify(res.headers)}${res.body}`);
      return res;
    };

    // Working, refused by the supplier, replaced, sent to the wrong field and in a broken body.
    await w.chat(customer);
    await w.control.faults({ authFailure: true });
    await w.chat(customer);
    await call('POST', `/accounts/${id}/verify`);
    await call('POST', `/accounts/${id}/refresh-quota`);
    await w.control.faults({});
    const apiKey = `syn_${supplierName(id)}_${secret}`;
    for (const body of [
      { credential: { kind: 'API_KEY', fields: { apiKey } } },
      { credential: { kind: 'API_KEY', fields: { apiKey, extra: apiKey } } },
      { credential: { kind: apiKey, fields: { apiKey } } },
      { credential: apiKey },
    ])
      await call('PUT', `/accounts/${id}/credential`, body);
    for (const field of ['notes', 'supplierAccountReference', 'displayName'])
      await call('PATCH', `/accounts/${id}`, { [field]: apiKey });
    // Words of the operator in the capacity area; the other areas are defect D3.
    const scope = { scope: 'ACCOUNT', scopeId: id };
    for (const [path, body] of [
      ['/holds', { ...scope, detail: apiKey }],
      ['/holds/unknown/lift', { reason: apiKey }],
      ['/capacity/reservations/unknown/resolve', { outcome: 'NOT_SENT', reason: apiKey }],
      [
        '/quota-definitions',
        {
          ...scope,
          unit: 'REQUESTS',
          allowance: '1',
          window: { kind: 'FIXED', seconds: 60 },
          label: apiKey,
        },
      ],
      [
        `/accounts/${id}/snapshots`,
        { definitionId: 'unknown', consumed: '1', asOf: at(-1), reason: apiKey },
      ],
    ] as const) {
      const res = await call('POST', path, body);
      expect(res.json(), path).toMatchObject({ error: { code: 'SECRET_NOT_ALLOWED' } });
    }

    const row = (value: Record<string, string>) =>
      SUPPLY_IMPORT_COLUMNS.map((column) => value[column] ?? '').join(',');
    const good = {
      supplierAccountReference: `R-${randomUUID()}`,
      displayName: 'Imported',
      agreementId,
      providerId: w.providerId,
      supplyType: 'SUBSCRIPTION_CAPACITY',
    };
    const header = SUPPLY_IMPORT_COLUMNS.join(',');
    for (const csv of [
      `${header},apiKey\n${row(good)},${apiKey}`,
      `${header}\n${row({ ...good, notes: apiKey })}`,
      `${header}\n${row({ ...good, displayName: apiKey })}`,
      `${header}\n${row({ ...good, agreementId: apiKey })}`,
      `${header}\n"${apiKey}`,
    ])
      for (const dryRun of [true, false]) await call('POST', '/accounts/import', { csv, dryRun });

    // Every operator page, with the ids of this supply.
    const ids: Record<string, string> = { accounts: id, agreements: agreementId, pools: poolId };
    const pages = listRoutes(w.t).filter((r) => r.method === 'GET' && r.access === 'operator');
    let read = 0;
    for (const { path } of pages) {
      const url = path.replace(/:\w+/g, ids[path.split('/')[4] ?? ''] ?? w.providerId);
      const res = await w.operator.request('GET', url);
      if (res.statusCode === 200) read += 1;
      answers.push(`GET ${path}: ${JSON.stringify(res.headers)}${res.body}`);
    }
    expect(read).toBeGreaterThan(40);

    const leaks = answers.filter((text) => text.includes(secret)).map((text) => text.slice(0, 300));
    expect(leaks).toEqual([]);
    const lines = w.t.logs().split('\n');
    expect(lines.length).toBeGreaterThan(50);
    expect(lines.filter((line) => line.includes(secret))).toEqual([]);
    expect(await storedIn(secret)).toEqual([]);
    // The search does find what is stored in the clear.
    expect(await storedIn(id)).toContain('supply_accounts.id');
  }, 60_000);
});

it('a key pasted into a reason or a note is refused, not stored', async () => {
  const { accounts, agreementId, poolId, supplierId } = await w.supply(customer, 1);
  const [id = ''] = accounts;
  const key = 'syn_somebody_0123456789abcdef0123456789abcdef';
  const expense = {
    kind: 'VERIFICATION',
    amount: '1',
    currency: 'USD',
    paidAt: at(-0.5),
    accountId: id,
    recognition: 'IMMEDIATE',
  };
  const texts: [method: 'POST' | 'PATCH', path: string, body: object][] = [
    [
      'POST',
      '/accounts/bulk',
      { action: 'transition', accountIds: [id], to: 'SUSPENDED', reason: key },
    ],
    ['POST', `/accounts/${id}/transition`, { to: 'ACTIVE', reason: key }],
    ['PATCH', `/suppliers/${supplierId}`, { notes: key }],
    ['PATCH', `/pools/${poolId}`, { description: key }],
    ['POST', '/quota-groups', { agreementId, name: 'Another', notes: key }],
    ['POST', '/expenses', { ...expense, idempotencyKey: `note-${id}`, note: key }],
    [
      'POST',
      '/routing/policies',
      { scope: 'POOL', scopeId: poolId, strategy: 'ROUND_ROBIN', note: key },
    ],
    ['POST', `/agreements/${agreementId}/suspend`, { reason: key }],
  ];
  const accepted: string[] = [];
  for (const [method, path, body] of texts) {
    const res = await w.raw(method, path, body);
    if (res.statusCode < 300 && !res.body.includes('"ok":false'))
      accepted.push(`${method} ${path.replaceAll(/[a-z0-9]{20,}/g, ':id')}`);
  }
  expect(accepted).toEqual([]);
});
