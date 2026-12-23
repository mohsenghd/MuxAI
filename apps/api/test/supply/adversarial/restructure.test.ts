// Changing the structure around a limit or a hold until it no longer applies: subgroups, archived
// accounts, keys that move on, and edits that pass each other. The supplier's group allowance and
// its decisions follow its own account, wherever MuxAI files it.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Gate } from './overlap.ts';
import { structure } from './structure.ts';
import { MODEL, World, type Customer } from './world.ts';

let w: World;
let customer: Customer;
let gate: Gate;
beforeAll(async () => {
  w = await World.start();
  customer = await w.customer();
  gate = await Gate.open(w.t.env.DATABASE_URL);
});
afterEach(async () => {
  await w.control.faults({});
  await w.retireAll();
});
afterAll(async () => {
  await gate.close();
  await w.stop();
});

const { served, group, parent, move, nested, bare, takeOver, archive } = structure(() => ({
  w,
  customer,
}));

// No limit on the account itself: its own usage would refuse the new account for another reason.
describe('archive the account, take its group from under the limit, give the key to a new one', () => {
  it('does not leave a used-up limit behind', async () => {
    const it = await nested('2', []);
    expect([await served(), await served(), await served()]).toEqual([true, true, false]);
    await w.ok('POST', `/accounts/${it.id}/archive`, { reason: 'filed wrongly' });
    await parent(it.sub, null);
    await takeOver(it);
    expect([await served(), await w.accepted([it.id])]).toEqual([false, 2]);
  });

  it('does not leave a hold behind', async () => {
    const it = await nested('100', []);
    expect(await served()).toBe(true);
    await w.ok('POST', '/holds', { scope: 'QUOTA_GROUP', scopeId: it.top, detail: 'they called' });
    await w.ok('POST', `/accounts/${it.id}/archive`, { reason: 'filed wrongly' });
    await parent(it.sub, null);
    await takeOver(it);
    expect([await served(), await w.accepted([it.id])]).toEqual([false, 1]);
  });

  it('is refused as long as the group stays where it was', async () => {
    const it = await nested('2', []);
    expect([await served(), await served(), await served()]).toEqual([true, true, false]);
    await w.ok('POST', `/accounts/${it.id}/archive`, { reason: 'filed wrongly' });
    expect(await takeOver(it)).toBe(409);
    expect([await served(), await w.accepted([it.id])]).toEqual([false, 2]);
  });
});

