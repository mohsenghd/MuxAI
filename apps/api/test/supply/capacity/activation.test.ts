// Putting a bundle account into service through the inventory's own routes, against the real gate:
// refused, confirmed, accepted, and stopped again when the confirmation is over (D-P3-6).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  SUPPLY_CAPACITY_PORT,
  type SupplyAccountDto,
  type SupplyCapacityPort,
  type SupplyConnectionDto,
  type SupplyOverageDto,
} from '@muxai/contracts';
import {
  SUPPLY_BALANCE_PORT,
  type SupplyBalancePort,
} from '../../../src/domains/supply/economics/balance-port.ts';
import { AccountsService } from '../../../src/domains/supply/inventory/accounts.service.ts';
import {
  apiKey,
  approved,
  DAY,
  newAccount,
  startInventory,
  term,
  unique,
  type Inventory,
} from '../inventory/harness.ts';
import { request } from './harness.ts';

const HOUR = 3_600_000;
const MODEL = `synthetic-${randomUUID().slice(0, 8)}`;

let i: Inventory;
let capacity: SupplyCapacityPort;
beforeAll(async () => {
  i = await startInventory();
  capacity = i.t.app.get<SupplyCapacityPort>(SUPPLY_CAPACITY_PORT);
  // Only the seller is replaced; every area of the platform is the real one.
  Object.assign(i.t.app.get(AccountsService), {
    capacity,
    connection: {
      checkConnection: () => Promise.resolve({ ok: true, status: 'VERIFIED', checkedAt: i.at(0) }),
      fetchQuota: () => Promise.resolve({ supported: false, reason: 'no report' }),
      fetchBalance: () => Promise.resolve({ supported: false, reason: 'no report' }),
    },
  });
  i.t.env.OPERATOR_SECOND_FACTOR = 'optional';
  await i.t.db.aiModel.create({
    data: { id: MODEL, displayName: 'Synthetic', capabilities: {}, demo: true },
  });
});
afterAll(async () => {
  expect(await capacity.invariants()).toEqual([]);
  await i.t.app.close();
});

/** A connection with one model, and an account of it that is READY. */
async function ready(exclusiveUse: boolean) {
  const agreement = await approved(i, { exclusiveUse });
  const connection = await i.ok<SupplyConnectionDto>('POST', '/connections', {
    name: unique('Connection'),
    agreementId: agreement.id,
    profileId: 'synthetic-contracted-bundle',
    profileVersion: 1,
    commercialMode: 'BUNDLE',
    accessMethod: 'PROGRAMMATIC_CREDENTIAL',
  });
  await i.ok('PUT', `/connections/${connection.id}/models`, {
    models: [{ modelId: MODEL, upstreamModel: 'synthetic-bundle-chat', enabled: true }],
  });
  const { id } = await newAccount(i, agreement.id, {
    providerId: connection.id,
    supplierAccountReference: unique('org'),
  });
  await i.ok('PUT', `/accounts/${id}/credential`, apiKey());
  await i.ok('POST', `/accounts/${id}/terms`, term(i));
  await i.ok('POST', `/accounts/${id}/verify`);
  return { id, connectionId: connection.id };
}
const overage = (id: string) => i.ok<SupplyOverageDto>('GET', `/accounts/${id}/overage`);
const activate = { to: 'ACTIVE', reason: 'ready to serve' };
const refusalOf = async (path: string, body: object) =>
  (await i.fails(409, 'POST', path, body)).details?.reason;
const reserve = (accountId: string, providerId: string) => {
  const input = request(accountId, { modelId: MODEL });
  return capacity.reserve({ ...input, source: { ...input.source, providerId } });
};

