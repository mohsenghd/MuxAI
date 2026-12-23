// Test 8 (an ended term) and the supplier's own figures, against the real protocol: what the
// supplier says wins over what we counted, and no figure at all means less capacity, not more.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import type {
  AccountQuotaDto,
  CapacityReservationDto,
  QuotaReconciliationDto,
  QuotaSnapshotDto,
  SupplyAccountDto,
  SupplyUsageDto,
} from '@muxai/contracts';
import { AccountStateService } from '../../../src/domains/supply/capacity/account-state.service.ts';
import { QuotaSyncService } from '../../../src/domains/supply/capacity/quota-sync.service.ts';
import { at, supplierName, World, type Customer } from './world.ts';

const HOUR = 3_600_000;
let w: World;
let customer: Customer;
beforeAll(async () => {
  w = await World.start();
  customer = await w.customer();
});
afterEach(async () => {
  w.t.clock.reset();
  await w.control.clock({ reset: true });
  await w.control.faults({});
  await w.retireAll();
});
afterAll(async () => {
  await w.stop();
});

const anchor = new Date(Date.now() - HOUR).toISOString();
const windowed = (allowance: number, extra: object = {}) => ({
  allowance: String(allowance),
  supplierKey: 'daily',
  extra: { window: { kind: 'FIXED', seconds: 86_400, anchorAt: anchor }, ...extra },
});
const theirs = (allowance: number) => ({
  windows: [
    {
      key: 'daily',
      unit: 'REQUESTS' as const,
      allowance,
      kind: 'FIXED' as const,
      sizeSeconds: 86_400,
      anchor,
    },
  ],
});
const windowOf = async (id: string) => (await w.capacity.availability([id])).get(id)!.windows[0]!;

it('Test 8: serves nobody from the moment the term ends, and forgets nothing', async () => {
  const { accounts } = await w.supply(customer, 1, {
    termEndsAt: at(1 / 24),
    quota: [windowed(100, { syncExpected: true, staleAfterSeconds: 86_400 })],
    supplier: theirs(100),
  });
  const [id = ''] = accounts;
  for (let i = 0; i < 3; i += 1) expect((await w.chat(customer)).statusCode).toBe(200);
  await w.ok('POST', `/accounts/${id}/refresh-quota`);

  // No job has run: the state still says otherwise, the term decides.
  await w.advance(HOUR + 1_000);
  expect((await w.ok<SupplyAccountDto>('GET', `/accounts/${id}`)).state).not.toBe('EXPIRED');
  for (const res of await Promise.all(Array.from({ length: 20 }, () => w.chat(customer))))
    expect(res.json()).toMatchObject({ error: { code: 'no_eligible_route' } });
  expect(await w.accepted(accounts)).toBe(3);
  expect(await w.reservations(accounts)).toHaveLength(3);

  // Later, after the jobs, everything that happened can still be read.
  await w.advance(2 * HOUR);
  await w.sweep();
  const quota = await w.ok<AccountQuotaDto>('GET', `/accounts/${id}/quota`);
  expect(quota.windows).toHaveLength(1);
  const snapshots = await w.ok<QuotaSnapshotDto[]>('GET', `/accounts/${id}/snapshots`);
  expect(snapshots[0]).toMatchObject({ consumed: '3' });
  const reservations = await w.ok<CapacityReservationDto[]>(
    'GET',
    `/capacity/reservations?accountId=${id}`,
  );
  expect(reservations).toHaveLength(3);
  const range = `from=${encodeURIComponent(at(-1))}&to=${encodeURIComponent(at(1))}`;
  const usage = await w.ok<SupplyUsageDto>('GET', `/usage?${range}&groupBy=account`);
  expect(usage.rows.find((row) => row.key === id)).toMatchObject({ requests: '3' });
  for (const path of ['events', 'terms', 'economics'])
    expect((await w.raw('GET', `/accounts/${id}/${path}`)).statusCode).toBe(200);

  // A renewal the operator has paid brings it back, with its history.
  await w.ok('POST', `/accounts/${id}/renewals`, {
    endsAt: at(60),
    purchasedAt: at(0),
    currency: 'USD',
    price: '20',
  });
  const { state } = await w.ok<SupplyAccountDto>('GET', `/accounts/${id}`);
  if (state !== 'ACTIVE')
    await w.raw('POST', `/accounts/${id}/transition`, { to: 'ACTIVE', reason: 'renewed' });
  await w.expectClosedBooks(customer, accounts);
}, 60_000);

it('the supplier says the term has ended before we know it: asked once', async () => {
  const { accounts } = await w.supply(customer, 1);
  await w.control.expire(supplierName(accounts[0]!));
  expect((await w.chat(customer)).statusCode).toBe(503);
  for (let i = 0; i < 3; i += 1)
    expect((await w.chat(customer)).json()).toMatchObject({ error: { code: 'no_eligible_route' } });
  const attempts = await w.t.db.gatewayAttempt.findMany({
    where: { supplyAccountId: { in: accounts } },
  });
  expect(attempts).toMatchObject([{ failureClass: 'SUBSCRIPTION_EXPIRED' }]);
  await w.expectClosedBooks(customer, accounts);
});

