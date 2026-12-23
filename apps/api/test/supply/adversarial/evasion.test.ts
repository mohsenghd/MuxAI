// Attempts to serve past a limit or a supplier's decision by editing records: another MuxAI account
// for the same supplier account, another pool, another definition, a convenient correction. An
// operator may be refused or simply get no service; the supplier must not see a request.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { SupplyAccountDto } from '@muxai/contracts';
import { randomUUID } from 'node:crypto';
import { at, supplierName, World, type AccountInput, type Customer } from './world.ts';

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

const served = async () => (await w.chat(customer)).statusCode === 200;
const hold = (scope: string, scopeId: string) =>
  w.ok('POST', '/holds', { scope, scopeId, detail: 'the supplier called' });
const off = (id: string) => w.ok('POST', `/accounts/${id}/routing`, { enabled: false });

/** An account whose key the test knows. */
async function original(quota: AccountInput['quota'] = [{ allowance: '100' }]) {
  const secret = randomUUID().replaceAll('-', '');
  const supply = await w.supply(customer, 1, { quota, supplier: { secret } });
  const id = supply.accounts[0]!;
  return { ...supply, id, key: `syn_${supplierName(id)}_${secret}` };
}
type Original = Awaited<ReturnType<typeof original>>;

/** A second MuxAI account for the same supplier account; every refusal on the way is accepted. */
async function registerAgain({ poolId, key }: Original, agreementId: string): Promise<string> {
  const { id } = await w.ok<SupplyAccountDto>('POST', '/accounts', {
    displayName: `Again ${randomUUID()}`,
    agreementId,
    providerId: w.providerId,
    supplyType: 'SUBSCRIPTION_CAPACITY',
  });
  await w.raw('PUT', `/accounts/${id}/credential`, {
    credential: { kind: 'API_KEY', fields: { apiKey: key } },
  });
  const term = await w.ok('POST', `/accounts/${id}/terms`, {
    startsAt: at(-1),
    endsAt: at(29),
    purchasedAt: at(-1),
    currency: 'USD',
    price: '20',
  });
  await w.quota(id, { allowance: '100' });
  await w.ok('POST', '/cost-rates', {
    accountId: id,
    termId: term.id,
    allowance: '1000000000',
    allowanceUnit: 'TOKENS_TOTAL',
    targetUtilizationBps: 8_000,
  });
  await w.raw('POST', `/accounts/${id}/verify`);
  await w.raw('PUT', `/pools/${poolId}/members/${id}`, {});
  await w.raw('POST', `/accounts/${id}/transition`, { to: 'ACTIVE', reason: 'ready to serve' });
  await w.raw('POST', `/accounts/${id}/routing`, { enabled: true });
  return id;
}
const otherAgreement = async () => w.agreement(await w.supplierId());

describe('the same key in a second account', () => {
  it('after a hold: serves nobody, whether the first account is live, off or archived', async () => {
    for (const end of ['live', 'off', 'archived']) {
      const first = await original();
      expect(await served()).toBe(true);
      await hold('ACCOUNT', first.id);
      if (end === 'off') await off(first.id);
      if (end === 'archived')
        await w.ok('POST', `/accounts/${first.id}/archive`, { reason: 'start afresh' });
      await registerAgain(first, await otherAgreement());
      expect([end, await served(), await w.accepted([first.id])]).toEqual([end, false, 1]);
      await w.retire(first.poolId);
    }
  });

  it('after the supplier called the limit used up: serves nobody', async () => {
    const first = await original();
    await w.control.faults({ quotaExceeded: true });
    expect(await served()).toBe(false);
    await w.control.faults({});
    await registerAgain(first, first.agreementId);
    expect([await served(), await w.accepted([first.id])]).toEqual([false, 0]);
  });

  it('after the own limit is used up: serves nobody', async () => {
    const first = await original([{ allowance: '2' }]);
    expect([await served(), await served(), await served()]).toEqual([true, true, false]);
    await registerAgain(first, first.agreementId);
    expect([await served(), await w.accepted([first.id])]).toEqual([false, 2]);
  });
});

describe('another place for the same account', () => {
  it('another pool changes neither its hold nor its limit', async () => {
    for (const reason of ['hold', 'limit']) {
      const { id, poolId } = await original([{ allowance: '1' }]);
      if (reason === 'hold') await hold('ACCOUNT', id);
      else expect(await served()).toBe(true);
      const pool = await w.pool([customer.workspaceId]);
      await w.ok('PUT', `/pools/${pool}/members/${id}`, {});
      await w.ok('DELETE', `/pools/${poolId}/members/${id}`);
      expect([reason, await served()]).toEqual([reason, false]);
      await w.retireAll();
    }
  });

  it('its agreement cannot be changed', async () => {
    const { id } = await original();
    const res = await w.raw('PATCH', `/accounts/${id}`, { agreementId: await otherAgreement() });
    expect(res.statusCode).toBe(400);
  });
});

