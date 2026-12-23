// Open defects found by the adversarial suites, with failing tests, reported to ASTRA. A test
// moves to the suite it belongs to once its defect is fixed. None of them is skipped or expected to
// fail: a red line here is an open defect. Each one cleans up, so that it hides nothing else.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { FactoredOperator } from './second-factor.ts';
import { at, World, type Customer } from './world.ts';

let w: World;
let customer: Customer;
beforeAll(async () => {
  w = await World.start();
  customer = await w.customer();
});
afterEach(async () => {
  await w.retireAll();
});
afterAll(async () => {
  await w.stop();
});

// D1: gateway/supply/execution.ts records a FIXED_CAPACITY attempt without a reservation when
// `reserve` throws; invariant 4 of S05 section 8 then reports a difference for ever.
it('D1: a database error while reserving leaves the capacity books correct', async () => {
  const { db } = w.t;
  const supply = await w.supply(customer, 1);
  await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION vega_fail() RETURNS trigger
    LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'vega: database failure'; END $$`);
  await db.$executeRawUnsafe(`CREATE TRIGGER vega_fail BEFORE INSERT
    ON supply_capacity_reservations FOR EACH ROW EXECUTE FUNCTION vega_fail()`);
  let differences: unknown;
  try {
    const res = await w.chat(customer);
    expect(res.statusCode, res.body).toBeGreaterThanOrEqual(500);
    // What does hold: nothing was sent, held or charged.
    expect(await w.accepted(supply.accounts)).toBe(0);
    expect(await w.reservations(supply.accounts)).toEqual([]);
    const { workspaceId } = customer;
    expect(await db.reservation.count({ where: { workspaceId, status: 'HELD' } })).toBe(0);
    expect(await db.usageRecord.count({ where: { workspaceId, charged: { gt: 0n } } })).toBe(0);
    differences = await w.differences();
  } finally {
    await db.$executeRawUnsafe('DROP FUNCTION vega_fail() CASCADE');
    await db.gatewayAttempt.deleteMany({
      where: { request: { workspaceId: customer.workspaceId } },
    });
  }
  expect(differences).toEqual([]);
});

// D2: inventory/accounts.service.ts `update` changes `quotaGroupId` without looking at open holds.
it('D2: an account cannot leave a held quota group and go on serving', async () => {
  const supplierId = await w.supplierId();
  const agreementId = await w.agreement(supplierId);
  const poolId = await w.pool([customer.workspaceId]);
  const { id: quotaGroupId } = await w.ok('POST', '/quota-groups', { agreementId, name: 'G' });
  const id = await w.account({ agreementId, poolId, account: { quotaGroupId } });
  await w.ok('POST', '/holds', {
    scope: 'QUOTA_GROUP',
    scopeId: quotaGroupId,
    detail: 'the supplier restricted the group',
  });
  expect((await w.chat(customer)).statusCode).toBe(503);
  await w.raw('PATCH', `/accounts/${id}`, { quotaGroupId: null });
  const res = await w.chat(customer);
  expect({ status: res.statusCode, accepted: await w.accepted([id]) }).toEqual({
    status: 503,
    accepted: 0,
  });
});

// D2 again: the same edit takes an account out of a shared limit that is used up.
it('D2: an account cannot leave a used-up quota group and go on serving', async () => {
  const supplierId = await w.supplierId();
  const agreementId = await w.agreement(supplierId);
  const poolId = await w.pool([customer.workspaceId]);
  const { id: quotaGroupId } = await w.ok('POST', '/quota-groups', { agreementId, name: 'G' });
  await w.quota(quotaGroupId, { allowance: '2' }, 'QUOTA_GROUP');
  const id = await w.account({ agreementId, poolId, account: { quotaGroupId } });
  for (let i = 0; i < 2; i += 1) expect((await w.chat(customer)).statusCode).toBe(200);
  expect((await w.chat(customer)).statusCode).not.toBe(200);
  await w.raw('PATCH', `/accounts/${id}`, { quotaGroupId: null });
  expect((await w.chat(customer)).statusCode).not.toBe(200);
  expect(await w.accepted([id])).toBe(2);
});

// D3: only name, reference and notes of an account are checked (accounts.service.ts,
// `assertNoSecret`). Every other text of an operator is stored as typed, most of them also in the
// append-only audit log, from which nothing can be removed.
it('D3: a key pasted into a reason or a note is refused, not stored', async () => {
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

// D4: gateway/admin/admin.controller.ts (provider keys, credit purchases, confirmed balances) and
// billing/admin/admin-billing.controller.ts (`resolveHold`, `resolveUsage`) lack RequireSecondFactor.
it('D4: no operator route that moves money or changes a key works without a recent proof', async () => {
  const operator = await FactoredOperator.create(w.t);
  operator.outlive();
  expect(await operator.unguarded(['operator'])).toEqual([]);
});

// D5: the same for the routes of workspace admins and resellers.
it('D5: neither does one of a workspace admin or a reseller', async () => {
  const operator = await FactoredOperator.create(w.t);
  operator.outlive();
  expect(await operator.unguarded(['admin', 'reseller'])).toEqual([]);
});
