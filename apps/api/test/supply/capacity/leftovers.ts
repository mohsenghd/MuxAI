// One database for every suite. A request beyond a bundle that is still open in billing belongs to a
// row of the capacity engine; whoever leaves the database, or empties the tables of the engine, first
// brings such requests to an end the way an installation does: the holds run out, the sweeper parks
// them, an operator states the cost.
import { emptyUsage, type SessionPrincipal } from '@muxai/contracts';
import type { PrismaClient } from '@muxai/database';
import { ReservationsService } from '../../../src/domains/billing/charging/reservations.service.ts';
import { CapacityReservationsService } from '../../../src/domains/supply/capacity/capacity-reservations.service.ts';
import type { TestApp } from '../../identity/helpers.ts';
import { closeOpenOverflows } from '../open-overflows.ts';

const REASON = 'end of the test file';
const LONGER_THAN_ANY_HOLD = 3 * 3_600_000;

type Db = Pick<PrismaClient, 'usageRecord' | '$queryRaw'>;

/**
 * Open on a cap for a request whose process died before billing heard of the attempt: only the ID of
 * the request connects the two sides. Rows of suites without a customer have no hold in billing.
 */
const unheardOf = (db: Db) =>
  db.$queryRaw<{ id: string; state: string; holdId: string; status: string }[]>`
    SELECT r.id, r.state::text AS state, b.id AS "holdId", b.status::text AS status
      FROM supply_overflow_usages u
      JOIN supply_capacity_reservations r ON r.id = u.reservation_id
      JOIN reservations b ON b.request_id = r.request_id
     WHERE u.resolved_at IS NULL AND (u.split IS NULL OR u.split = 'UNKNOWN')
       AND NOT EXISTS (SELECT 1 FROM usage_attempts a WHERE a.capacity_reservation_id = r.id)
     ORDER BY r.id`;

export const openOverflows = async (db: Db): Promise<number> =>
  (await db.usageRecord.count({
    where: {
      reconciliation: 'PENDING',
      attempts: { some: { overflowSplit: 'UNKNOWN', overflowResolvedCost: null } },
    },
  })) + (await unheardOf(db)).length;

/** Before the application closes. `userId`: an operator. */
export async function closeLeftovers({ app, clock, db }: TestApp, userId: string): Promise<void> {
  if ((await openOverflows(db)) === 0) return;
  const operator: SessionPrincipal = {
    kind: 'session',
    userId,
    sessionId: 'test',
    workspaceId: '',
    role: 'ADMIN',
    isPlatformOperator: true,
    workspaceIsReseller: false,
  };
  clock.advance(LONGER_THAN_ANY_HOLD);
  const capacity = app.get(CapacityReservationsService);
  const billing = app.get(ReservationsService);
  await capacity.sweepExpired();
  await billing.sweepExpired();
  for (const { id, state, holdId, status } of await unheardOf(db)) {
    if (state === 'RECONCILE')
      await capacity.resolve(
        id,
        { outcome: 'KEEP_ESTIMATE', reason: REASON },
        { operatorUserId: userId, reason: REASON },
        operator,
      );
    if (status === 'RECONCILE')
      await billing.resolveHold(operator, holdId, {
        action: 'settle',
        usage: emptyUsage('provider'),
        supplierCost: 1n,
        confirmAboveBound: true,
        reason: REASON,
      });
  }
  await closeOpenOverflows(app, operator);
  const left = (await unheardOf(db)).map(({ id }) => id);
  if (left.length > 0)
    throw new Error(`open on a cap, and nobody can close it: ${left.join(', ')}`);
}
