// (b) The stop on the seller's side: what was confirmed runs out, is withdrawn, or is contradicted by
// the seller while requests are on their way, and caps change under requests in flight.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  atMuxai,
  atSeller,
  confirmStop,
  contracted,
  expectOneTruth,
  recover,
  syntheticModel,
  type Contracted,
} from './contracted-world.ts';
import {
  SUPPLY_BALANCE_PORT,
  type SupplyBalancePort,
} from '../../../src/domains/supply/economics/balance-port.ts';
import { World, type Customer } from './world.ts';

const HOUR = 3_600_000;
let w: World;
let customer: Customer;
let modelId: string;

beforeAll(async () => {
  w = await World.start();
  customer = await w.customer();
});
afterAll(() => w?.stop());
beforeEach(async () => {
  await w.control.contracted.faults({});
  await w.retireAll();
  modelId = await syntheticModel(w);
});
afterEach(() => {
  vi.restoreAllMocks();
  w.t.clock.reset();
});

const chat = (extra: object = {}) => w.chat(customer, { model: modelId, ...extra });
const make = (extra: Partial<Parameters<typeof contracted>[1]> = {}) =>
  contracted(w, {
    customers: [customer],
    modelId,
    bundle: 5_000,
    // This seller goes on charging when nothing stops it.
    seller: { overflow: { enabled: true, pricePerUnitNanoUsd: '20' } },
    ...extra,
  });
const now = (ms = 0) => new Date(w.t.clock.now().getTime() + ms).toISOString();
const zero = (extra: object = {}) => ({
  kind: 'SELLER_BALANCE',
  balances: [{ currency: 'USD', total: '0' }],
  exposure: '0',
  noAutoRecharge: true,
  noCreditLine: true,
  noOtherUse: true,
  asOf: now(),
  reason: 'read on the page of the seller',
  ...extra,
});
const confirm = (accountId: string, body: object) =>
  w.raw('POST', `/accounts/${accountId}/overage/confirmations`, body);
const withdraw = (accountId: string, kind = 'HARD_STOP_ENABLED') =>
  w.raw('POST', `/accounts/${accountId}/overage/withdraw`, { kind, reason: 'it was changed' });
/** The next request is held, checked and has its key; then this happens, and then it wants to go. */
const beforeDispatch = (action: () => Promise<unknown>) => {
  const port = w.capacity;
  const send = port.markDispatched.bind(port);
  return vi.spyOn(port, 'markDispatched').mockImplementationOnce(async (id) => {
    await action();
    return send(id);
  });
};
const report = (accountId: string, total: string) =>
  w.t.app.get<SupplyBalancePort>(SUPPLY_BALANCE_PORT).record(accountId, {
    source: 'supplier',
    available: true,
    reportedAt: now(),
    balances: [{ currency: 'USD', total, granted: null, toppedUp: null }],
  });

describe('between the hold and the call', () => {
  const cases: [string, (own: Contracted) => Promise<unknown>][] = [
    ['the confirmation is withdrawn', ({ accountId }) => withdraw(accountId)],
    [
      'the confirmation runs out',
      () => {
        w.t.clock.advance(61_000);
        return Promise.resolve();
      },
    ],
  ];
  it.each(cases)('%s: nothing is sent', async (_name, action) => {
    const own = await make({ activate: false });
    // Read an hour ago but for one minute, and good for one hour.
    const res = await confirmStop(w, own.accountId, {
      asOf: now(-HOUR + 60_000),
      validForHours: 1,
    });
    expect(res.statusCode, res.body).toBeLessThan(300);
    await w.activate(own.accountId);
    const spy = beforeDispatch(() => action(own));
    expect((await chat()).json()).toMatchObject({ error: { code: 'no_eligible_route' } });
    expect(spy).toHaveBeenCalledOnce();
    expect((await atSeller(w, own.accountId)).accepted).toBe(0);
    await expectOneTruth(w, customer, [own]);
  });

  it('the seller reports money after a confirmed zero: nothing is sent', async () => {
    const own = await make({ activate: false });
    expect((await confirm(own.accountId, zero({ asOf: now(-1_000) }))).statusCode).toBe(201);
    await w.activate(own.accountId);
    expect((await chat()).statusCode).toBe(200);
    const spy = beforeDispatch(() => report(own.accountId, '12.50'));
    expect((await chat()).json()).toMatchObject({ error: { code: 'no_eligible_route' } });
    expect(spy).toHaveBeenCalledOnce();
    expect((await atSeller(w, own.accountId)).accepted).toBe(1);
    expect((await chat()).json()).toMatchObject({ error: { code: 'no_eligible_route' } });
    await expectOneTruth(w, customer, [own]);
  });

  it('a report that still says zero stops nothing', async () => {
    const own = await make({ activate: false });
    expect((await confirm(own.accountId, zero({ asOf: now(-1_000) }))).statusCode).toBe(201);
    await w.activate(own.accountId);
    beforeDispatch(() => report(own.accountId, '0.00'));
    expect((await chat()).statusCode).toBe(200);
  });
});

