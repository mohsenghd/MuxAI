// Attacks on the daily notice about holds that wait for an operator: from both real jobs, over the
// real bus, to what each person reads at GET /api/notifications.
import '../../gateway/harness.ts'; // Points DATABASE_URL at the private test database.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  BILLING_PORT,
  emptyUsage,
  EVENT_BUS,
  type BillingPort,
  type NotificationDto,
  type SessionPrincipal,
} from '@muxai/contracts';
import type { InProcessEventBus } from '../../../src/common/events/in-process-event-bus.ts';
import { ReservationsService } from '../../../src/domains/billing/charging/reservations.service.ts';
import { BillingJobs } from '../../../src/domains/billing/jobs/billing-jobs.ts';
import { SupplyCapacityJobs } from '../../../src/domains/supply/jobs/capacity/capacity-jobs.ts';
import { attempt } from '../../billing/harness.ts';
import {
  createUser,
  login,
  startTestApp,
  type Actor,
  type SessionClient,
  type TestApp,
} from '../../identity/helpers.ts';
import { held, request } from '../capacity/harness.ts';
import { DAY, MODEL, World, type Customer } from './world.ts';

const MINUTE = 60_000;
const CUSTOMER = 'holds.customer_waiting';
const CAPACITY = 'holds.capacity_waiting';

let w: World;
let t: TestApp;
let customer: Customer;
let account: string;
let deciding: SessionPrincipal;
let actor: Actor;
let operator: SessionClient;

beforeAll(async () => {
  w = await World.start();
  t = w.t;
  customer = await w.customer();
  const { accounts } = await w.supply(customer, 1);
  account = accounts[0]!;
  deciding = {
    ...customer.principal,
    userId: w.operator.me.user.id,
    isPlatformOperator: true,
  };
});
// Both events count the whole platform, and other files leave holds and open usage behind.
beforeEach(async () => {
  t.clock.reset();
  // The notices belong to a UTC day: no case may start just before the end of one.
  const now = t.clock.now().getTime();
  const left = Math.ceil(now / DAY) * DAY - now;
  if (left < 15 * MINUTE) t.clock.advance(left + MINUTE);
  await t.app.get(BillingJobs).sweepReservations();
  await t.app.get<InProcessEventBus>(EVENT_BUS).drain();
  // Billing takes no cost of a request whose capacity is undecided.
  for (const { id } of await t.db.supplyCapacityReservation.findMany({
    where: { state: 'RECONCILE' },
  }))
    await decideCapacity(id);
  for (const { id } of await t.db.reservation.findMany({ where: { status: 'RECONCILE' } }))
    await decide(id);
  for (const { id } of await t.db.usageRecord.findMany({ where: { reconciliation: 'PENDING' } }))
    await decideUsage(id);
  actor = await createUser(t, { isPlatformOperator: true });
  operator = await login(t, actor);
});
afterAll(async () => {
  await w.expectClosedBooks(customer, [account]);
  await w.stop();
});

/** Without a supplier cost a request that has a usage record goes on waiting for one. */
const decide = (id: string, supplierCost: bigint | null = 1n) =>
  t.app.get(ReservationsService).resolveHold(deciding, id, {
    action: 'release',
    supplierCost,
    confirmAboveBound: true, // the worst case of a leftover can be zero
    reason: 'provider console',
  });
const decideUsage = (id: string) =>
  t.app.get(ReservationsService).resolveUsage(deciding, id, {
    supplierCost: 1n,
    confirmAboveBound: true,
    collectUncharged: false,
    reason: 'provider console',
  });
const decideCapacity = (id: string) =>
  w.ok('POST', `/capacity/reservations/${id}/resolve`, {
    outcome: 'NOT_SENT',
    reason: 'checked with the supplier',
  });

/** One run of what the two sweep jobs announce, and the end of its delivery. */
async function run(app = t): Promise<void> {
  await app.app.get(BillingJobs).sweepReservations();
  const jobs = app.app.get(SupplyCapacityJobs) as unknown as { announceWaiting(): Promise<void> };
  await jobs.announceWaiting();
  await app.app.get<InProcessEventBus>(EVENT_BUS).drain();
}
const notices = async (session: SessionClient) => {
  const res = await session.request('GET', '/api/notifications?limit=100');
  expect(res.statusCode, res.body).toBe(200);
  return res
    .json<{ data: NotificationDto[] }>()
    .data.filter(({ kind }) => kind.startsWith('holds.'));
};
const kinds = async (session: SessionClient) => (await notices(session)).map((n) => n.kind).sort();

