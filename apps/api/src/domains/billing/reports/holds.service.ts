// Credit held for requests that await an operator's review, as the customer sees it. The operator's
// own reasons, suppliers and routes never leave this file.
import { Injectable } from '@nestjs/common';
import {
  formatNanoUsd,
  type CreditHoldsDto,
  type SessionPrincipal,
  type UsageHoldReason,
  type UsageRecordDto,
} from '@muxai/contracts';
import type { Reservation, UsageRecord } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { NEWEST_FIRST } from '../database.ts';

export const MAX_LISTED_HOLDS = 200;

export const WITH_HOLD = {
  reservation: { select: { status: true, amount: true, createdAt: true, closedAt: true } },
} as const;
export type UsageWithHold = UsageRecord & {
  reservation: Pick<Reservation, 'status' | 'amount' | 'createdAt' | 'closedAt'>;
};

/** Without a usage record nobody ever reported how the request ended. */
function holdReason(
  record: Pick<UsageRecord, 'reconciliationReasons'> | null | undefined,
): UsageHoldReason {
  if (!record) return 'interrupted';
  return record.reconciliationReasons.includes('PROVIDER_OUTCOME_UNKNOWN')
    ? 'outcome_unknown'
    : 'usage_unknown';
}

export function toHold(row: UsageWithHold): UsageRecordDto['hold'] {
  const { status, amount, createdAt } = row.reservation;
  if (status !== 'RECONCILE') return null;
  return {
    amount: formatNanoUsd(amount),
    reason: holdReason(row),
    since: createdAt.toISOString(),
  };
}

/**
 * A normal request is recorded and closed at one moment. One whose hold was closed later, or that
 * was charged although its hold had been given back, was decided by an operator.
 */
export function wasReviewed({ reservation, createdAt, charged }: UsageWithHold): boolean {
  if (reservation.status === 'RECONCILE' || reservation.closedAt === null) return false;
  return reservation.closedAt > createdAt || (reservation.status === 'RELEASED' && charged > 0n);
}

@Injectable()
export class HoldsService {
  constructor(private readonly prisma: PrismaService) {}

  /** An ADMIN sees the workspace's holds, a MEMBER those of their own requests. */
  async list(principal: SessionPrincipal): Promise<CreditHoldsDto> {
    const where = {
      status: 'RECONCILE' as const,
      workspaceId: principal.workspaceId,
      ...(principal.role === 'ADMIN' ? {} : { userId: principal.userId }),
    };
    // One snapshot, so the totals belong to the rows.
    const [rows, sums] = await this.prisma.client.$transaction(
      [
        this.prisma.client.reservation.findMany({
          where,
          include: { usageRecord: { select: { id: true, reconciliationReasons: true } } },
          orderBy: NEWEST_FIRST,
          take: MAX_LISTED_HOLDS + 1,
        }),
        this.prisma.client.reservation.groupBy({
          by: ['funding'],
          where,
          orderBy: { funding: 'asc' },
          _sum: { amount: true },
        }),
      ],
      { isolationLevel: 'RepeatableRead' },
    );
    const total = (funding: 'WALLET' | 'SUBSCRIPTION') =>
      formatNanoUsd(sums.find((row) => row.funding === funding)?._sum?.amount ?? 0n);
    return {
      walletHeld: total('WALLET'),
      allowanceHeld: total('SUBSCRIPTION'),
      truncated: rows.length > MAX_LISTED_HOLDS,
      holds: rows.slice(0, MAX_LISTED_HOLDS).map((row) => ({
        id: row.id,
        amount: formatNanoUsd(row.amount),
        funding: row.funding === 'WALLET' ? 'wallet' : 'subscription',
        reason: holdReason(row.usageRecord),
        since: row.createdAt.toISOString(),
        requestId: row.requestId,
        modelId: row.modelId,
        usageRecordId: row.usageRecord?.id ?? null,
      })),
    };
  }
}
