// Test 13: the API process is killed at every step between the customer's hold and the last write,
// then a worker's recovery jobs run after the holds have expired. A gate in the database (a trigger
// waiting for an advisory lock this test holds) stops the process at an exact statement, so the
// steps do not depend on timing.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import path from 'node:path';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { SessionPrincipal } from '@muxai/contracts';
import { ReservationsService } from '../../../src/domains/billing/charging/reservations.service.ts';
import { GatewayJobsService } from '../../../src/domains/gateway/jobs/gateway-jobs.service.ts';
import { InterruptedRequestsJob } from '../../../src/domains/gateway/jobs/interrupted-requests.job.ts';
import { CapacityReservationsService } from '../../../src/domains/supply/capacity/capacity-reservations.service.ts';
import { atMuxai, atSeller, contracted, syntheticModel } from './contracted-world.ts';
import { plainRoute, type PlainRoute } from './plain-route.ts';
import { chatBody, DAY, World, type Customer } from './world.ts';

const API_DIR = path.resolve(import.meta.dirname, '../../..');
/** Its own build and port, so that two runs of this suite never meet. */
const DIST = `dist-vega-${process.pid}`;
let port = 0;
let API = '';
/** Any number nothing else uses as an advisory lock. */
const GATE = 415_200_013;

let w: World;
let customer: Customer;
let accounts: string[];
/** An ordinary metered connection: no supplier account of ours, no capacity hold. */
let plain: PlainRoute;
let gate: Client;
let api: ChildProcess | null = null;

const env = (): NodeJS.ProcessEnv => ({
  ...process.env,
  MUXAI_MODE: 'demo',
  MUXAI_AGENT: 'vega',
  API_HOST: '127.0.0.1',
  API_PORT: String(port),
  API_PUBLIC_URL: API,
  DATABASE_URL: w.t.env.DATABASE_URL,
  REDIS_KEY_PREFIX: w.t.env.REDIS_KEY_PREFIX,
  SYNTHETIC_SUPPLIER_URL: w.supplier.url,
  LOG_LEVEL: 'error',
});

async function until(what: string, check: () => Promise<unknown>, ms = 60_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check().catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`not reached: ${what}`);
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port: free } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return free;
}

async function startApi(): Promise<void> {
  port = await freePort();
  API = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(DIST, 'main.js')], {
    cwd: API_DIR,
    env: env(),
    stdio: 'ignore',
    windowsHide: true,
  });
  api = child;
  await until('API ready', async () => {
    if (child.exitCode !== null) throw new Error(`the API exited with ${child.exitCode}`);
    return (await fetch(`${API}/health/ready`)).status === 200;
  });
}

/** Ends the process at once, with everything it had in memory, and what the database ran for it. */
async function killApi(): Promise<void> {
  const child = api;
  api = null;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGKILL');
  await exited;
}