const billing = () => t.app.get<BillingPort>(BILLING_PORT);
async function authorize(): Promise<string> {
  const { workspaceId, principal } = customer;
  const key = await t.db.apiKey.findFirstOrThrow({ where: { workspaceId } });
  const { reservationId } = await billing().authorize({
    principal: { kind: 'api_key', apiKeyId: key.id, workspaceId, ownerUserId: principal.userId },
    funding: 'wallet',
    modelId: MODEL,
    requestId: `req_${randomUUID()}`,
    estimate: { inputTokens: 10, maxOutputTokens: 60 },
  });
  return reservationId;
}
/** The supplier went silent, says the settlement. */
const silent = (reservationId: string) =>
  billing().settle({
    reservationId,
    usage: emptyUsage('unknown'),
    outcome: 'failed',
    attempts: [attempt({ result: 'timeout', usage: null })],
  });
async function customerHold(): Promise<string> {
  const id = await authorize();
  await silent(id);
  return id;
}
/** As the sweep leaves a hold that was sent, expired and never reported. */
async function abandoned(expiresAt: Date): Promise<string> {
  const id = await authorize();
  const data = { status: 'RECONCILE', statusReason: 'EXPIRED_HOLD', expiresAt } as const;
  await t.db.reservation.update({ where: { id }, data });
  return id;
}
async function capacityHold(): Promise<string> {
  const id = held(
    await w.capacity.reserve({ ...request(account), workspaceId: customer.workspaceId }),
  );
  expect(await w.capacity.markDispatched(id)).toBe(true);
  t.clock.advance(3 * MINUTE);
  await w.sweep();
  return id;
}

const recordOf = (reservationId: string) =>
  t.db.usageRecord.findUniqueOrThrow({ where: { reservationId } });
/** Lengths of the operator's two reconciliation lists: holds, usage without a hold. */
async function listed(): Promise<number[]> {
  const lengths: number[] = [];
  for (const list of ['holds', 'usage']) {
    const url = `/api/admin/billing/reconciliation/${list}?limit=100`;
    const res = await operator.request('GET', url);
    expect(res.statusCode, res.body).toBe(200);
    lengths.push(res.json<{ data: unknown[] }>().data.length);
  }
  return lengths;
}
/** The figures of the notice at this moment: a new operator has none of today yet. */
async function told() {
  const session = await login(t, await createUser(t, { isPlatformOperator: true }));
  await run();
  return (await notices(session)).map(({ params }) => params);
}

it('one notice per side and day, however many runs in however many processes', async () => {
  const other = await startTestApp();
  try {
    await customerHold();
    await capacityHold();
    other.clock.advance(t.clock.now().getTime() - Date.now());
    await Promise.all(Array.from({ length: 10 }, (_, i) => run(i % 2 ? t : other)));
    await customerHold();
    await run();
    expect(await kinds(operator)).toEqual([CAPACITY, CUSTOMER]);
    expect(await kinds(w.operator)).toEqual(expect.arrayContaining([CAPACITY, CUSTOMER]));

    // The next day begins at midnight UTC, and says again what still waits.
    const midnight = Math.ceil(t.clock.now().getTime() / DAY) * DAY;
    t.clock.advance(midnight - t.clock.now().getTime() - 20_000);
    operator = await login(t, await createUser(t, { isPlatformOperator: true }));
    await run();
    await run();
    expect(await kinds(operator)).toEqual([CAPACITY, CUSTOMER]);
    t.clock.advance(40_000);
    await run();
    await run();
    expect(await kinds(operator)).toEqual([CAPACITY, CAPACITY, CUSTOMER, CUSTOMER]);
  } finally {
    await other.app.close();
  }
}, 60_000);

it('whoever is an operator later the same day is told at the next run', async () => {
  await customerHold();
  const suspended = await createUser(t, { isPlatformOperator: true });
  const status = (value: 'ACTIVE' | 'SUSPENDED') =>
    t.db.user.update({ where: { id: suspended.userId }, data: { status: value } });
  await status('SUSPENDED');
  const promoted = await createUser(t);
  await run();
  const { userId } = suspended;
  expect(await t.db.notification.count({ where: { userId } })).toBe(0);
  expect(await t.db.notification.count({ where: { userId: promoted.userId } })).toBe(0);

  await status('ACTIVE');
  const where = { id: promoted.userId };
  await t.db.user.update({ where, data: { isPlatformOperator: true } });
  const created = await createUser(t, { isPlatformOperator: true });
  await run();
  for (const actor of [suspended, promoted, created])
    expect(await kinds(await login(t, actor))).toEqual([CUSTOMER]);
});

