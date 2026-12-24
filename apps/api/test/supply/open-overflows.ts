// Suites share one database. A request whose overflow split is unknown waits for an operator, and a
// file without a capacity engine cannot decide about it. So whoever leaves such requests behind
// closes them at the end, through its own application and its own engine.
import type { INestApplicationContext } from '@nestjs/common';
import type { SessionPrincipal } from '@muxai/contracts';
import type { PrismaClient } from '@muxai/database';
import { PrismaService } from '../../src/common/prisma.service.ts';
import { ReservationsService } from '../../src/domains/billing/charging/reservations.service.ts';
import { CapacityReservationsService } from '../../src/domains/supply/capacity/capacity-reservations.service.ts';

const REASON = 'end of the test file';
/** The process died before billing heard of the attempt: only the ID of the request connects the two. */
const lostRequests = (db: PrismaClient) =>
  db.$queryRaw<{ id: string; holdId: string }[]>`
    SELECT r.id, b.id AS "holdId"
      FROM supply_overflow_usages o
      JOIN supply_capacity_reservations r ON r.id = o.reservation_id
      JOIN reservations b ON b.request_id = r.request_id
     WHERE b.status::text = 'RECONCILE' AND r.state::text <> 'HELD'
       AND (r.state::text = 'RECONCILE' OR (o.split::text = 'UNKNOWN' AND o.resolved_at IS NULL))
       AND NOT EXISTS (SELECT 1 FROM usage_records u WHERE u.request_id = r.request_id)
     ORDER BY r.id`;
const OPEN = {
  reconciliation: 'PENDING',
  attempts: { some: { overflowSplit: 'UNKNOWN', overflowResolvedCost: null } },
} as const;

/** Call before the application closes; a settlement the engine still waits for must have arrived. */
export async function closeOpenOverflows(
  app: INestApplicationContext,
  operator: SessionPrincipal,
): Promise<void> {
  const reservations = app.get(ReservationsService);
  const db = app.get(PrismaService).client;
  const { usageRecord, supplyCapacityReservation } = db;
  const lost = await lostRequests(db);
  const open = await usageRecord.findMany({
    where: OPEN,
    select: {
      id: true,
      reservation: { select: { id: true, status: true } },
      attempts: { select: { capacityReservationId: true } },
    },
  });
  // Billing takes no cost while the capacity engine waits for a decision.
  const undecided = await supplyCapacityReservation.findMany({
    where: {
      state: 'RECONCILE',
      id: {
        in: [
          ...open.flatMap((r) => r.attempts.flatMap((a) => a.capacityReservationId ?? [])),
          ...lost.map(({ id }) => id),
        ],
      },
    },
    select: { id: true },
  });
  for (const { id } of undecided) {
    await app
      .get(CapacityReservationsService, { strict: false })
      .resolve(
        id,
        { outcome: 'KEEP_ESTIMATE', reason: REASON },
        { operatorUserId: operator.userId, reason: REASON },
        operator,
      );
  }
  // Confirmed: the worst case of a request that nothing was held for can be zero.
  const decision = { supplierCost: 1n, confirmAboveBound: true, reason: REASON };
  for (const { id, reservation } of open) {
    if (reservation.status === 'RECONCILE')
      await reservations.resolveHold(operator, reservation.id, { action: 'release', ...decision });
    else await reservations.resolveUsage(operator, id, { ...decision, collectUncharged: false });
  }
  for (const holdId of new Set(lost.map((request) => request.holdId)))
    await reservations.resolveHold(operator, holdId, { action: 'release', ...decision });
  const left = (await usageRecord.count({ where: OPEN })) + (await lostRequests(db)).length;
  if (left > 0) throw new Error(`${left} requests with an open overflow are left behind`);
}