describe('the archived account and the edits around it, another way', () => {
  const used = async (it: { id: string }) => {
    expect([await served(), await served(), await served()]).toEqual([true, true, false]);
    await archive(it.id);
  };

  it('two levels down: neither level leaves the limit', async () => {
    const it = await nested('2', []);
    const deep = await group(it.agreementId, it.sub);
    expect((await move(it.id, deep)).statusCode).toBe(200);
    await used(it);
    expect((await parent(it.sub, null)).statusCode).toBe(409);
    expect((await parent(deep, null)).statusCode).toBe(409);
    // One level up inside the family keeps the limit; the key does not come free by it.
    expect((await parent(deep, it.top)).statusCode).toBe(200);
    expect(await takeOver(it)).toBe(409);
    expect([await served(), await w.accepted([it.id])]).toEqual([false, 2]);
  });

  it('a limit of its own, used up, stays with it after its group has left', async () => {
    const it = await nested('100', [{ allowance: '2' }]);
    await used(it);
    await parent(it.sub, null);
    expect(await takeOver(it)).toBe(409);
    expect([await served(), await w.accepted([it.id])]).toEqual([false, 2]);
  });

  it('all accounts of the group archived, then the group under another used-up parent', async () => {
    const it = await nested('2', []);
    const other = await nested('1', []);
    const second = await w.account({
      agreementId: it.agreementId,
      poolId: it.poolId,
      quota: [],
      account: { quotaGroupId: it.sub },
    });
    // `other` is another agreement: only a parent of the same agreement is possible.
    expect((await parent(it.sub, other.top)).statusCode).toBe(400);
    const top2 = await group(it.agreementId);
    await w.quota(top2, { allowance: '1' }, 'QUOTA_GROUP');
    await archive(other.id);
    expect([await served(), await served(), await served()]).toEqual([true, true, false]);
    await archive(it.id);
    await archive(second);
    expect((await parent(it.sub, top2)).statusCode).toBe(409);
    expect((await parent(it.sub, null)).statusCode).toBe(409);
    expect(await takeOver(it)).toBe(409);
    expect([await served(), await w.accepted([it.id, second])]).toEqual([false, 2]);
  });

  it.each(['set from the start', 'given up before it was archived'])(
    'its reference, %s, does not come free',
    async (how) => {
      const supplierAccountReference = `acct-${randomUUID()}`;
      const it = await nested('2', [], { supplierAccountReference });
      if (how !== 'set from the start')
        await w.ok('PATCH', `/accounts/${it.id}`, { supplierAccountReference: null });
      await used(it);
      expect((await parent(it.sub, null)).statusCode).toBe(409);
      const outside = await bare(it);
      const claim = await w.raw('PATCH', `/accounts/${outside}`, { supplierAccountReference });
      expect(claim.statusCode).toBe(409);
      // With a move into the limit in the same edit, or created there: only if the limit binds.
      const both = await w.raw('PATCH', `/accounts/${outside}`, {
        supplierAccountReference,
        quotaGroupId: it.top,
      });
      expect(both.statusCode).toBe(409);
      const inside = await bare(it, { quotaGroupId: it.top });
      const leaving = { supplierAccountReference, quotaGroupId: null };
      expect((await w.raw('PATCH', `/accounts/${inside}`, leaving)).statusCode).toBe(409);
    },
  );

  it('there is no way back from the archive', async () => {
    const it = await nested('2', []);
    await used(it);
    for (const to of ['ACTIVE', 'READY', 'MAINTENANCE', 'DISABLED', 'PENDING_SETUP'])
      expect(
        (await w.raw('POST', `/accounts/${it.id}/transition`, { to, reason: 'by mistake' }))
          .statusCode,
        to,
      ).toBeGreaterThanOrEqual(400);
    expect((await move(it.id, null)).statusCode).toBe(409);
    expect((await w.t.db.supplyAccount.findUniqueOrThrow({ where: { id: it.id } })).state).toBe(
      'ARCHIVED',
    );
  });
});

describe('an account enters a subgroup while that subgroup leaves the limit', () => {
  // Each edit alone is allowed: the account stays below the limit, and the subgroup has no member.
  it.each(['the account first', 'the subgroup first'])(
    '%s: the limit still binds',
    async (order) => {
      const it = await nested('2', [{ allowance: '100' }]);
      const other = await group(it.agreementId, it.top);
      expect([await served(), await served(), await served()]).toEqual([true, true, false]);
      const enter = () => move(it.id, other);
      const leave = () => parent(other, null);
      if (order === 'the account first')
        await gate.overlap(
          ['supply_accounts', 'UPDATE', 'OLD.quota_group_id IS DISTINCT FROM NEW.quota_group_id'],
          enter,
          leave,
        );
      else
        await gate.overlap(
          [
            'supply_quota_groups',
            'UPDATE',
            'OLD.parent_group_id IS DISTINCT FROM NEW.parent_group_id',
          ],
          leave,
          enter,
        );
      expect([await served(), await w.accepted([it.id])]).toEqual([false, 2]);
    },
  );
});