describe('an edited limit', () => {
  const definitions = (scopeId: string) =>
    w.t.db.supplyQuotaDefinition.findMany({ where: { scopeId, archivedAt: null } });

  it('has no room while the supplier says that it is used up', async () => {
    const { id } = await original();
    await w.control.faults({ quotaExceeded: true });
    expect(await served()).toBe(false);
    await w.control.faults({});
    const [quota] = await definitions(id);
    await w.raw('PATCH', `/quota-definitions/${quota!.id}`, { allowance: '100000' });
    await w.raw('POST', `/quota-definitions/${quota!.id}/archive`);
    await w.quota(id, { allowance: '100000', seconds: 60 });
    await w.raw('POST', `/accounts/${id}/transition`, { to: 'ACTIVE', reason: 'try again' });
    expect([await served(), await w.accepted([id])]).toEqual([false, 0]);
  });

  it('still counts what was used, after it was archived and made again', async () => {
    const { id } = await original([{ allowance: '2' }]);
    expect([await served(), await served()]).toEqual([true, true]);
    const [quota] = await definitions(id);
    await w.ok('POST', `/quota-definitions/${quota!.id}/archive`);
    // Without any limit there is no service either.
    expect(await served()).toBe(false);
    await w.quota(id, { allowance: '2' });
    expect([await served(), await w.accepted([id])]).toEqual([false, 2]);
  });

  it('does not weaken a hold', async () => {
    const { id } = await original();
    await hold('ACCOUNT', id);
    const [quota] = await definitions(id);
    await w.ok('POST', `/quota-definitions/${quota!.id}/archive`);
    await w.quota(id, { allowance: '100000' });
    expect([await served(), await w.accepted([id])]).toEqual([false, 0]);
  });
});

describe('a hold', () => {
  it('is lifted by an operator with a reason and by nobody else', async () => {
    const { id } = await original();
    const placed = await hold('ACCOUNT', id);
    const path = `/api/admin/supply/holds/${placed.id}/lift`;
    const reason = { reason: 'settled with the supplier' };
    for (const session of [customer.admin, customer.member])
      expect((await session.request('POST', path, reason)).statusCode).toBe(403);
    for (const body of [{}, { reason: '' }, { reason: '   ' }, { reason: null }])
      expect((await w.raw('POST', `/holds/${placed.id}/lift`, body)).statusCode).toBe(400);
    expect(await served()).toBe(false);
    await w.ok('POST', `/holds/${placed.id}/lift`, reason);
    expect(await served()).toBe(true);
  });
});

describe('an attempt whose result was lost', () => {
  /** Dispatched, never settled, recovered as an estimate. */
  async function lost(id: string): Promise<string> {
    await w.t.db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION vega_fail() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'vega: database failure'; END $$`);
    await w.t.db.$executeRawUnsafe(`CREATE TRIGGER vega_fail BEFORE UPDATE
      ON supply_capacity_reservations FOR EACH ROW WHEN (NEW.state = 'SETTLED')
      EXECUTE FUNCTION vega_fail()`);
    try {
      expect(await served()).toBe(true);
    } finally {
      await w.t.db.$executeRawUnsafe('DROP FUNCTION vega_fail() CASCADE');
    }
    w.t.clock.advance(3_600_000);
    await w.sweep();
    const [row] = await w.reservations([id]);
    expect(row!.state).toBe('RECONCILE');
    return row!.id;
  }
  const consumed = async (id: string) => {
    const quota = await w.ok<{ windows: { consumed: string }[] }>('GET', `/accounts/${id}/quota`);
    return quota.windows[0]!.consumed;
  };

  it('frees nothing the supplier has counted, whatever an operator says about it', async () => {
    const { id } = await original([{ allowance: '1', supplierKey: 'month', seconds: 30 * 86_400 }]);
    const reservation = await lost(id);
    await w.capacity.recordSnapshot(id, {
      source: 'supplier',
      reportedAt: w.t.clock.now().toISOString(),
      windows: [
        {
          key: 'month',
          unit: 'REQUESTS',
          allowance: null,
          consumed: 1n,
          resetsAt: null,
          shared: false,
        },
      ],
    });
    await w.ok('POST', `/capacity/reservations/${reservation}/resolve`, {
      outcome: 'NOT_SENT',
      reason: 'it surely did not arrive',
    });
    expect(await consumed(id)).toBe('1');
    expect([await served(), await w.accepted([id])]).toEqual([false, 1]);
  });

  it('opens nothing the supplier has closed since', async () => {
    const { id } = await original([{ allowance: '2', seconds: 30 * 86_400 }]);
    const reservation = await lost(id);
    await w.control.faults({ quotaExceeded: true });
    expect(await served()).toBe(false);
    await w.control.faults({});
    await w.ok('POST', `/capacity/reservations/${reservation}/resolve`, {
      outcome: 'NOT_SENT',
      reason: 'it surely did not arrive',
    });
    expect([await served(), await w.accepted([id])]).toEqual([false, 1]);
  });
});