const waiting = async (): Promise<number[]> => {
  const { rows } = await gate.query<{ pid: number }>(
    `SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
        AND objid = $1 AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
    [GATE],
  );
  return rows.map((row) => row.pid);
};

/** Every statement that matches waits until the gate opens. */
async function closeGate(table: string, event: string, when: string): Promise<void> {
  await gate.query('SELECT pg_advisory_lock($1)', [GATE]);
  await gate.query(
    `CREATE TRIGGER vega_gate BEFORE ${event} ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION vega_gate()`,
  );
  gated = table;
}
let gated: string | null = null;

async function openGate(): Promise<void> {
  if (gated === null) return;
  await gate.query(`DROP TRIGGER vega_gate ON ${gated}`);
  gated = null;
  await gate.query('SELECT pg_advisory_unlock_all()');
}

beforeAll(async () => {
  w = await World.start();
  const swc = path.join(API_DIR, 'node_modules', '@swc', 'cli', 'bin', 'swc.js');
  const build = spawnSync(
    process.execPath,
    [swc, 'src', '-d', DIST, '--strip-leading-paths', '--delete-dir-on-start'],
    { cwd: API_DIR, encoding: 'utf8' },
  );
  expect(build.status, build.stderr).toBe(0);
  plain = await plainRoute(w);
  gate = new Client({ connectionString: w.t.env.DATABASE_URL });
  await gate.connect();
  await gate.query(`CREATE OR REPLACE FUNCTION vega_gate() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_advisory_xact_lock(${GATE}); RETURN NEW; END $$`);
}, 180_000);

afterEach(async () => {
  await killApi();
  await openGate();
  await w.control.faults({});
  w.t.clock.reset();
});

afterAll(async () => {
  await gate.query('DROP FUNCTION IF EXISTS vega_gate() CASCADE');
  await gate.end();
  rmSync(path.join(API_DIR, DIST), { recursive: true, force: true });
  await w.stop();
});

const send = (key: string, extra: object = {}): Promise<Response> =>
  fetch(`${API}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${customer.apiKey}`,
      'content-type': 'application/json',
      'idempotency-key': key,
    },
    body: JSON.stringify(chatBody(extra)),
  });

type Order = 'capacity first' | 'billing first';

const HOUR = 3_600_000;
const RECOVERY_AFTER = 3 * HOUR;

/** What a worker does by itself once the holds have expired; twice, as schedules repeat. */
async function recover(order: Order): Promise<void> {
  const { app, clock } = w.t;
  clock.advance(RECOVERY_AFTER);
  const sweepers = [
    () => app.get(CapacityReservationsService).sweepExpired(),
    () => app.get(ReservationsService).sweepExpired(),
  ];
  if (order === 'billing first') sweepers.reverse();
  for (let pass = 0; pass < 2; pass += 1) {
    for (const sweep of sweepers) await sweep();
    await app.get(GatewayJobsService).confirmSettlements();
    await app.get(InterruptedRequestsJob).run();
  }
}

interface Step {
  name: string;
  /** Closes the gate for one table, or `null` when the supplier decides the moment. */
  gate: [table: string, event: string, when: string] | null;
  faults?: object;
  request?: object;
  /** Reached when there is no gate. */
  moment?: () => Promise<unknown>;
  /** Over the metered connection. */
  plain?: true;
  supplierAccepts: 0 | 1;
  /** What our own window counts, when that is more than the supplier's. */
  counted?: 1;
  capacity: ('RELEASED' | 'RECONCILE' | 'SETTLED')[];
  customer: 'RECONCILE' | 'SETTLED' | 'RELEASED';
  charges: 0 | 1;
}

/** Requests the supplier accepted from this test's customer. */
let plainBefore = 0;
const served = async (metered: boolean): Promise<number> =>
  metered ? (await w.supplierSideOf(plain)).accepted - plainBefore : w.accepted(accounts);

const CAPACITY = 'supply_capacity_reservations';
const MARK = 'OLD.dispatched_at IS NULL AND NEW.dispatched_at IS NOT NULL';
/** The answers of the supplier are slow, so that the process dies while it waits. */
const WAITING = {
  gate: null,
  faults: { chunkDelayMs: 2_000 },
  moment: async () => (await served(true)) + (await served(false)) > 0,
  supplierAccepts: 1,
  customer: 'RECONCILE',
  charges: 0,
} as const;
const STEPS: Step[] = [
  {
    name: 'after the customer hold, before the capacity hold',
    gate: [CAPACITY, 'INSERT', 'true'],
    supplierAccepts: 0,
    capacity: [],
    customer: 'RELEASED',
    charges: 0,
  },
  {
    name: 'after the capacity hold, before its mark',
    gate: [CAPACITY, 'UPDATE', MARK],
    supplierAccepts: 0,
    capacity: ['RELEASED'],
    customer: 'RELEASED',
    charges: 0,
  },
  {
    // Marked and never sent: the capacity stays counted, the customer has the money back.
    name: 'between the mark of the capacity and the mark of the request',
    gate: ['gateway_requests', 'UPDATE', MARK],
    supplierAccepts: 0,
    counted: 1,
    capacity: ['RECONCILE'],
    customer: 'RELEASED',
    charges: 0,
  },
  {
    name: 'on a metered connection, before the mark of the request',
    plain: true,
    gate: ['gateway_requests', 'UPDATE', MARK],
    supplierAccepts: 0,
    capacity: [],
    customer: 'RELEASED',
    charges: 0,
  },
  {
    ...WAITING,
    name: 'on a metered connection, after dispatch',
    plain: true,
    request: { stream: false },
    capacity: [],
  },
  {
    ...WAITING,
    name: 'on a metered connection, after dispatch of a stream',
    plain: true,
    request: { stream: true },
    capacity: [],
  },
  {
    name: 'after dispatch, before the first byte',
    ...WAITING,
    request: { stream: false },
    capacity: ['RECONCILE'],
  },
  {
    name: 'in the middle of the stream',
    gate: null,
    faults: { chunkDelayMs: 200 },
    request: { stream: true },
    supplierAccepts: 1,
    capacity: ['RECONCILE'],
    customer: 'RECONCILE',
    charges: 0,
  },
  {
    name: 'with the answer, before the capacity is settled',
    gate: [CAPACITY, 'UPDATE', "NEW.state = 'SETTLED'"],
    supplierAccepts: 1,
    capacity: ['RECONCILE'],
    customer: 'RECONCILE',
    charges: 0,
  },
  {
    name: 'after the capacity settlement, before the result is recorded',
    gate: ['gateway_attempts', 'INSERT', 'true'],
    supplierAccepts: 1,
    capacity: ['SETTLED'],
    customer: 'RECONCILE',
    charges: 0,
  },
  {
    name: 'after the result is recorded, before the customer is charged',
    gate: ['reservations', 'UPDATE', "NEW.status = 'SETTLED'"],
    supplierAccepts: 1,
    capacity: ['SETTLED'],
    customer: 'SETTLED',
    charges: 1,
  },
  {
    name: 'after the charge, before the request knows it',
    gate: ['gateway_requests', 'UPDATE', "NEW.settlement = 'SETTLED'"],
    supplierAccepts: 1,
    capacity: ['SETTLED'],
    customer: 'SETTLED',
    charges: 1,
  },
];

/**
 * Where the recovery meets the quota window of the killed request. The window is anchored to the
 * start of each test, so that the time of day decides nothing.
 */
const WINDOWS = {
  'in the same window': { endsIn: 23 * HOUR, steps: STEPS },
  'in the next window': { endsIn: HOUR, steps: STEPS.filter((step) => step.capacity.length > 0) },
};
type Meeting = keyof typeof WINDOWS;

describe.each<[Order, Meeting]>([
  ['capacity first', 'in the same window'],
  ['billing first', 'in the same window'],
  ['capacity first', 'in the next window'],
  ['billing first', 'in the next window'],
])('recovery, %s, %s', (order, meeting) => {
  const { endsIn, steps } = WINDOWS[meeting];
  it.each(steps)(
    'killed $name',
    async (step) => {
      const { db, app } = w.t;
      customer = await w.customer();
      const anchorAt = new Date(w.t.clock.now().getTime() + endsIn - DAY).toISOString();
      const daily = { kind: 'FIXED', seconds: DAY / 1_000, anchorAt };
      const supply = await w.supply(customer, 1, {
        quota: [{ allowance: '100', extra: { window: daily } }],
      });
      ({ accounts } = supply);
      const [accountId = ''] = accounts;
      const wallet = () =>
        db.walletBalance.findUniqueOrThrow({
          where: { workspaceId: customer.workspaceId },
          select: { available: true, reserved: true },
        });
      const funds = await wallet();
      plainBefore = 0;
      plainBefore = await served(true);
      const key = randomUUID();
      const model = step.plain ? { model: plain.modelId } : {};
      await startApi();
      if (step.faults) await w.control.faults(step.faults);
      if (step.gate) await closeGate(...step.gate);

      const answer = send(key, { ...model, ...step.request }).then(
        (res) => res,
        () => null,
      );
      if (step.gate) {
        await until('the gate', async () => (await waiting()).length > 0);
      } else if (step.moment) {
        await until('the moment', step.moment);
      } else {
        const reader = (await answer)!.body!.getReader();
        let text = '';
        while (!/"content":"[^"]/.test(text)) {
          const { done, value } = await reader.read();
          expect(done, text).toBe(false);
          text += new TextDecoder().decode(value);
        }
      }
      const blocked = step.gate ? await waiting() : [];
      await killApi();
      // The server ends a session whose client is gone; here at the statement the gate stopped.
      if (blocked.length > 0)
        await gate.query('SELECT pg_terminate_backend(pid) FROM unnest($1::int[]) AS pid', [
          blocked,
        ]);
      await until('no statement of the dead process', async () => (await waiting()).length === 0);
      await openGate();
      await answer;
      await w.control.faults({});

      const killedAt = w.t.clock.now();
      await recover(order);

      expect(await served(step.plain ?? false)).toBe(step.supplierAccepts);
      expect(await served(!step.plain)).toBe(0);
      const reservations = await w.reservations(accounts);
      expect(reservations.map((r) => r.state)).toEqual(step.capacity);
      const [hold, ...others] = await db.reservation.findMany({
        where: { workspaceId: customer.workspaceId },
      });
      expect(others).toEqual([]);
      expect(hold?.status).toBe(step.customer);
      await w.expectClosedBooks(customer, accounts);
      const charges = () =>
        db.usageRecord.count({
          where: { workspaceId: customer.workspaceId, charged: { gt: 0n } },
        });
      expect(await charges()).toBe(step.charges);

      const consumed = step.plain ? 0n : BigInt(step.counted ?? step.supplierAccepts);
      // What the supplier counted, we counted: at least once, and with nothing left reserved in any
      // window, the current one or an earlier one.
      const windows = await db.supplyQuotaWindow.findMany({
        where: { definition: { scopeId: accountId } },
      });
      expect(windows.map((window) => window.reserved)).toEqual(windows.map(() => 0n));
      expect(windows.reduce((sum, window) => sum + window.consumed, 0n)).toBe(consumed);
      const covers = (window: { startsAt: Date; endsAt: Date | null }, moment: Date) =>
        window.startsAt <= moment && moment < window.endsAt!;
      const counted = windows.filter((window) => window.consumed > 0n);
      if (consumed > 0n) {
        // In the window of the moment it was counted: before the process died, or by the recovery.
        const { countedAt, countedWindowId } =
          await db.supplyCapacityReservationHold.findFirstOrThrow({
            where: { reservationId: reservations[0]!.id },
          });
        expect(counted.map((window) => window.id)).toEqual([countedWindowId]);
        expect(covers(counted[0]!, countedAt!)).toBe(true);
        expect(countedAt! < killedAt).toBe(step.capacity[0] === 'SETTLED');
      }
      // What everybody is told is the window of now, which that may or may not be.
      const now = w.t.clock.now();
      const inForce = counted.some((window) => covers(window, now));
      if (step.capacity[0] === 'SETTLED') expect(inForce).toBe(meeting === 'in the same window');
      else expect(inForce).toBe(consumed > 0n);
      const view = (await w.capacity.availability(accounts)).get(accountId)?.windows;
      expect(view).toMatchObject([{ consumed: inForce ? consumed : 0n, reserved: 0n }]);
      const request = await db.gatewayRequest.findFirstOrThrow({
        where: { workspaceId: customer.workspaceId },
      });
      expect(request.status).not.toBe('PENDING');
      if (step.customer === 'RELEASED') {
        expect(request).toMatchObject({ status: 'FAILED', errorCode: 'abandoned' });
        expect(await wallet()).toEqual(funds);
      }

      // An operator closes what a machine must not guess, and nothing is open any more.
      for (const reservation of reservations.filter((r) => r.state === 'RECONCILE')) {
        await w.ok('POST', `/capacity/reservations/${reservation.id}/resolve`, {
          outcome: 'KEEP_ESTIMATE',
          reason: 'the process was killed',
        });
      }
      if (hold?.status === 'RECONCILE') {
        const operator: SessionPrincipal = {
          kind: 'session',
          userId: w.operator.me.user.id,
          sessionId: 'test',
          workspaceId: customer.workspaceId,
          role: 'ADMIN',
          isPlatformOperator: true,
          workspaceIsReseller: false,
        };
        await app.get(ReservationsService).resolveHold(operator, hold.id, {
          action: 'release',
          supplierCost: null,
          reason: 'the process was killed',
        });
      }
      expect((await w.reservations(accounts)).some((r) => r.state === 'RECONCILE')).toBe(false);
      await w.expectClosedBooks(customer, accounts);

      // The service comes back, and the capacity that is left serves the same customer.
      w.t.clock.reset();
      await startApi();
      // Nothing was delivered and nothing charged: the same key may do it now. Otherwise a new one.
      const free = step.customer === 'RELEASED';
      const again = await send(free ? key : randomUUID(), { ...model, ...(free && step.request) });
      expect(again.status, await again.text()).toBe(200);
      expect(await charges()).toBe(step.charges + 1);
      await w.expectClosedBooks(customer, accounts);
      await w.retire(supply.poolId);
    },
    180_000,
  );
});

// Billing never heard of the attempt, so nothing in its books names the capacity reservation. Beyond a
// bundle the seller charges for it all the same, and the figure an operator reads on the invoice has to
// reach the books and the cap, once, or neither.
describe('killed beyond a bundle, without a settlement: a stated cost', () => {
  const LOST: [string, string, string] = [CAPACITY, 'UPDATE', "NEW.state = 'SETTLED'"];
  const SETTLED: [string, string, string] = ['gateway_attempts', 'INSERT', 'true'];

  async function killed(moment: typeof LOST) {
    const { db } = w.t;
    customer = await w.customer();
    const model = await syntheticModel(w);
    const own = await contracted(w, {
      customers: [customer],
      modelId: model,
      bundle: 1,
      mode: 'HYBRID',
    });
    // Uses up the bundle; its own cost is settled here and stays out of the way.
    const first = await w.chat(customer, { model });
    expect(first.statusCode, first.body).toBe(200);
    const usage = await db.usageRecord.findFirstOrThrow({
      where: { workspaceId: customer.workspaceId },
    });
    const bill = async () => BigInt((await atSeller(w, own.accountId)).overflow.costNanoUsd);
    const before = await bill();
    const usd = (nano: bigint) => `0.${String(nano).padStart(9, '0')}`;
    const settled = await w.operator.request(
      'POST',
      `/api/admin/billing/reconciliation/usage/${usage.id}/resolve`,
      { supplierCost: usd(before), reason: 'invoice of the seller' },
    );
    expect(settled.statusCode, settled.body).toBe(200);

    await startApi();
    await closeGate(...moment);
    const answer = send(randomUUID(), { model }).then(
      () => null,
      () => null,
    );
    await until('the gate', async () => (await waiting()).length > 0);
    const blocked = await waiting();
    await killApi();
    await gate.query('SELECT pg_terminate_backend(pid) FROM unnest($1::int[]) AS pid', [blocked]);
    await until('no statement of the dead process', async () => (await waiting()).length === 0);
    await openGate();
    await answer;
    await recover('capacity first');

    const cost = (await bill()) - before;
    expect(cost).toBeGreaterThan(0n);
    const hold = await db.reservation.findFirstOrThrow({
      where: { workspaceId: customer.workspaceId, status: 'RECONCILE' },
    });
    const { requestId } = hold;
    const capacity = await db.supplyCapacityReservation.findFirstOrThrow({ where: { requestId } });
    const row = () =>
      db.supplyOverflowUsage.findUniqueOrThrow({ where: { reservationId: capacity.id } });
    const record = () => db.usageRecord.findUnique({ where: { requestId } });
    const books = async () => ({
      record: await record(),
      hold: await db.reservation.findUniqueOrThrow({ where: { id: hold.id } }),
      row: await row(),
      cap: await atMuxai(w, own),
    });
    expect(await record()).toBeNull();
    const post = (body: object) =>
      w.operator.request('POST', `/api/admin/billing/reconciliation/holds/${hold.id}/resolve`, {
        confirmAboveBound: true,
        reason: 'invoice of the seller',
        ...body,
      });
    const settle = { action: 'settle', usage: { inputTokens: 10, outputTokens: 5, requests: 1 } };
    const four = async (body: object, more = 0n) => {
      const answers = await Promise.all([
        post({ ...body, supplierCost: usd(cost + more) }),
        post({ ...body, supplierCost: usd(cost + more + 100n) }),
        post({ ...body, supplierCost: usd(cost + more) }),
        post({ ...body, supplierCost: usd(cost + more + 200n) }),
      ]);
      return answers.map((res) => ({
        status: res.statusCode,
        code: res.statusCode < 300 ? 'OK' : res.json<{ error: { code: string } }>().error.code,
      }));
    };
    const decide = () =>
      w.ok('POST', `/capacity/reservations/${capacity.id}/resolve`, {
        outcome: 'KEEP_ESTIMATE',
        reason: 'the process was killed',
      });
    /** One figure: in the books, on the row of the engine, and on the cap beside the first request. */
    const expectOneFigure = async () => {
      const { record: booked, row: engine, cap } = await books();
      expect(booked).not.toBeNull();
      expect(booked!.supplierCost).toBeGreaterThanOrEqual(cost);
      expect(engine.cost, 'the engine has the figure of the books').toBe(booked!.supplierCost);
      expect(cap).toMatchObject({ held: [0n], counted: [before + booked!.supplierCost!] });
      const spent = (await w.capacity.overflow([own.accountId])).get(own.accountId)!;
      expect(spent, 'nothing is left open').toMatchObject({
        openCost: 0n,
        spentCost: before + booked!.supplierCost!,
      });
      await w.expectClosedBooks(customer, [own.accountId]);
    };
    return { own, cost, usd, capacity, books, record, post, settle, four, decide, expectOneFigure };
  }
  type Killed = Awaited<ReturnType<typeof killed>>;

  it('is refused while the capacity is undecided, then booked once and on the cap', async () => {
    const { capacity, books, settle, four, decide, expectOneFigure } = await killed(LOST);
    expect(capacity.state).toBe('RECONCILE');
    const untouched = await books();
    expect((await four(settle)).map(({ code }) => code)).toEqual(
      Array(4).fill('CAPACITY_IN_RECONCILE'),
    );
    expect(await books()).toEqual(untouched);
    await decide();
    expect((await four(settle)).map(({ status }) => status).sort()).toEqual([200, 409, 409, 409]);
    await expectOneFigure();
  }, 180_000);

  it('has the same figure on the cap when the engine had settled the request itself', async () => {
    const { cost, usd, capacity, books, post, settle, four, expectOneFigure } =
      await killed(SETTLED);
    expect(capacity.state).toBe('SETTLED');
    const untouched = await books();
    expect(untouched.row).toMatchObject({ split: 'KNOWN', cost });
    // Every figure differs from what the engine measured: taken by both sides or by neither.
    const taken = (await four(settle, 50n)).filter(({ status }) => status === 200);
    expect(taken.length).toBeLessThanOrEqual(1);
    if (taken.length === 0) {
      expect(await books(), 'refused with nothing changed').toEqual(untouched);
      const res = await post({ ...settle, supplierCost: usd(cost) });
      expect(res.statusCode, res.body).toBe(200);
    }
    await expectOneFigure();
  }, 180_000);

  it('is never only in the audit log when the hold is given back', async () => {
    const all = await killed(LOST);
    const { cost, usd, books, post, settle, four, decide, expectOneFigure } = all;
    const untouched = await books();
    for (const { status } of await four({ action: 'release' }))
      expect(status, 'the capacity is undecided').toBeGreaterThanOrEqual(400);
    expect(await books()).toEqual(untouched);
    await decide();
    const decided = await books();
    const taken = (await four({ action: 'release' })).filter(({ status }) => status === 200);
    expect(taken.length).toBeLessThanOrEqual(1);
    if (taken.length === 0) {
      expect(await books(), 'refused with nothing changed').toEqual(decided);
      const res = await post({ ...settle, supplierCost: usd(cost) });
      expect(res.statusCode, res.body).toBe(200);
    }
    await expectOneFigure();
  }, 180_000);

  it('can still be made after the hold was given back without one', async () => {
    const { cost, usd, record, books, post, settle, decide, expectOneFigure }: Killed =
      await killed(LOST);
    await decide();
    const decided = await books();
    const given = await post({ action: 'release', supplierCost: null });
    if (given.statusCode === 200) {
      const waits = await record();
      expect(waits, 'the open cost waits for an answer').toMatchObject({
        reconciliation: 'PENDING',
      });
      const res = await w.operator.request(
        'POST',
        `/api/admin/billing/reconciliation/usage/${waits!.id}/resolve`,
        { supplierCost: usd(cost), confirmAboveBound: true, reason: 'invoice of the seller' },
      );
      expect(res.statusCode, res.body).toBe(200);
    } else {
      expect(await books(), 'refused with nothing changed').toEqual(decided);
      const res = await post({ ...settle, supplierCost: usd(cost) });
      expect(res.statusCode, res.body).toBe(200);
    }
    await expectOneFigure();
  }, 180_000);
});
