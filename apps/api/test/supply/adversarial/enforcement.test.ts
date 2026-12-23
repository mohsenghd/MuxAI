// A supplier that refuses an account over policy or authentication is not asked again through
// another account of the same group or agreement: not by failover, not under any strategy, not by
// an operator's side door, and not by a request that was already on its way.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ROUTING_STRATEGIES } from '@muxai/contracts';
import type { SupplyHoldDto } from '@muxai/contracts';
import { World, type Customer } from './world.ts';

let w: World;
let customer: Customer;
beforeAll(async () => {
  w = await World.start();
  customer = await w.customer();
});
afterEach(async () => {
  await w.control.faults({});
});
afterAll(async () => {
  await w.stop();
});

const attempts = (accounts: string[]) =>
  w.t.db.gatewayAttempt.findMany({ where: { supplyAccountId: { in: accounts } } });
const openHolds = async (scopeIds: string[]): Promise<SupplyHoldDto[]> =>
  (await w.ok<SupplyHoldDto[]>('GET', '/holds?limit=100')).filter((h) =>
    scopeIds.includes(h.scopeId),
  );
const refused = async (): Promise<void> => {
  const res = await w.chat(customer);
  expect(res.statusCode, res.body).toBe(503);
  expect(res.json()).toMatchObject({ error: { code: 'no_eligible_route' } });
};

/** Three accounts under one agreement, the first two in one quota group. */
async function shared(strategy?: string) {
  const dedicated = strategy === 'DEDICATED';
  const own = dedicated ? { dedicatedWorkspaceId: customer.workspaceId } : {};
  const supplierId = await w.supplierId();
  const agreementId = await w.agreement(supplierId);
  const poolId = await w.pool([customer.workspaceId], own);
  const { id: quotaGroupId } = await w.ok('POST', '/quota-groups', { agreementId, name: 'G' });
  await w.quota(quotaGroupId, { allowance: '1000' }, 'QUOTA_GROUP');
  const accounts: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    accounts.push(
      await w.account({
        agreementId,
        poolId,
        account: { ...own, ...(i < 2 ? { quotaGroupId } : {}) },
      }),
    );
  }
  if (strategy) await w.strategy(poolId, strategy);
  await w.ok('PUT', `/workspace-profiles/${customer.workspaceId}`, {
    segment: null,
    dataTags: [],
    dedicatedMode: dedicated ? 'DEDICATED_ONLY' : 'SHARED_ONLY',
  });
  return { supplierId, agreementId, poolId, quotaGroupId, accounts };
}

it.each(ROUTING_STRATEGIES)('%s: one refusal, one contact, then silence', async (strategy) => {
  const { accounts, agreementId, poolId } = await shared(strategy);
  await w.control.faults({ policyRestriction: true });
  const first = await w.chat(customer);
  expect(first.statusCode).toBeGreaterThanOrEqual(500);
  await w.control.faults({});
  // The supplier would answer all of them now.
  for (let i = 0; i < 3; i += 1) await refused();
  expect(await attempts(accounts)).toMatchObject([{ failureClass: 'POLICY_RESTRICTION' }]);
  expect(await w.accepted(accounts)).toBe(0);
  expect(await openHolds([agreementId])).toHaveLength(1);
  await w.expectClosedBooks(customer, accounts);
  await w.retire(poolId);
});

it('a hundred parallel requests contact a refusing supplier at most once per account', async () => {
  const { accounts, agreementId, poolId } = await shared();
  await w.control.faults({ policyRestriction: true });
  const answers = await Promise.all(Array.from({ length: 100 }, () => w.chat(customer)));
  expect(answers.every((res) => res.statusCode >= 429)).toBe(true);
  // Those that were on their way when the first refusal came back; nobody afterwards.
  const before = (await attempts(accounts)).length;
  expect(before).toBeLessThan(100);
  await w.control.faults({});
  await refused();
  expect((await attempts(accounts)).length).toBe(before);
  // One event is one hold, however many requests reported it.
  expect(await openHolds([agreementId])).toHaveLength(1);
  // No request went on to a second account after its refusal.
  const byRequest = new Set((await attempts(accounts)).map((a) => a.requestId));
  expect(byRequest.size).toBe(before);
  await w.expectClosedBooks(customer, accounts);
  await w.retire(poolId);
});

