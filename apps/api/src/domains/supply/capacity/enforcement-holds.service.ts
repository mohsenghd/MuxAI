// Enforcement holds: a supplier's decision against an account, or a whole contract, that MuxAI
// respects until an operator has reviewed it.
import { Inject, Injectable } from '@nestjs/common';
import { AppError, AUDIT_PORT, CLOCK } from '@muxai/contracts';
import type {
  AuditPort,
  Clock,
  EnforcementHoldCause,
  EnforcementHoldView,
  Principal,
  SupplyCapacityPort,
} from '@muxai/contracts';
import type { SupplyEnforcementHold } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { AccountScopesService } from './account-scopes.service.ts';
import { inTransaction, type Tx } from './database.ts';
import type { AccountScopes } from './quota-state.ts';
import { inScopes, lockCounters, lockGroups, scopeKeys, type ScopeKey } from './scope-state.ts';

interface Placement {
  cause: EnforcementHoldCause;
  originAccountId: string | null;
  /** Scopes of the origin account; `null` for an operator hold. */
  origin: AccountScopes | null;
  incidentId?: string;
  detail: string;
}

@Injectable()
export class EnforcementHoldsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scopes: AccountScopesService,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async place(
    input: Parameters<SupplyCapacityPort['placeHold']>[0],
    principal: Principal | null = null,
  ): Promise<string> {
    const { scope, scopeId, ...rest } = input;
    const accountId = rest.originAccountId ?? (scope === 'ACCOUNT' ? scopeId : null);
    const origin = accountId === null ? null : await this.scopes.of(accountId);
    return inTransaction(this.prisma.client, async (tx) => {
      // An account may be leaving a group at this moment. Whoever moves it holds these rows until
      // it has moved, so afterwards either that change sees the hold or the hold came after it.
      if (origin) await lockCounters(tx, origin);
      else if (scope === 'QUOTA_GROUP') await lockGroups(tx, [scopeId]);
      return this.placeIn(tx, { scope, scopeId }, { ...rest, origin }, principal);
    });
  }

  /** Last step of a transaction: nothing else may be locked after it. */
  async placeIn(
    tx: Tx,
    target: ScopeKey,
    placement: Placement,
    principal: Principal | null = null,
  ): Promise<string> {
    // Two accounts that fail at the same moment must see each other.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('supply.enforcement-holds', 0))`;
    const id = await this.placeOne(tx, target, placement, principal);
    const { origin, cause } = placement;
    if (origin && target.scope === 'ACCOUNT') {
      const wider =
        cause === 'POLICY_RESTRICTION'
          ? scopeKeys(origin).filter(({ scope }) => scope !== 'ACCOUNT')
          : cause === 'AUTHENTICATION'
            ? await this.sharedWithAnotherFailure(tx, origin)
            : [];
      for (const key of wider) await this.placeOne(tx, key, placement, principal);
    }
    return id;
  }

  /** The narrowest scope this account shares with each other account that failed to sign in. */
  private async sharedWithAnotherFailure(tx: Tx, origin: AccountScopes): Promise<ScopeKey[]> {
    const others = await tx.supplyEnforcementHold.findMany({
      where: {
        scope: 'ACCOUNT',
        cause: 'AUTHENTICATION',
        liftedAt: null,
        scopeId: { not: origin.accountId },
        originAgreementId: origin.agreementId,
      },
    });
    const shared = others.map((other): ScopeKey => {
      const group = origin.quotaGroupIds.find((id) => other.originQuotaGroupIds.includes(id));
      return group === undefined
        ? { scope: 'AGREEMENT', scopeId: origin.agreementId }
        : { scope: 'QUOTA_GROUP', scopeId: group };
    });
    return [...new Map(shared.map((key) => [`${key.scope}:${key.scopeId}`, key])).values()];
  }

  private async placeOne(
    tx: Tx,
    { scope, scopeId }: ScopeKey,
    { cause, originAccountId, origin, incidentId, detail }: Placement,
    principal: Principal | null,
  ): Promise<string> {
    const open = await tx.supplyEnforcementHold.findFirst({
      where: { scope, scopeId, cause, liftedAt: null },
    });
    if (open) {
      if (open.incidentId === null && incidentId !== undefined) {
        await tx.supplyEnforcementHold.update({ where: { id: open.id }, data: { incidentId } });
      }
      return open.id;
    }
    const placed = await tx.supplyEnforcementHold.create({
      data: {
        scope,
        scopeId,
        cause,
        originAccountId,
        originAgreementId: origin?.agreementId ?? null,
        originQuotaGroupIds: origin?.quotaGroupIds ?? [],
        incidentId: incidentId ?? null,
        detail,
        placedAt: this.clock.now(),
      },
    });
    await this.audit.record(
      {
        principal,
        workspaceId: null,
        action: 'supply.hold_placed',
        targetType: 'supply_enforcement_hold',
        targetId: placed.id,
        metadata: { scope, scopeId, cause, originAccountId, detail },
      },
      { transaction: tx },
    );
    return placed.id;
  }

  async lift(
    holdId: string,
    review: { operatorUserId: string; reason: string },
    principal: Principal | null = null,
  ): Promise<SupplyEnforcementHold> {
    if (review.reason.trim() === '' || review.operatorUserId === '') {
      throw AppError.badRequest(
        'VALIDATION_ERROR',
        'Lifting a hold needs an operator and a reason',
      );
    }
    return inTransaction(this.prisma.client, async (tx) => {
      const { count } = await tx.supplyEnforcementHold.updateMany({
        where: { id: holdId, liftedAt: null },
        data: {
          liftedAt: this.clock.now(),
          liftedByUserId: review.operatorUserId,
          liftReason: review.reason,
        },
      });
      const hold = await tx.supplyEnforcementHold.findUnique({ where: { id: holdId } });
      if (!hold) throw AppError.notFound('Hold not found');
      if (count === 0)
        throw AppError.conflict('HOLD_ALREADY_LIFTED', 'The hold was already lifted');
      await this.audit.record(
        {
          principal,
          workspaceId: null,
          action: 'supply.hold_lifted',
          targetType: 'supply_enforcement_hold',
          targetId: holdId,
          metadata: {
            scope: hold.scope,
            scopeId: hold.scopeId,
            cause: hold.cause,
            operatorUserId: review.operatorUserId,
            reason: review.reason,
          },
        },
        { transaction: tx },
      );
      return hold;
    });
  }
}

export function openHolds(tx: Tx, scopes: AccountScopes): Promise<SupplyEnforcementHold[]> {
  return tx.supplyEnforcementHold.findMany({
    where: { liftedAt: null, ...inScopes(scopes) },
    orderBy: [{ placedAt: 'asc' }, { id: 'asc' }],
  });
}

export function holdView(hold: SupplyEnforcementHold): EnforcementHoldView {
  return {
    id: hold.id,
    scope: hold.scope,
    scopeId: hold.scopeId,
    cause: hold.cause,
    originAccountId: hold.originAccountId,
    incidentId: hold.incidentId,
    placedAt: hold.placedAt.toISOString(),
  };
}
