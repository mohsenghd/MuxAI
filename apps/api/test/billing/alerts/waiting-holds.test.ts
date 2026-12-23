// Credit that stays held until an operator decides is announced by every run of the sweep.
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
  cents,
  expectReconciled,
  fund,
  id,
  operator,
  pricedModel,
  startHarness,
  type Harness,
} from '../harness.ts';

const HOUR = 3_600_000;
let h: Harness;
let modelId: string;
let ws: string;
const sweep = () => h.runJob(BILLING_JOBS.sweepReservations);
const release = (reservationId: string) =>
  h.app.get(ReservationsService).resolveHold(operator, reservationId, {
    action: 'release',
    supplierCost: null,
    reason: 'provider console',
  });
const announced = () => h.fakes.events.filter((e) => e.type === 'holds.waiting_for_operator');

beforeAll(async () => {
  h = await startHarness();
  modelId = await pricedModel(h);
  ws = id('ws');
  await fund(h, ws, 10_000);
});
// The event counts the whole platform, and other files leave holds behind.
beforeEach(async () => {
  await sweep();
  const left = await h.prisma.reservation.findMany({
    where: { status: 'RECONCILE' },
    select: { id: true },
  });
  for (const hold of left) await release(hold.id);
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
  if (what === 'the count') Object.assign(alert, { prisma: { client: { $queryRaw: fail } } });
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
