// Every way a request can end, over a real socket: whatever happens to the caller, the supplier or
// the database, each hold is closed exactly once and the customer pays at most once.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { SYNTHETIC_MODELS } from '@muxai/gateway';
import { chatBody, World, type Customer } from './world.ts';

let w: World;
let api: string;
beforeAll(async () => {
  w = await World.start();
  await w.t.app.listen(4153, '127.0.0.1');
  api = 'http://127.0.0.1:4153';
  await w.t.db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION vega_fail() RETURNS trigger
    LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'vega: database failure'; END $$`);
});
afterAll(async () => {
  await w.t.db.$executeRawUnsafe('DROP FUNCTION IF EXISTS vega_fail() CASCADE');
  await w.stop();
});
afterEach(async () => {
  await healed();
  await w.control.faults({});
  w.t.clock.reset();
  await w.t.db.providerRoute.updateMany({
    where: { id: SYNTHETIC_MODELS[0]!.routeId },
    data: { firstContentTimeoutMs: 60_000, idleTimeoutMs: 60_000, totalTimeoutMs: 600_000 },
  });
});

const CAPACITY = 'supply_capacity_reservations';
let broken: string | null = null;
/** From now on the database refuses this change, as with a full disk or a lost connection. */
async function breaks(table: string, event: string, when = 'true'): Promise<void> {
  await w.t.db.$executeRawUnsafe(
    `CREATE TRIGGER vega_fail BEFORE ${event} ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION vega_fail()`,
  );
  broken = table;
}
async function healed(): Promise<void> {
  if (broken) await w.t.db.$executeRawUnsafe(`DROP TRIGGER vega_fail ON ${broken}`);
  broken = null;
}

const send = (customer: Customer, extra: object = {}, signal?: AbortSignal): Promise<Response> =>
  fetch(`${api}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${customer.apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(chatBody(extra)),
    ...(signal ? { signal } : {}),
  });

async function until(what: string, check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`not reached: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const noneHeld =
  (accounts: string[], { workspaceId }: Customer) =>
  async (): Promise<boolean> =>
    (await w.reservations(accounts)).every((r) => r.state !== 'HELD') &&
    (await w.t.db.reservation.count({ where: { workspaceId, status: 'HELD' } })) === 0;

const charges = (customer: Customer) =>
  w.t.db.usageRecord.count({
    where: { workspaceId: customer.workspaceId, charged: { gt: 0n } },
  });
const attemptsOf = (customer: Customer) =>
  w.t.db.gatewayAttempt.findMany({
    where: { request: { workspaceId: customer.workspaceId } },
    orderBy: { sequence: 'asc' },
  });

it('the caller hangs up at any moment', async () => {
  const customer = await w.customer();
  const { accounts, poolId } = await w.supply(customer, 1, { quota: [{ allowance: '1000' }] });
  await w.control.faults({ chunkDelayMs: 10, latencyMs: { min: 0, max: 60 } });
  // From before the first byte to after the last one.
  const calls = Array.from({ length: 60 }, async (_, i) => {
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 5 + i * 25);
    try {
      const res = await send(customer, { stream: i % 3 !== 0 }, abort.signal);
      await res.text();
    } catch {
      // Hung up.
    }
  });
  // Those who wait are served, whatever the others do.
  const patient = Array.from({ length: 5 }, () => send(customer));
  await Promise.all(calls);
  for (const res of await Promise.all(patient)) expect(res.status, await res.text()).toBe(200);
  await until('all holds closed', noneHeld(accounts, customer));
  const states = await w.reservations(accounts);
  expect(new Set(states.map((r) => r.state)).has('RECONCILE')).toBe(false);
  const accepted = await w.accepted(accounts);
  expect(accepted).toBeGreaterThanOrEqual(5);
  // Whatever the supplier counted, we counted.
  const window = (await w.capacity.availability(accounts)).get(accounts[0]!)?.windows[0];
  expect(Number(window?.consumed)).toBeGreaterThanOrEqual(accepted);
  expect(await charges(customer)).toBeLessThanOrEqual(accepted);
  await w.expectClosedBooks(customer, accounts);
  await w.retire(poolId);
}, 60_000);

it('the supplier does not answer in time', async () => {
  const customer = await w.customer();
  const { accounts, poolId } = await w.supply(customer, 1);
  await w.t.db.providerRoute.updateMany({
    where: { id: SYNTHETIC_MODELS[0]!.routeId },
    data: { firstContentTimeoutMs: 1_000, idleTimeoutMs: 1_000, totalTimeoutMs: 2_000 },
  });
  await w.control.faults({ latencyMs: { min: 4_000, max: 4_000 } });
  const res = await send(customer);
  expect(res.status, await res.text()).toBeGreaterThanOrEqual(500);
  const reservations = await w.reservations(accounts);
  expect(reservations.length).toBeGreaterThan(0);
  // It may have worked on them: every attempt counts, as an estimate.
  for (const reservation of reservations)
    expect(reservation).toMatchObject({ state: 'SETTLED', usageSource: 'ESTIMATED' });
  const window = (await w.capacity.availability(accounts)).get(accounts[0]!)?.windows[0];
  expect(window?.consumed).toBe(BigInt(reservations.length));
  expect(await w.accepted(accounts)).toBeLessThanOrEqual(reservations.length);
  expect(await charges(customer)).toBe(0);
  await w.expectClosedBooks(customer, accounts);
  await w.retire(poolId);
}, 60_000);

it('we stop waiting in the middle of an answer: the whole hold counts, the customer pays what arrived', async () => {
  const HOLD = 4_000;
  const customer = await w.customer();
  const { accounts, poolId } = await w.supply(customer, 1, {
    quota: [{ unit: 'TOKENS_OUTPUT', allowance: '100000' }],
  });
  await w.t.db.providerRoute.updateMany({
    where: { id: SYNTHETIC_MODELS[0]!.routeId },
    data: { idleTimeoutMs: 500 },
  });
  await w.control.faults({ chunkDelayMs: 2_000 });
  const res = await send(customer, { stream: true, max_tokens: HOLD });
  const delivered = [...(await res.text()).matchAll(/"content":"[^"]/g)].length;
  expect(delivered).toBeGreaterThan(0);

  const { workspaceId } = customer;
  const settled = async () => (await w.t.db.usageRecord.count({ where: { workspaceId } })) === 1;
  await until('the request is charged', settled);
  // The supplier may have gone on without us.
  expect(await w.reservations(accounts)).toMatchObject([
    { state: 'SETTLED', usageSource: 'ESTIMATED' },
  ]);
  const event = await w.t.db.supplyUsageEvent.findFirst({
    where: { accountId: { in: accounts }, kind: 'USAGE' },
  });
  expect(event).toMatchObject({
    outputTokens: BigInt(HOLD),
    usageSource: 'ESTIMATED',
    upperBound: true,
  });
  const window = (await w.capacity.availability(accounts)).get(accounts[0]!)?.windows[0];
  expect(window?.consumed).toBe(BigInt(HOLD));

  // What is known to have arrived is something else, and that is what the customer pays.
  const attempts = await attemptsOf(customer);
  expect(attempts).toMatchObject([
    { result: 'timeout', usage: { outputTokens: delivered, source: 'estimated' } },
  ]);
  const record = await w.t.db.usageRecord.findFirstOrThrow({
    where: { workspaceId },
    include: { priceVersion: { include: { entries: true } } },
  });
  expect(record).toMatchObject({ outputTokens: BigInt(delivered), usageSource: 'ESTIMATED' });
  const { input, output } = record.priceVersion.entries.find((e) => e.modelId === record.modelId)!;
  // Prices are per million tokens; the sum is rounded up once.
  const exact = record.inputTokens * input + BigInt(delivered) * output;
  expect(record.charged).toBe((exact + 999_999n) / 1_000_000n);
  expect(record.charged).toBeGreaterThan(0n);
  await w.expectClosedBooks(customer, accounts);
  await w.retire(poolId);
}, 60_000);

it('the supplier cuts the stream, or fails once and another account answers', async () => {
  const customer = await w.customer();
  const first = await w.supply(customer, 2);
  await w.control.faults({ midStreamCut: { afterTokens: 5 }, times: 1 });
  const cut = await send(customer, { stream: true });
  expect(await cut.text()).toContain('"error"');
  await until('closed', noneHeld(first.accounts, customer));
  expect(await attemptsOf(customer)).toHaveLength(1);
  expect(await charges(customer)).toBe(1);

  await w.control.faults({ serverError: 500, times: 1 });
  const saved = await send(customer);
  expect(saved.status, await saved.text()).toBe(200);
  const attempts = await attemptsOf(customer);
  expect(attempts).toHaveLength(3);
  expect(attempts.filter((a) => a.result === 'success')).toHaveLength(1);
  // One hold per attempt, one charge per request.
  expect(new Set(attempts.map((a) => a.capacityReservationId)).size).toBe(3);
  expect(await charges(customer)).toBe(2);
  await w.expectClosedBooks(customer, first.accounts);
  await w.retire(first.poolId);
}, 60_000);

it('the database refuses the dispatch mark: nothing is sent', async () => {
  const customer = await w.customer();
  const { accounts, poolId } = await w.supply(customer, 1);
  await breaks(CAPACITY, 'UPDATE', 'OLD.dispatched_at IS NULL AND NEW.dispatched_at IS NOT NULL');
  const res = await send(customer);
  expect(res.status, await res.text()).toBeGreaterThanOrEqual(500);
  expect(await w.accepted(accounts)).toBe(0);
  expect((await w.reservations(accounts)).every((r) => r.state === 'RELEASED')).toBe(true);
  await w.expectClosedBooks(customer, accounts);
  await w.retire(poolId);
});

it('the database refuses the capacity settlement: counted, charged once, reviewed later', async () => {
  const customer = await w.customer();
  const { accounts, poolId } = await w.supply(customer, 1);
  await breaks(CAPACITY, 'UPDATE', "NEW.state = 'SETTLED'");
  const res = await send(customer);
  expect(res.status, await res.text()).toBe(200);
  await healed();
  expect(await charges(customer)).toBe(1);
  w.t.clock.advance(3 * 3_600_000);
  await w.sweep();
  expect(await w.reservations(accounts)).toMatchObject([{ state: 'RECONCILE' }]);
  const window = (await w.capacity.availability(accounts)).get(accounts[0]!)?.windows[0];
  expect(window).toMatchObject({ consumed: 1n, reserved: 0n });
  await w.expectClosedBooks(customer, accounts);
  await w.retire(poolId);
});

it('the database refuses the charge: the customer still has the answer, and pays once', async () => {
  const customer = await w.customer();
  const { accounts, poolId } = await w.supply(customer, 1);
  await breaks('reservations', 'UPDATE', "NEW.status = 'SETTLED'");
  const res = await send(customer);
  expect(res.status, await res.text()).toBe(200);
  expect(await charges(customer)).toBe(0);
  await healed();
  w.t.clock.advance(120_000);
  const { GatewayJobsService } =
    await import('../../../src/domains/gateway/jobs/gateway-jobs.service.ts');
  const jobs = w.t.app.get(GatewayJobsService);
  await Promise.all(Array.from({ length: 5 }, () => jobs.confirmSettlements()));
  expect(await charges(customer)).toBe(1);
  await w.expectClosedBooks(customer, accounts);
  await w.retire(poolId);
});

it('the database refuses the capacity hold: nothing is sent, held, charged or left to explain', async () => {
  const customer = await w.customer();
  const { accounts, poolId } = await w.supply(customer, 1);
  await breaks(CAPACITY, 'INSERT');
  const res = await send(customer);
  expect(res.status, await res.text()).toBeGreaterThanOrEqual(500);
  await healed();
  expect(await w.accepted(accounts)).toBe(0);
  expect(await w.reservations(accounts)).toEqual([]);
  expect(await charges(customer)).toBe(0);
  await w.expectClosedBooks(customer, accounts);
  await w.retire(poolId);
});