it('a withdrawal in a crowd: after its answer no request that it did not see is sent', async () => {
  const own = await make({ bundle: 1_000_000 });
  for (let round = 0; round < 5; round += 1) {
    const crowd = Array.from({ length: 24 }, () => chat());
    expect((await withdraw(own.accountId)).statusCode).toBe(200);
    const { t } = w;
    const at = await t.db.supplyOverageControl.findFirstOrThrow({
      where: { accountId: own.accountId, inForce: false },
      orderBy: { createdAt: 'desc' },
    });
    await Promise.all(crowd);
    const late = await t.db.supplyCapacityReservation.findMany({
      where: { accountId: own.accountId, dispatchedAt: { gt: new Date(+at.createdAt + 5) } },
    });
    expect(late).toEqual([]);
    expect((await chat()).statusCode).not.toBe(200);
    w.t.clock.advance(1_000);
    expect((await confirmStop(w, own.accountId)).statusCode).toBe(201);
  }
  await expectOneTruth(w, customer, [own]);
});

describe('a confirmation', () => {
  it('is not taken from the future, for longer than a week, or as a week from now', async () => {
    const own = await make({ activate: false });
    const { accountId } = own;
    for (const extra of [
      { asOf: now(60_000) },
      { asOf: now(24 * HOUR) },
      // The same moment in another zone is still tomorrow.
      { asOf: now(24 * HOUR).replace('Z', '+14:00') },
      { validForHours: 169 },
      { validForHours: 24.5 },
      { validForHours: '24' },
      { validForHours: -1 },
      { validForHours: null },
      { asOf: now(-169 * HOUR), validForHours: 168 },
      { validUntil: now(1_000 * HOUR) },
      { accountId: 'another' },
      { inForce: true },
    ])
      expect((await confirmStop(w, accountId, extra)).statusCode, JSON.stringify(extra)).toBe(400);
    for (const extra of [
      { noAutoRecharge: false },
      { noOtherUse: false },
      { exposure: '-1' },
      { balances: [{ currency: 'USD', total: '0.001' }] },
      { balances: [{ currency: 'USD', total: '-3' }] },
      { balances: [] },
    ])
      expect((await confirm(accountId, zero(extra))).statusCode, JSON.stringify(extra)).toBe(400);
    // Money or a credit line that is told truthfully is on file and opens nothing.
    for (const extra of [
      { noCreditLine: false },
      { exposure: '5', balances: [{ currency: 'USD', total: '5' }] },
    ]) {
      expect((await confirm(accountId, zero(extra))).statusCode).toBe(201);
      await w.raw('POST', `/accounts/${accountId}/transition`, { to: 'ACTIVE', reason: 'ready' });
      const on = await w.raw('POST', `/accounts/${accountId}/routing`, { enabled: true });
      expect(on.statusCode, on.body).toBe(409);
    }
    // The longest one counts from when it was read, not from when it was entered.
    const long = await confirmStop(w, accountId, { asOf: now(-100 * HOUR), validForHours: 168 });
    expect(long.statusCode).toBe(201);
    await w.activate(accountId);
    expect((await chat()).statusCode).toBe(200);
    w.t.clock.advance(68 * HOUR + 1_000);
    expect((await chat()).json()).toMatchObject({ error: { code: 'no_eligible_route' } });
  });

  it('of one account says nothing about another one of the same seller', async () => {
    const first = await make();
    const second = await make({
      activate: false,
      supplierId: first.supplierId,
      agreementId: first.agreementId,
      poolId: first.poolId,
    });
    const on = await w.raw('POST', `/accounts/${second.accountId}/transition`, {
      to: 'ACTIVE',
      reason: 'ready',
    });
    const routing = await w.raw('POST', `/accounts/${second.accountId}/routing`, { enabled: true });
    expect([on.statusCode, routing.statusCode]).toContain(409);
    expect(routing.statusCode).not.toBe(201);
    await Promise.all(Array.from({ length: 6 }, () => chat()));
    expect((await atSeller(w, second.accountId)).accepted).toBe(0);
    expect((await atSeller(w, first.accountId)).accepted).toBe(6);
  });
});