it('a hold stops what is about to be sent, and is not raced by requests in flight', async () => {
  for (let run = 0; run < 5; run += 1) {
    const { accounts, agreementId, poolId } = await shared();
    const running = Promise.all(Array.from({ length: 120 }, () => w.chat(customer)));
    await new Promise((resolve) => setTimeout(resolve, 20 + run * 60));
    const hold = await w.ok('POST', '/holds', {
      scope: 'AGREEMENT',
      scopeId: agreementId,
      detail: 'the supplier called',
    });
    // The hold is committed: from here on the number of dispatched attempts must not grow.
    const dispatched = async () =>
      (await w.reservations(accounts)).filter((r) => r.dispatchedAt !== null).length;
    const atHold = await dispatched();
    await running;
    expect(await dispatched(), `run ${run}`).toBe(atHold);
    await refused();
    await w.expectClosedBooks(customer, accounts);

    // Lifted ten times at once: once in effect, and service returns.
    const lifts = await Promise.all(
      Array.from({ length: 10 }, () =>
        w.raw('POST', `/holds/${hold.id}/lift`, { reason: 'settled with the supplier' }),
      ),
    );
    expect(lifts.filter((res) => res.statusCode < 300).length).toBeGreaterThan(0);
    expect(lifts.every((res) => res.statusCode < 500)).toBe(true);
    const audits = await w.t.db.auditLogEntry.count({
      where: { action: 'supply.hold_lifted', targetId: hold.id },
    });
    expect(audits).toBe(1);
    expect((await w.chat(customer)).statusCode).toBe(200);
    await w.expectClosedBooks(customer, accounts);
    await w.retire(poolId);
  }
}, 120_000);

it('a hold placed between reservation and dispatch keeps the request at home', async () => {
  for (const scope of ['ACCOUNT', 'QUOTA_GROUP', 'AGREEMENT'] as const) {
    const { accounts, quotaGroupId, agreementId, poolId } = await shared();
    for (const id of accounts.slice(1))
      await w.ok('POST', `/accounts/${id}/routing`, { enabled: false });
    const scopeId = { ACCOUNT: accounts[0]!, QUOTA_GROUP: quotaGroupId, AGREEMENT: agreementId };
    let request: ReturnType<World['chat']> | undefined;
    await w.t.db.$transaction(
      async (tx) => {
        // The key is read after the capacity is reserved: here the request has to wait.
        await tx.$executeRawUnsafe('LOCK TABLE supply_credentials IN ACCESS EXCLUSIVE MODE');
        request = w.chat(customer);
        const deadline = Date.now() + 10_000;
        while ((await w.reservations(accounts)).length === 0) {
          expect(Date.now(), 'reserved while the key is locked').toBeLessThan(deadline);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        await w.ok('POST', '/holds', { scope, scopeId: scopeId[scope], detail: 'just in time' });
      },
      { timeout: 20_000 },
    );
    const res = await request!;
    expect(res.statusCode, `${scope}: ${res.body}`).toBe(503);
    expect(await w.reservations(accounts)).toMatchObject([
      { state: 'RELEASED', dispatchedAt: null },
    ]);
    expect(await w.accepted(accounts), scope).toBe(0);
    await w.expectClosedBooks(customer, accounts);
    await w.retire(poolId);
  }
}, 60_000);

describe('side doors around a hold', () => {
  it('a new account under the held agreement serves nobody', async () => {
    const { accounts, agreementId, poolId } = await shared();
    await w.ok('POST', '/holds', {
      scope: 'AGREEMENT',
      scopeId: agreementId,
      detail: 'the supplier called',
    });
    const added = await w.account({ agreementId, poolId });
    await refused();
    expect(await w.accepted([...accounts, added])).toBe(0);
    await w.retire(poolId);
  });

  it('reactivating the account, or giving it another key, does not lift its hold', async () => {
    const { accounts, poolId } = await w.supply(customer, 1);
    const [id = ''] = accounts;
    await w.control.faults({ authFailure: true });
    expect((await w.chat(customer)).statusCode).toBeGreaterThanOrEqual(500);
    await w.control.faults({});
    await w.raw('PUT', `/accounts/${id}/credential`, {
      credential: { kind: 'API_KEY', fields: { apiKey: 'syn_other_key-of-somebody' } },
    });
    await w.raw('POST', `/accounts/${id}/transition`, { to: 'ACTIVE', reason: 'try again' });
    await w.raw('POST', `/accounts/${id}/routing`, { enabled: true });
    await refused();
    expect(await openHolds([id])).toHaveLength(1);
    expect(await attempts(accounts)).toHaveLength(1);
    await w.retire(poolId);
  });
});
