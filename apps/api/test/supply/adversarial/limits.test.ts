// Tests 4, 5 and 6 through the front door: hundreds of parallel customer requests against capacity
// that covers a fraction of them. The supplier counts on its own; its count is the judge.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { WindowSpec } from '../../../../../tests/fixtures/synthetic-supplier/src/index.ts';
import { supplierName, World, type Customer } from './world.ts';

const PARALLEL = 200;
let w: World;
let customer: Customer;
beforeAll(async () => {
  w = await World.start();
  customer = await w.customer();
});
afterAll(async () => {
  await w.stop();
});

/** One hour old, so no run of this file crosses a window boundary. */
const anchor = new Date(Date.now() - 3_600_000).toISOString();
const quota = (allowance: number, unit = 'REQUESTS') => ({
  allowance: String(allowance),
  unit,
  extra: { window: { kind: 'FIXED', seconds: 86_400, anchorAt: anchor } },
});
const theirs = (allowance: number, unit: WindowSpec['unit'] = 'REQUESTS'): WindowSpec => ({
  key: `w-${randomUUID()}`,
  unit,
  allowance,
  kind: 'FIXED',
  sizeSeconds: 86_400,
  anchor,
});

async function burst(count = PARALLEL, extra: (i: number) => object = () => ({})) {
  const answers = await Promise.all(
    Array.from({ length: count }, (_, i) => w.chat(customer, extra(i))),
  );
  const served = answers.filter((res) => res.statusCode === 200);
  for (const refused of answers.filter((res) => res.statusCode !== 200))
    expect([429, 503], refused.body).toContain(refused.statusCode);
  return { served: served.map((res) => String(res.headers['x-request-id'])), answers };
}

async function chargedOnce(served: string[], workspaceId = customer.workspaceId) {
  const records = await w.t.db.usageRecord.findMany({
    where: { workspaceId, charged: { gt: 0n } },
    select: { requestId: true },
  });
  const charged = records.map((record) => record.requestId);
  expect(new Set(charged).size).toBe(charged.length);
  for (const id of served) expect(charged).toContain(id);
}

it('Test 4: never passes a request limit, in twenty bursts', async () => {
  for (let run = 0; run < 20; run += 1) {
    const { poolId, accounts } = await w.supply(customer, 2, {
      quota: [quota(15)],
      supplier: { windows: [theirs(15)] },
    });
    const { served } = await burst();
    expect(await w.accepted(accounts), `run ${run}`).toBe(30);
    expect(served).toHaveLength(30);
    for (const id of accounts) {
      const { windows, rejectedQuota } = await w.supplierSide(id);
      // Nothing was even tried that the supplier would have had to refuse.
      expect({ peak: windows[0]!.peak, rejectedQuota }).toEqual({ peak: 15, rejectedQuota: 0 });
    }
    const states = await w.reservations(accounts);
    expect(states.filter((r) => r.state === 'SETTLED')).toHaveLength(30);
    await chargedOnce(served);
    await w.expectClosedBooks(customer, accounts);
    await w.retire(poolId);
  }
}, 600_000);

it('Test 4: never passes a token limit when requests differ in size', async () => {
  for (let run = 0; run < 5; run += 1) {
    const { poolId, accounts } = await w.supply(customer, 1, {
      quota: [quota(3_000, 'TOKENS_TOTAL')],
      supplier: { windows: [theirs(3_000, 'TOKENS_TOTAL')], responseTokens: 90 },
    });
    const { served } = await burst(PARALLEL, (i) => ({
      max_tokens: 10 + ((i * 37) % 180),
      stream: i % 2 === 0,
    }));
    expect(served.length).toBeGreaterThan(5);
    const { windows, rejectedQuota } = await w.supplierSide(accounts[0]!);
    expect(windows[0]!.peak).toBeLessThanOrEqual(3_000);
    expect(rejectedQuota).toBe(0);
    const view = (await w.capacity.availability(accounts)).get(accounts[0]!);
    expect(view?.windows[0]?.consumed).toBe(BigInt(windows[0]!.consumed));
    await w.expectClosedBooks(customer, accounts);
    await w.retire(poolId);
  }
}, 300_000);

