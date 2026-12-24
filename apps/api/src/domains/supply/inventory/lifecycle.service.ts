// The only writer of `supply_accounts.state`: row lock, table check, account event, audit entry.
import { Injectable } from '@nestjs/common';
import { AppError } from '@muxai/contracts';
import type { Principal, SupplyAccountState, TransitionCause } from '@muxai/contracts';
import type { Prisma } from '@muxai/database';
import { transitionRefusal } from './account-lifecycle.ts';
import { WITHOUT_ACCESS } from './connection-facts.ts';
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
    // Whoever asks: with a portal login only, an account never leaves its setup.
    if (!WITHOUT_ACCESS.includes(to)) {
      const { providerId, lastVerificationOk } = await tx.supplyAccount.findUniqueOrThrow({
        where: { id: accountId },
        select: { providerId: true, lastVerificationOk: true },
      });
      const connection = await tx.supplyConnection.findUnique({ where: { providerId } });
      if (connection?.accessMethod === 'PORTAL_LOGIN_ONLY')
        throw refused(`transition:${to}`, { code: 'PENDING_TECHNICAL_ACCESS' });
      // Only a person may vouch for what was not checked.
      if (connection && to === 'READY' && cause.kind !== 'operator' && lastVerificationOk !== true)
        throw refused(`transition:${to}`, { code: 'CONNECTION_NOT_VERIFIED' });
    }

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
}

/** States a term's end turns into EXPIRED; the others need a person. */
export const EXPIRABLE = [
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