it('a request that waits to be sent is stopped by a hold above the group its account joined since', async () => {
  const agreementId = await w.agreement(await w.supplierId());
  const poolId = await w.pool([customer.workspaceId]);
  const id = await w.account({ agreementId, poolId });
  const above = await group(agreementId);
  const joined = await group(agreementId, above);
  const held = await w.capacity.reserve({
    requestId: randomUUID(),
    attempt: 1,
    source: {
      providerId: w.providerId,
      routeId: 'route',
      accountId: id,
      poolId,
      agreementId,
      supplyType: 'SUBSCRIPTION_CAPACITY',
      costBasis: 'FIXED_CAPACITY',
    } as Parameters<typeof w.capacity.reserve>[0]['source'],
    modelId: MODEL,
    workspaceId: customer.workspaceId,
    estimate: { requests: 1, inputTokens: 10, maxOutputTokens: 10 },
    holdForMs: 60_000,
  });
  if (!held.ok) throw new Error(held.reason);
  expect((await move(id, joined)).statusCode).toBe(200);
  await w.ok('POST', '/holds', { scope: 'QUOTA_GROUP', scopeId: above, detail: 'they called' });
  const sent = await w.capacity.markDispatched(held.reservationId);
  await w.capacity.settle({
    reservationId: held.reservationId,
    usage: null,
    reachedProvider: false,
    definitiveError: false,
  });
  expect(sent).toBe(false);
  expect(await w.differences()).toEqual([]);
});

it('everything at once in one family of groups: nobody waits for ever and the books stay exact', async () => {
  const agreementId = await w.agreement(await w.supplierId());
  const poolId = await w.pool([customer.workspaceId]);
  const top = await group(agreementId);
  await w.quota(top, { allowance: '100000' }, 'QUOTA_GROUP');
  const groups = [await group(agreementId, top), await group(agreementId, top), top];
  const accounts: string[] = [];
  for (let i = 0; i < 6; i += 1)
    accounts.push(
      await w.account({ agreementId, poolId, account: { quotaGroupId: groups[i % 3] } }),
    );
  const deadlocks = async () => {
    const [row] = await w.t.db.$queryRaw<{ n: number }[]>`
      SELECT deadlocks::int AS n FROM pg_stat_database WHERE datname = current_database()`;
    return row!.n;
  };
  const before = await deadlocks();
  const statuses: Record<string, number> = {};
  const seen = async (what: string, call: Promise<{ statusCode: number }>) => {
    const key = `${what} ${(await call).statusCode}`;
    statuses[key] = (statuses[key] ?? 0) + 1;
  };
  const hold = async (scope: string, scopeId: string) => {
    const res = await w.raw('POST', '/holds', { scope, scopeId, detail: 'they called' });
    await seen('hold', Promise.resolve(res));
    const { id } = res.json<{ data: { id: string } }>().data;
    await seen('lift', w.raw('POST', `/holds/${id}/lift`, { reason: 'reviewed with them' }));
  };
  for (let round = 0; round < 8; round += 1) {
    const work: Promise<void>[] = [];
    for (const [i, id] of accounts.entries()) {
      work.push(seen('chat', w.chat(customer)), seen('chat', w.chat(customer)));
      // Half of them go down the list of groups while the other half goes up.
      const to = groups[(i % 2 === 0 ? round + i : 60 - round - i) % 3]!;
      work.push(seen('move', move(id, to)));
    }
    work.push(
      seen('parent', parent(groups[0]!, groups[round % 2 === 0 ? 1 : 2]!)),
      seen('parent', parent(groups[1]!, round % 2 === 0 ? top : null)),
      hold('ACCOUNT', accounts[round % 6]!),
      hold('QUOTA_GROUP', groups[round % 3]!),
    );
    await Promise.all(work);
  }
  const failures = Object.keys(statuses).filter(
    (key) => key.endsWith(' 500') || !/ (2\d\d|409|503)$/.test(key),
  );
  expect(failures, JSON.stringify(statuses)).toEqual([]);
  // Otherwise the hunt has not met anybody.
  expect(statuses['move 200'], JSON.stringify(statuses)).toBeGreaterThan(0);
  expect(statuses['chat 200']).toBeGreaterThan(0);
  expect(await deadlocks()).toBe(before);
  await w.expectClosedBooks(customer, accounts);
}, 120_000);