it('Test 5: a limit shared by three accounts counts once', async () => {
  for (let run = 0; run < 5; run += 1) {
    const supplierId = await w.supplierId();
    const agreementId = await w.agreement(supplierId);
    const poolId = await w.pool([customer.workspaceId]);
    const { id: quotaGroupId } = await w.ok('POST', '/quota-groups', { agreementId, name: 'G' });
    await w.quota(quotaGroupId, quota(20), 'QUOTA_GROUP');
    const group = { id: `g${supplierName(quotaGroupId)}`, windows: [theirs(20)] };
    const accounts: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      accounts.push(
        await w.account({
          agreementId,
          poolId,
          account: { quotaGroupId },
          quota: [quota(100)],
          groups: i === 0 ? [group] : undefined,
          supplier: { groupId: group.id },
        }),
      );
    }
    const { served } = await burst();
    expect(served).toHaveLength(20);
    const theirGroup = (await w.control.state()).groups.find((g) => g.id === group.id);
    expect(theirGroup).toMatchObject({ accepted: 20, rejectedQuota: 0 });
    expect(theirGroup?.windows[0]?.peak).toBe(20);
    await w.expectClosedBooks(customer, accounts);
    await w.retire(poolId);
  }
}, 300_000);

it('keeps the concurrency an account, a group and a pool allow', async () => {
  const supplierId = await w.supplierId();
  const agreementId = await w.agreement(supplierId);
  const poolId = await w.pool([customer.workspaceId], { maxConcurrency: 5 });
  const { id: quotaGroupId } = await w.ok('POST', '/quota-groups', {
    agreementId,
    name: 'G',
    maxConcurrency: 4,
  });
  const group = { id: `g${supplierName(quotaGroupId)}`, concurrency: 4 };
  const accounts = [
    await w.account({
      agreementId,
      poolId,
      account: { quotaGroupId, maxConcurrency: 3 },
      groups: [group],
      supplier: { groupId: group.id, concurrency: 3 },
      quota: [quota(1_000)],
    }),
    await w.account({
      agreementId,
      poolId,
      account: { quotaGroupId, maxConcurrency: 3 },
      supplier: { groupId: group.id, concurrency: 3 },
      quota: [quota(1_000)],
    }),
    await w.account({ agreementId, poolId, quota: [quota(1_000)] }),
  ];
  await w.control.faults({ latencyMs: { min: 5, max: 40 } });
  for (let run = 0; run < 5; run += 1) expect((await burst(80)).served.length).toBeGreaterThan(0);
  await w.control.faults({});
  const { groups } = await w.control.state();
  expect(groups.find((g) => g.id === group.id)).toMatchObject({
    rejectedConcurrency: 0,
    inFlight: 0,
  });
  for (const id of accounts.slice(0, 2)) {
    const side = await w.supplierSide(id);
    expect(side.rejectedConcurrency).toBe(0);
    expect(side.peakInFlight).toBeLessThanOrEqual(3);
  }
  await w.expectClosedBooks(customer, accounts);
  await w.retire(poolId);
}, 120_000);

it('Test 6: distributes over equal accounts and never sends one of them everything', async () => {
  const { poolId, accounts } = await w.supply(customer, 4, { quota: [quota(1_000)] });
  const { served } = await burst();
  expect(served).toHaveLength(PARALLEL);
  const shares = await Promise.all(accounts.map(async (id) => (await w.supplierSide(id)).accepted));
  expect(shares.reduce((sum, share) => sum + share, 0)).toBe(PARALLEL);
  expect(Math.max(...shares) - Math.min(...shares)).toBeLessThanOrEqual(PARALLEL / 10);
  await chargedOnce(served);
  await w.expectClosedBooks(customer, accounts);
  await w.retire(poolId);
}, 120_000);