it('serves a bundle account only while the seller is confirmed to stop', async () => {
  const { id, connectionId } = await ready(false);
  const blocked = (gaps: string) => ({
    code: 'OVERAGE_CONTROL',
    params: { accountId: id, gaps },
  });
  const all = 'NO_SUPPLIER_HARD_STOP,NO_BOUNDING_QUOTA,NOT_EXCLUSIVE_USE';
  expect(await refusalOf(`/accounts/${id}/transition`, activate)).toEqual(blocked(all));
  expect(await refusalOf(`/accounts/${id}/routing`, { enabled: true })).toEqual(blocked(all));
  expect((await overage(id)).gaps).toEqual(all.split(','));

  // A confirmed stop does not replace a limit that ends with the bundle.
  const confirmation = (kind: 'HARD_STOP_ENABLED' | 'SELLER_BALANCE') => ({
    kind,
    asOf: i.at(0),
    reason: 'read at the seller',
    ...(kind === 'SELLER_BALANCE'
      ? {
          balances: [{ currency: 'USD', total: '0' }],
          exposure: '0',
          noAutoRecharge: true,
          noCreditLine: true,
          noOtherUse: true,
        }
      : {}),
  });
  const confirm = (kind: 'HARD_STOP_ENABLED' | 'SELLER_BALANCE') =>
    i.ok('POST', `/accounts/${id}/overage/confirmations`, confirmation(kind));
  await confirm('SELLER_BALANCE');
  expect(await refusalOf(`/accounts/${id}/transition`, activate)).toEqual(
    blocked('NO_BOUNDING_QUOTA'),
  );
  await i.ok('POST', '/quota-definitions', {
    scope: 'ACCOUNT',
    scopeId: id,
    unit: 'TOKENS_TOTAL',
    window: { kind: 'FIXED', renews: false, anchorAt: i.at(-DAY), seconds: 90 * 86_400 },
    allowance: '100000',
  });
  expect((await overage(id)).gaps).toEqual([]);
  await i.ok('POST', `/connections/${connectionId}/enabled`, { enabled: true });
  await i.ok('POST', `/accounts/${id}/transition`, activate);
  await i.ok('POST', `/accounts/${id}/routing`, { enabled: true });
  const served = await reserve(id, connectionId);
  expect(served.ok).toBe(true);
  if (served.ok) await capacity.release(served.reservationId, 'test');

  await i.advance(24 * HOUR);
  expect(await reserve(id, connectionId)).toMatchObject({
    ok: false,
    reason: 'overage_uncontrolled',
  });
  const left = 'NO_SUPPLIER_HARD_STOP,STALE_SNAPSHOT_ALLOWED,NOT_EXCLUSIVE_USE';
  expect((await overage(id)).gaps).toEqual(left.split(','));
  await i.ok('POST', `/accounts/${id}/routing`, { enabled: false });
  expect(await refusalOf(`/accounts/${id}/routing`, { enabled: true })).toEqual(blocked(left));

  // The seller's own switch is as good; withdrawing it stops at once.
  await confirm('HARD_STOP_ENABLED');
  await i.ok('POST', `/accounts/${id}/routing`, { enabled: true });
  const waiting = await reserve(id, connectionId);
  expect(waiting.ok).toBe(true);
  await i.ok('POST', `/accounts/${id}/overage/withdraw`, {
    kind: 'HARD_STOP_ENABLED',
    reason: 'the switch is off',
  });
  if (waiting.ok) {
    expect(await capacity.markDispatched(waiting.reservationId)).toBe(false);
    await capacity.release(waiting.reservationId, 'not sent');
  }
  expect(await reserve(id, connectionId)).toMatchObject({ reason: 'overage_uncontrolled' });
  const { state } = await i.ok<SupplyAccountDto>('GET', `/accounts/${id}`);
  expect(state).toBe('ACTIVE'); // stopped by the gate, not by a change of its state
});

it('judges the balance the seller reported in the activation as in every request', async () => {
  const { id, connectionId } = await ready(true);
  await i.ok('POST', '/quota-definitions', {
    scope: 'ACCOUNT',
    scopeId: id,
    unit: 'TOKENS_TOTAL',
    window: { kind: 'FIXED', renews: false, anchorAt: i.at(-DAY), seconds: 90 * 86_400 },
    allowance: '100000',
  });
  const balances = i.t.app.get<SupplyBalancePort>(SUPPLY_BALANCE_PORT);
  const reported = (total: string) =>
    balances.record(id, {
      source: 'supplier',
      reportedAt: i.at(0),
      available: true,
      balances: [{ currency: 'USD', total, granted: null, toppedUp: null }],
    });
  await i.ok('POST', `/connections/${connectionId}/enabled`, { enabled: true });
  await i.ok('POST', `/accounts/${id}/overage/confirmations`, {
    kind: 'SELLER_BALANCE',
    balances: [{ currency: 'USD', total: '0' }],
    exposure: '0',
    noAutoRecharge: true,
    noCreditLine: true,
    noOtherUse: true,
    asOf: i.at(0),
    reason: 'read at the seller',
  });
  await i.advance(HOUR);
  await reported('12.50');
  expect(await refusalOf(`/accounts/${id}/transition`, activate)).toEqual({
    code: 'OVERAGE_CONTROL',
    params: { accountId: id, gaps: 'NO_SUPPLIER_HARD_STOP,STALE_SNAPSHOT_ALLOWED' },
  });
  expect(await reserve(id, connectionId)).toMatchObject({ reason: 'overage_uncontrolled' });
  await i.advance(HOUR);
  await reported('0.00');
  await i.ok('POST', `/accounts/${id}/transition`, activate);
  const served = await reserve(id, connectionId);
  expect(served.ok).toBe(true);
  if (served.ok) await capacity.release(served.reservationId, 'test');
});