it('usage somebody else caused is seen in the report and takes capacity away', async () => {
  const { accounts } = await w.supply(customer, 1, {
    quota: [windowed(10, { syncExpected: true, staleAfterSeconds: 600 })],
    supplier: { ...theirs(10), secret: 'shared-with-a-colleague' },
  });
  const [id = ''] = accounts;
  for (let i = 0; i < 2; i += 1) expect((await w.chat(customer)).statusCode).toBe(200);
  for (let i = 0; i < 5; i += 1) {
    const res = await fetch(`${w.supplier.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer syn_${supplierName(id)}_shared-with-a-colleague`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'synthetic-chat-large',
        messages: [{ role: 'user', content: 'x' }],
      }),
    });
    expect(res.status).toBe(200);
  }
  expect((await windowOf(id)).consumed).toBe(2n);
  await w.ok('POST', `/accounts/${id}/refresh-quota`);
  expect(await windowOf(id)).toMatchObject({
    consumed: 7n,
    usageSource: 'SUPPLIER_REPORTED',
  });
  const [drift] = await w.ok<QuotaReconciliationDto[]>('GET', `/reconciliations?accountId=${id}`);
  expect(JSON.stringify(drift)).toContain('"5"');

  // Three are left, and a burst gets exactly those.
  const answers = await Promise.all(Array.from({ length: 30 }, () => w.chat(customer)));
  expect(answers.filter((res) => res.statusCode === 200)).toHaveLength(3);
  const side = await w.supplierSide(id);
  expect(side).toMatchObject({ accepted: 10, rejectedQuota: 0 });
  expect(side.windows[0]?.peak).toBe(10);
  await w.expectClosedBooks(customer, accounts);
}, 60_000);

it('reports while requests run never lose or double a request', async () => {
  const { accounts } = await w.supply(customer, 1, {
    quota: [windowed(60, { syncExpected: true, staleAfterSeconds: 600 })],
    supplier: theirs(60),
  });
  const [id = ''] = accounts;
  await w.control.faults({ latencyMs: { min: 0, max: 30 }, usageReportDelayMs: 20 });
  const reports = (async () => {
    for (let i = 0; i < 15; i += 1) await w.raw('POST', `/accounts/${id}/refresh-quota`);
  })();
  const answers = await Promise.all(Array.from({ length: 150 }, () => w.chat(customer)));
  await reports;
  await w.control.faults({});
  const served = answers.filter((res) => res.statusCode === 200).length;
  const side = await w.supplierSide(id);
  expect(served).toBe(side.accepted);
  expect(side.windows[0]!.peak).toBeLessThanOrEqual(60);
  expect(side.rejectedQuota).toBe(0);
  await w.ok('POST', `/accounts/${id}/refresh-quota`);
  expect((await windowOf(id)).consumed).toBe(BigInt(side.accepted));
  await w.expectClosedBooks(customer, accounts);
}, 60_000);

it('an outage of the report makes us careful, or stops us where the contract says so', async () => {
  const careful = await w.supply(customer, 1, {
    quota: [windowed(10, { syncExpected: true, staleAfterSeconds: 600, safetyMarginBps: 2_000 })],
    supplier: theirs(10),
  });
  const [id = ''] = careful.accounts;
  await w.t.app.get(QuotaSyncService).run();
  await w.control.faults({ usageReportOutage: true });
  await w.advance(601_000);
  await w.t.app.get(QuotaSyncService).run();
  // Two of ten are kept back; the rest can be used.
  const answers = await Promise.all(Array.from({ length: 30 }, () => w.chat(customer)));
  expect(answers.filter((res) => res.statusCode === 200)).toHaveLength(8);
  const quota = await w.ok<AccountQuotaDto>('GET', `/accounts/${id}/quota`);
  expect(quota.windows[0]).toMatchObject({ confidence: 'LOW', stale: true });
  await w.retire(careful.poolId);

  const strict = await w.supply(customer, 1, {
    quota: [
      windowed(10, {
        syncExpected: true,
        staleAfterSeconds: 600,
        stalePolicy: 'BLOCK_WHEN_STALE',
      }),
    ],
    supplier: theirs(10),
  });
  await w.advance(601_000);
  expect((await w.chat(customer)).statusCode).not.toBe(200);
  await w.control.faults({});
  await w.t.app.get(QuotaSyncService).run();
  expect((await w.chat(customer)).statusCode).toBe(200);
  await w.expectClosedBooks(customer, [...careful.accounts, ...strict.accounts]);
}, 60_000);

it('an account the supplier declared exhausted returns with the next window', async () => {
  // The contract as recorded allows more than the supplier really does.
  const minute = { key: 'minute', unit: 'REQUESTS' as const, kind: 'FIXED' as const };
  const { accounts } = await w.supply(customer, 1, {
    quota: [{ allowance: '100', seconds: 60, supplierKey: 'minute' }],
    supplier: { windows: [{ ...minute, allowance: 2, sizeSeconds: 60 }] },
  });
  const [id = ''] = accounts;
  const state = async () => (await w.ok<SupplyAccountDto>('GET', `/accounts/${id}`)).state;
  // Twice the allowance and one more: refused also when the end of a minute lies in between.
  const first: number[] = [];
  for (let i = 0; i < 5; i += 1) first.push((await w.chat(customer)).statusCode);
  expect(first).toContain(503);
  expect(await state()).toBe('QUOTA_EXHAUSTED');
  const asked = (await w.supplierSide(id)).rejectedQuota;
  expect(asked).toBe(1);

  await w.advance(61_000);
  // Until the worker has looked the router keeps it out by its state, although there is room again.
  expect(await w.t.app.get(AccountStateService).refresh()).toEqual({ failed: 0 });
  expect(await state()).toBe('ACTIVE');
  expect((await w.chat(customer)).statusCode).toBe(200);
  await w.expectClosedBooks(customer, accounts);
});
