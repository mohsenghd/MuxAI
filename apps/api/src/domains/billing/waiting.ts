// What waits for a decision of an operator. The reconciliation lists and the announcement share
// these conditions, so that they never disagree. A request is in one of the two at most.
import type { Prisma } from '@muxai/database';

/** Customer credit is held and the outcome of the request is not known. */
export const WAITING_HOLDS = { status: 'RECONCILE' } satisfies Prisma.ReservationWhereInput;

/** The hold is closed, but the charge or the supplier cost is an open question. */
export const WAITING_USAGE = {
  reconciliation: 'PENDING',
  reservation: { status: { not: 'RECONCILE' } },
} satisfies Prisma.UsageRecordWhereInput;
