// Reservations that only an operator can close are announced by every sweep while there are any.
import { afterEach, expect, it, vi } from 'vitest';
import type { SessionPrincipal } from '@muxai/contracts';
import { CapacityReservationsService } from '../../../src/domains/supply/capacity/capacity-reservations.service.ts';
import { CAPACITY_SWEEP_JOB } from '../../../src/domains/supply/jobs/capacity/capacity-jobs.ts';
import { define, held, MINUTE, request, serve, useEngine } from './harness.ts';

const { world, engine } = useEngine();
afterEach(() => void vi.restoreAllMocks());

const sweep = () => world.jobs.get(CAPACITY_SWEEP_JOB)!({ workspaceId: null, payload: {} });
/** What one run of the job announces. */
const announced = async () => {
  const before = world.events.length;
  await sweep();
  return world.events.slice(before).filter((e) => e.type === 'holds.waiting_for_operator');
};
const operator: SessionPrincipal = {
  kind: 'session',
  userId: 'op',
  sessionId: 's',
  workspaceId: 'ws',
  role: 'ADMIN',
  isPlatformOperator: true,
  workspaceIsReseller: false,
};
const resolve = async (id: string, outcome: string) => {
  const res = await engine().app.inject({
    method: 'POST',
    url: `/api/admin/supply/capacity/reservations/${id}/resolve`,
    headers: { 'x-test-principal': JSON.stringify(operator) },
    payload: { outcome, reason: 'checked with the supplier' },
  });
  expect(res.statusCode, res.body).toBe(200);
};
const account = async () => {
  const id = world.account();
  await define(engine().db, { scopeId: id, windowSeconds: 86_400 });
  return id;
};
/** Sent, and never heard of again. */
const lost = async (accountId: string) => {
  const id = held(await engine().capacity.reserve(request(accountId)));
  expect(await engine().capacity.markDispatched(id)).toBe(true);
  return id;
};
const event = (count: number, oldestSince: Date) => ({
  type: 'holds.waiting_for_operator',
  side: 'capacity',
  count,
  oldestSince: oldestSince.toISOString(),
  occurredAt: world.now.toISOString(),
});

it('says nothing while nothing waits, whatever else was closed', async () => {
  const id = await account();
  await serve(engine().capacity, id);
  held(await engine().capacity.reserve(request(id))); // never sent: the sweep releases it
  expect(await announced()).toEqual([]);
  world.advance(3 * MINUTE);
  expect(await announced()).toEqual([]);
});

it('says how many wait and since when, on every run, until an operator has decided the last one', async () => {
  const id = await account();
  const first = await lost(id);
  world.advance(3 * MINUTE);
  const parked = world.now;
  expect(await announced()).toEqual([event(1, parked)]);
  world.advance(MINUTE);
  expect(await announced()).toEqual([event(1, parked)]);

  const second = await lost(id);
  world.advance(3 * MINUTE);
  const parkedLater = world.now;
  expect(await announced()).toEqual([event(2, parked)]);
  await resolve(first, 'KEEP_ESTIMATE');
  expect(await announced()).toEqual([event(1, parkedLater)]);
  await resolve(second, 'NOT_SENT');
  expect(await announced()).toEqual([]);
});

it('a count or an announcement that fails does not fail the sweep, and the next run makes up for it', async () => {
  const id = await account();
  await lost(id);
  world.advance(3 * MINUTE);
  const parked = world.now;
  const reservations = engine().app.get(CapacityReservationsService);
  vi.spyOn(reservations, 'waitingForOperator').mockRejectedValueOnce(new Error('no connection'));
  expect(await announced()).toEqual([]);
  expect(await engine().db.supplyCapacityReservation.count({ where: { state: 'RECONCILE' } })).toBe(
    1,
  );
  vi.spyOn(world.events, 'push').mockImplementationOnce(() => {
    throw new Error('the bus is down');
  });
  expect(await announced()).toEqual([]);
  expect(await announced()).toEqual([event(1, parked)]);
});

it('a sweep that fails still says what waits, and fails', async () => {
  const id = await account();
  await lost(id);
  world.advance(3 * MINUTE);
  await engine().sweep();
  const parked = world.now;
  const reservations = engine().app.get(CapacityReservationsService);
  vi.spyOn(reservations, 'sweepExpired').mockRejectedValueOnce(new Error('the database is away'));
  const before = world.events.length;
  await expect(sweep()).rejects.toThrow('the database is away');
  expect(world.events.slice(before)).toEqual([event(1, parked)]);
});
