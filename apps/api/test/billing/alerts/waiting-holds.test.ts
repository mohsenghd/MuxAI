// Requests that wait for a decision of an operator are announced by every run of the sweep.
import { Logger } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { emptyUsage } from '@muxai/contracts';
import { PrismaService } from '../../../src/common/prisma.service.ts';
import { WaitingHoldsAlertService } from '../../../src/domains/billing/alerts/waiting-holds-alert.service.ts';
import { ReservationsService } from '../../../src/domains/billing/charging/reservations.service.ts';
import { BILLING_JOBS } from '../../../src/domains/billing/jobs/billing-jobs.ts';
import {
  attempt,
  authorizeInput,
  call,
  cents,
  expectReconciled,
  fund,
  id,
  operator,
  pricedModel,
  providerUsage,
  startHarness,
  type Harness,
} from '../harness.ts';

const HOUR = 3_600_000;
let h: Harness;
let modelId: string;
let ws: string;
const sweep = () => h.runJob(BILLING_JOBS.sweepReservations);
/** Without a supplier cost the usage of the request would go on waiting for one. */
const release = (reservationId: string, supplierCost: bigint | null = 1n) =>
  h.app.get(ReservationsService).resolveHold(operator, reservationId, {
    action: 'release',
    supplierCost,
    reason: 'provider console',
  });
const decideUsage = (usageRecordId: string) =>
  h.app.get(ReservationsService).resolveUsage(operator, usageRecordId, {
    supplierCost: 1n,
    collectUncharged: false,
    reason: 'provider console',
  });
/** What the operator sees on the two reconciliation lists. */
const listed = async () => {
  const [holds, usage] = await Promise.all(
    ['holds', 'usage'].map((list) =>
      call<unknown[]>(h, operator, 'GET', `/api/admin/billing/reconciliation/${list}?limit=100`),
    ),
  );
  return [holds!.data.length, usage!.data.length];
};
const announced = () => h.fakes.events.filter((e) => e.type === 'holds.waiting_for_operator');

beforeAll(async () => {
  h = await startHarness();
  modelId = await pricedModel(h);
  ws = id('ws');
  await fund(h, ws, 10_000);
});
// The event counts the whole platform, and other files leave holds and open usage behind.
beforeEach(async () => {
  await sweep();
  const left = await h.prisma.reservation.findMany({
    where: { status: 'RECONCILE' },
    select: { id: true },
  });
  for (const hold of left) await release(hold.id);
  const open = await h.prisma.usageRecord.findMany({
    where: { reconciliation: 'PENDING' },
    select: { id: true },
  });
  for (const record of open) await decideUsage(record.id);
  h.fakes.events.length = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(async () => {
  await expectReconciled(h);
  await h.close();
});

const authorize = async () =>
  (await h.billing.authorize(authorizeInput(ws, modelId, cents(300)))).reservationId;
/** The process died after the request was sent; the hold has expired since. */
async function abandoned(expiresAt: Date): Promise<string> {
  const reservationId = await authorize();
  await h.prisma.reservation.update({ where: { id: reservationId }, data: { expiresAt } });
  return reservationId;
}
/** The supplier went silent: parked by the settlement, long before the hold expires. */
async function silent(): Promise<string> {
  const reservationId = await authorize();
  await h.billing.settle({
    reservationId,
    usage: emptyUsage('unknown'),
    outcome: 'failed',
    attempts: [attempt({ result: 'timeout', usage: null })],
  });
  return reservationId;
}

it('announces the holds that wait on every run, until an operator has resolved them', async () => {
  const expiresAt = new Date(Date.now() - HOUR);
  const old = await abandoned(expiresAt);
  const recent = await silent();
  const { createdAt } = await h.prisma.usageRecord.findUniqueOrThrow({
    where: { reservationId: recent },
  });
  const waiting = (count: number, since: Date) => ({
    type: 'holds.waiting_for_operator',
    side: 'customer',
    count,
    oldestSince: since.toISOString(),
    occurredAt: expect.any(String) as string,
  });

  await sweep(); // parks the abandoned one and counts it at once
  await sweep();
  expect(announced()).toEqual([waiting(2, expiresAt), waiting(2, expiresAt)]);

  h.fakes.events.length = 0;
  await release(old);
  await sweep();
  expect(announced()).toEqual([waiting(1, createdAt)]);

  h.fakes.events.length = 0;
  await release(recent);
  await sweep();
  expect(announced()).toEqual([]);
});

it('counts usage without a hold as well, exactly as the reconciliation lists do', async () => {
  // The answer arrived after the hold was given back: only an operator can charge it.
  const late = await authorize();
  await h.billing.release(late, 'given up');
  const usage = providerUsage({ outputTokens: cents(100) });
  await h.billing.settle({
    reservationId: late,
    usage,
    outcome: 'completed',
    attempts: [attempt({ usage })],
  });
  const recordOf = (reservationId: string) =>
    h.prisma.usageRecord.findUniqueOrThrow({ where: { reservationId } });
  const { id: lateUsage, createdAt } = await recordOf(late);
  const parked = await silent();
  const next = async () => {
    h.fakes.events.length = 0;
    await sweep();
    return announced().map((e) => ('count' in e ? [e.count, e.oldestSince] : []));
  };

  expect(await listed()).toEqual([1, 1]);
  expect(await next()).toEqual([[2, createdAt.toISOString()]]);

  // Released without a supplier cost, the request moves to the other list and still waits, once.
  await release(parked, null);
  expect(await listed()).toEqual([0, 2]);
  expect(await next()).toEqual([[2, createdAt.toISOString()]]);

  await decideUsage(lateUsage);
  const moved = await recordOf(parked);
  expect(await listed()).toEqual([0, 1]);
  expect(await next()).toEqual([[1, moved.createdAt.toISOString()]]);

  await decideUsage(moved.id);
  expect(await listed()).toEqual([0, 0]);
  expect(await next()).toEqual([]);
});

it('says nothing while no hold waits, also when requests are under way', async () => {
  const open = await authorize();
  await sweep();
  expect(announced()).toEqual([]);
  await h.billing.release(open, 'done');
});

it.each(['the count', 'the publication'])('sweeps all the same when %s fails', async (what) => {
  const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  const failure = new Error('out of order');
  const alert = h.app.get(WaitingHoldsAlertService);
  const fail = vi.fn(() => {
    throw failure;
  });
  // Only this service sees the broken database: the sweep has its own statements.
  if (what === 'the count')
    Object.assign(alert, { prisma: { client: { reservation: { aggregate: fail } } } });
  else vi.spyOn(h.fakes.bus, 'publish').mockImplementation(fail);
  const reservationId = await abandoned(new Date(Date.now() - HOUR));
  try {
    await sweep();
  } finally {
    Object.assign(alert, { prisma: h.app.get(PrismaService) });
  }
  expect(fail).toHaveBeenCalledTimes(1);
  expect(announced()).toEqual([]);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('waiting holds not announced'));
  vi.restoreAllMocks();
  expect(
    await h.prisma.reservation.findUniqueOrThrow({ where: { id: reservationId } }),
  ).toMatchObject({ status: 'RECONCILE', statusReason: 'EXPIRED_HOLD' });

  await sweep(); // nothing was lost
  expect(announced()).toHaveLength(1);
});

it('announces what waits also when the sweep itself fails', async () => {
  await silent();
  vi.spyOn(h.app.get(ReservationsService), 'sweepExpired').mockRejectedValue(new Error('down'));
  await expect(sweep()).rejects.toThrow('down');
  expect(announced()).toHaveLength(1);
});
