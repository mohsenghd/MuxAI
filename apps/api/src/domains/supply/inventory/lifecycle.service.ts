// The only writer of `supply_accounts.state`: row lock, table check, account event, audit entry.
import { Injectable } from '@nestjs/common';
import { AppError } from '@muxai/contracts';
import type { Principal, SupplyAccountState, TransitionCause } from '@muxai/contracts';
import type { Prisma } from '@muxai/database';
import { transitionRefusal } from './account-lifecycle.ts';
import { InventoryWork, refused, type Tx, type Work } from './support.ts';

export interface TransitionResult {
  changed: boolean;
  from: SupplyAccountState;
}

@Injectable()
export class LifecycleService {
  constructor(private readonly work: InventoryWork) {}

  async apply(
    { tx, note, publish }: Pick<Work, 'tx' | 'note' | 'publish'>,
    accountId: string,
    to: SupplyAccountState,
    cause: TransitionCause,
    expectedFrom?: readonly SupplyAccountState[],
  ): Promise<TransitionResult> {
    const from = await lockAccount(tx, accountId);
    if (from === to || (expectedFrom && !expectedFrom.includes(from)))
      return { changed: false, from };
    if (cause.kind === 'operator' && cause.actorUserId === null)
      throw new Error('an operator transition needs its operator');
    const refusal = transitionRefusal(from, to, cause.kind);
    if (refusal) throw refused(`transition:${to}`, refusal);

    const now = this.work.now();
    await tx.supplyAccount.update({
      where: { id: accountId },
      data: {
        state: to,
        stateChangedAt: now,
        ...(to === 'ARCHIVED' ? { archivedAt: now, routingEnabled: false } : {}),
      },
    });
    // The first activation only.
    if (to === 'ACTIVE')
      await tx.supplyAccount.updateMany({
        where: { id: accountId, activatedAt: null },
        data: { activatedAt: now },
      });
    await tx.supplyAccountEvent.create({
      data: {
        accountId,
        fromState: from,
        toState: to,
        causeKind: cause.kind,
        actorUserId: cause.actorUserId,
        reason: cause.reason,
        incidentId: cause.incidentId ?? null,
        metadata: (cause.metadata ?? {}) as Prisma.InputJsonObject,
        occurredAt: now,
      },
    });
    await note('supply.account.state_changed', 'supply_account', accountId, {
      from,
      to,
      cause: cause.kind,
      reason: cause.reason,
      ...(cause.actorUserId ? { actorUserId: cause.actorUserId } : {}),
      ...(cause.incidentId ? { incidentId: cause.incidentId } : {}),
    });
    publish({
      type: 'supply.account_state_changed',
      accountId,
      from,
      to,
      occurredAt: now.toISOString(),
    });
    return { changed: true, from };
  }

  /** Job: every account whose paid terms have all ended. */
  async expireDue(): Promise<number> {
    const now = this.work.now();
    const due = await this.work.db.supplyAccount.findMany({
      where: {
        state: { in: [...EXPIRABLE] },
        terms: { some: {}, every: { endsAt: { lte: now } } },
      },
      select: { id: true },
    });
    let expired = 0;
    for (const { id } of due) {
      await this.work.run(null, async (work) => {
        await lockAccount(work.tx, id);
        // A renewal may have been recorded since the query.
        const last = await work.tx.supplyTerm.findFirst({
          where: { accountId: id },
          orderBy: { endsAt: 'desc' },
        });
        if (!last || last.endsAt > now) return;
        const { changed } = await this.apply(
          work,
          id,
          'EXPIRED',
          {
            kind: 'expiry',
            actorUserId: null,
            reason: 'term_ended',
            metadata: { termId: last.id },
          },
          EXPIRABLE,
        );
        if (!changed) return;
        expired += 1;
        work.publish({
          type: 'supply.expired',
          accountId: id,
          termId: last.id,
          expiredAt: last.endsAt.toISOString(),
        });
      });
    }
    return expired;
  }
}

const EXPIRABLE = [
  'PENDING_VERIFICATION',
  'READY',
  'ACTIVE',
  'LIMITED',
  'QUOTA_EXHAUSTED',
  'AWAITING_RESET',
  'DEGRADED',
  'MAINTENANCE',
  'EXPIRING',
] as const satisfies readonly SupplyAccountState[];

/** Locks the account row and returns its state. */
export async function lockAccount(tx: Tx, id: string): Promise<SupplyAccountState> {
  const [row] = await tx.$queryRaw<{ state: SupplyAccountState }[]>`
    SELECT state::text AS state FROM supply_accounts WHERE id = ${id} FOR UPDATE`;
  if (!row) throw AppError.notFound();
  return row.state;
}

export function byOperator(principal: Principal, reason: string): TransitionCause {
  if (principal.kind !== 'session') throw AppError.forbidden();
  return { kind: 'operator', actorUserId: principal.userId, reason };
}