it('no customer sees it, nor somebody who was an operator, and it names nobody', async () => {
  await customerHold();
  await capacityHold();
  await run();
  const seen = await notices(operator);
  expect(seen).toHaveLength(2);
  for (const { params } of seen)
    expect(Object.keys(params).sort()).toEqual(['count', 'oldestSince']);
  expect(JSON.stringify(seen)).not.toContain(customer.workspaceId);
  for (const session of [customer.admin, customer.member]) {
    expect(await notices(session)).toEqual([]);
    const res = await session.request('POST', `/api/notifications/${seen[0]!.id}/read`);
    expect(res.statusCode).toBe(404);
  }
  const { workspaceId } = customer;
  expect(
    await t.db.notification.count({ where: { workspaceId, kind: { startsWith: 'holds.' } } }),
  ).toBe(0);

  const where = { id: operator.me.user.id };
  await t.db.user.update({ where, data: { isPlatformOperator: false } });
  const res = await operator.request('GET', '/api/notifications');
  expect(res.statusCode).toBe(403);
  expect(res.body).not.toContain('holds.');
});

it('count and oldest date are those of the two lists, however each request got there', async () => {
  const start = t.clock.now().getTime();
  // Parked at its expiry an hour ago; the settlement came later and does not know the outcome.
  const oldest = new Date(start - 60 * MINUTE);
  const late = await abandoned(oldest);
  await silent(late);
  const second = new Date(start - 30 * MINUTE);
  const unreported = await abandoned(second);
  const recent = await customerHold();
  await authorize().then((id) => billing().release(id, 'done'));

  expect(await listed()).toEqual([3, 0]);
  expect(await told()).toEqual([{ count: 3, oldestSince: oldest.toISOString() }]);
  await decide(late);
  expect(await listed()).toEqual([2, 0]);
  expect(await told()).toEqual([{ count: 2, oldestSince: second.toISOString() }]);
  // Nothing was ever recorded for it, so no usage is left to wait for a supplier cost.
  await decide(unreported, null);
  expect(await listed()).toEqual([1, 0]);
  // Parked by the settlement, long before the hold would have expired.
  const { createdAt } = await recordOf(recent);
  expect(await told()).toEqual([{ count: 1, oldestSince: createdAt.toISOString() }]);
  await decide(recent);
  expect(await listed()).toEqual([0, 0]);
  expect(await told()).toEqual([]);
});

it('released without a supplier cost, a request waits on, once, until its usage is decided', async () => {
  const start = t.clock.now().getTime();
  const expiry = new Date(start - 60 * MINUTE);
  const id = await abandoned(expiry);
  await silent(id);
  expect(await listed()).toEqual([1, 0]);
  expect(await told()).toEqual([{ count: 1, oldestSince: expiry.toISOString() }]);

  await decide(id, null);
  expect(await listed()).toEqual([0, 1]);
  // The credit is free again: it waits since the usage was recorded, not since the hold expired.
  const record = await recordOf(id);
  expect(record.createdAt.getTime()).toBeGreaterThanOrEqual(start);
  expect(await told()).toEqual([{ count: 1, oldestSince: record.createdAt.toISOString() }]);

  await decideUsage(record.id);
  expect(await listed()).toEqual([0, 0]);
  expect(await told()).toEqual([]);
});

// The accepted limit of "one per day", written down: up to a day passes before the next word.
it('a hold parked after the notice of the day was read is announced the next day', async () => {
  const first = await customerHold();
  await run();
  expect(await kinds(operator)).toEqual([CUSTOMER]);
  await operator.request('POST', '/api/notifications/read-all');
  await decide(first);

  await customerHold();
  await run();
  expect((await notices(operator)).filter((n) => n.readAt === null)).toEqual([]);
  t.clock.advance(DAY);
  operator = await login(t, actor);
  await run();
  expect((await notices(operator)).filter((n) => n.readAt === null)).toHaveLength(1);
});

// Usage that arrived after its hold was given back: nobody was charged, and only an operator can
// collect it. It is on the second list of the page that shows the holds.
it('usage that waits for a decision without a hold is announced as well', async () => {
  const reservationId = await authorize();
  await billing().release(reservationId, 'given up');
  await billing().settle({
    reservationId,
    usage: { ...emptyUsage('provider'), requests: 1, inputTokens: 10, outputTokens: 20 },
    outcome: 'completed',
    attempts: [attempt()],
  });
  const { id, createdAt } = await recordOf(reservationId);
  expect(await listed()).toEqual([0, 1]);
  expect(await told()).toEqual([{ count: 1, oldestSince: createdAt.toISOString() }]);
  await decideUsage(id);
  expect(await told()).toEqual([]);
});