describe('a cap that changes under requests in flight', () => {
  const inFlight = async (own: Contracted, count: number) => {
    // The bundle is one token: everything after the first request is metered.
    expect((await chat()).statusCode).toBe(200);
    await w.control.contracted.faults({ chunkDelayMs: 40 });
    const running = Array.from({ length: count }, () => chat({ stream: true }));
    await vi.waitFor(async () => expect((await atSeller(w, own.accountId)).inFlight).toBe(count), {
      timeout: 10_000,
      interval: 10,
    });
    return running;
  };
  const capOf = async (own: Contracted) => {
    const { id } = await w.ok('POST', '/overflow-caps', {
      scope: 'ACCOUNT',
      scopeId: own.accountId,
      cap: '0.005',
      validTo: now(24 * HOUR),
      reason: 'operating limit',
    });
    return id;
  };

  it.each(['lowered to nothing', 'archived'])('%s: they end on the books', async (how) => {
    const own = await make({ mode: 'HYBRID', bundle: 1 });
    const cap = await capOf(own);
    const running = await inFlight(own, 4);
    const before = (await atSeller(w, own.accountId)).accepted;
    await w.ok(
      'POST',
      `/overflow-caps/${cap}/${how === 'archived' ? 'archive' : 'lower'}`,
      how === 'archived' ? { reason: 'over' } : { cap: '0', reason: 'stop now' },
    );
    if (how !== 'archived') {
      expect((await chat()).json()).toMatchObject({ error: { code: 'no_eligible_route' } });
      expect((await atSeller(w, own.accountId)).accepted).toBe(before);
    }
    for (const res of await Promise.all(running)) expect(res.statusCode).toBe(200);
    await recover(w);
    await expectOneTruth(w, customer, [own]);
  });

  it('whose agreement is stopped and approved again without overflow: nothing more', async () => {
    const own = await make({ mode: 'HYBRID', bundle: 1 });
    const running = await inFlight(own, 3);
    const agreement = `/agreements/${own.agreementId}`;
    await w.ok('POST', `${agreement}/suspend`, { reason: 'terms change' });
    const lower = await w.raw('PATCH', agreement, { overflowCap: null });
    expect(lower.statusCode, lower.body).toBe(200);
    const { version } = lower.json<{ data: { version: number } }>().data;
    await w.raw('POST', `${agreement}/approve`, {
      version,
      documentRef: 'DOC-2',
      attestation: 'I read the signed contract and it covers this use.',
    });
    const { accepted } = await atSeller(w, own.accountId);
    expect((await chat()).statusCode).not.toBe(200);
    expect((await atSeller(w, own.accountId)).accepted).toBe(accepted);
    await Promise.all(running);
    await recover(w);
    await expectOneTruth(w, customer, [own]);
    expect((await atMuxai(w, own)).counted.length).toBeGreaterThan(0);
  });
});
