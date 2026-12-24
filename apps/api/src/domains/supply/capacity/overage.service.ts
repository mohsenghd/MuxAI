// The overage gate and the overflow caps as other areas ask about them.
import { Inject, Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { AppError, AUDIT_PORT, CLOCK } from '@muxai/contracts';
import type {
  AuditPort,
  CapacityScopes,
  Clock,
  OverageControlGap,
  OverflowState,
  SupplierBalanceReport,
  SupplyCapacityPort,
} from '@muxai/contracts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { SUPPLY_BALANCE_PORT, type SupplyBalancePort } from '../economics/balance-port.ts';
import { AccountScopesService } from './account-scopes.service.ts';
import type { Tx } from './database.ts';
import { gapsOf, underGate, type SellerSide } from './overage-gate.ts';
import { correctKnown, inPeriod, notOpen, readCaps, resolveOpen, tightestCap } from './overflow.ts';
import { appliesTo, type AccountScopes } from './quota-state.ts';

@Injectable()
export class OverageService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scopes: AccountScopesService,
    /** Balances belong to economics, which depends on this module: looked up on use. */
    private readonly modules: ModuleRef,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /**
   * Accounts that are not under the gate have no entry. Inside a transaction everything is read
   * through its handle.
   */
  async gaps(accountIds: readonly string[], tx?: Tx): Promise<Map<string, OverageControlGap[]>> {
    const ids = [...new Set(accountIds)];
    const facts = await this.scopes
      .directory()
      .overageFacts(ids, tx ? { transaction: tx } : undefined);
    const found = new Map<string, OverageControlGap[]>();
    for (const accountId of ids) {
      const about = facts.get(accountId);
      if (!about || !underGate(about)) continue;
      const scopes = tx ? await scopesIn(tx, accountId) : await this.scopes.of(accountId);
      if (!scopes) continue;
      const db = tx ?? this.prisma.client;
      const definitions = await db.supplyQuotaDefinition.findMany({ where: appliesTo(scopes) });
      const side = await sellerSide(db, accountId, await this.balanceOf(accountId, tx));
      found.set(accountId, gapsOf(about, about.modelIds, definitions, side, this.clock.now()));
    }
    return found;
  }

  /** A process without economics knows no balance, which closes nothing and opens nothing. */
  async balanceOf(accountId: string, tx?: Tx): Promise<SupplierBalanceReport | null> {
    let port: SupplyBalancePort;
    try {
      port = this.modules.get<SupplyBalancePort>(SUPPLY_BALANCE_PORT, { strict: false });
    } catch {
      return null; // no economics in this process
    }
    return (await port.latest([accountId], tx ? { transaction: tx } : {})).get(accountId) ?? null;
  }

  /** The tightest cap of each account whose agreement authorizes an overflow. */
  async overflow(accountIds: readonly string[]): Promise<Map<string, OverflowState>> {
    const ids = [...new Set(accountIds)];
    const facts = await this.scopes.directory().overageFacts(ids);
    const states = new Map<string, OverflowState>();
    for (const accountId of ids) {
      const about = facts.get(accountId);
      if (about?.commercialMode !== 'HYBRID' || about.overflowCap === null) continue;
      const scopes = await this.scopes.of(accountId);
      if (!scopes) continue;
      const now = this.clock.now();
      const caps = await readCaps(this.prisma.client, scopes, about.overflowCap);
      const cap = tightestCap(caps, now);
      const { row, scope } = cap;
      // The agreement's figure is for its whole life.
      const period = scope === 'AGREEMENT' ? null : row;
      states.set(accountId, {
        authorized: inPeriod(cap, now),
        capCost: cap.limit,
        heldCost: row?.heldCost ?? 0n,
        spentCost: row?.spentCost ?? 0n,
        openCost: row?.openCost ?? 0n,
        periodStart: period?.validFrom.toISOString() ?? null,
        periodEnd: period?.validTo?.toISOString() ?? null,
      });
    }
    return states;
  }

  /** Billing has established the cost; it posts it in the same transaction. */
  async resolve(
    {
      reservationId,
      cost,
      operatorUserId,
      reason,
    }: Parameters<SupplyCapacityPort['resolveOverflow']>[0],
    tx: Tx,
  ): Promise<void> {
    if (cost < 0n || operatorUserId === '' || reason.trim() === '') {
      throw AppError.badRequest('VALIDATION_ERROR', 'A cost, an operator and a reason are needed');
    }
    // The reservation is the lock: a late settlement may be closing it at the same moment.
    await tx.$queryRaw`
      SELECT id FROM supply_capacity_reservations WHERE id = ${reservationId} FOR UPDATE`;
    const row = await tx.supplyOverflowUsage.findUnique({ where: { reservationId } });
    if (!row) throw AppError.notFound('This attempt has no overflow');
    const settled = row.split === 'KNOWN' || row.resolvedAt !== null;
    if (settled && row.cost === cost) return;
    const decision = { cost, operatorUserId, reason };
    if (row.split === 'KNOWN') await correctKnown(tx, row, decision, this.clock.now());
    else if (row.split === 'UNKNOWN' && row.resolvedAt === null) {
      await resolveOpen(tx, row, decision, this.clock.now());
    } else throw notOpen(row);
    await this.audit.record(
      {
        principal: null,
        workspaceId: null,
        action: 'supply.overflow_resolved',
        targetType: 'supply_capacity_reservation',
        targetId: reservationId,
        metadata: {
          accountId: row.accountId,
          cost: cost.toString(),
          previousCost: row.cost?.toString() ?? null,
          openCost: row.openCost?.toString() ?? null,
          operatorUserId,
          reason,
        },
      },
      { transaction: tx },
    );
  }
}

export async function sellerSide(
  tx: Tx,
  accountId: string,
  balance: SupplierBalanceReport | null,
): Promise<SellerSide> {
  const controls = await tx.supplyOverageControl.findMany({
    where: { accountId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    distinct: ['kind'],
  });
  return { controls, balance };
}

/** The scopes of an account through the caller's transaction, which holds its row. */
async function scopesIn(tx: Tx, accountId: string): Promise<AccountScopes | null> {
  const [found] = await tx.$queryRaw<Pick<CapacityScopes, 'agreementId' | 'quotaGroupIds'>[]>`
    SELECT a.agreement_id AS "agreementId",
           ARRAY(WITH RECURSIVE above (id) AS (
                   SELECT a.quota_group_id
                    UNION
                   SELECT g.parent_group_id FROM supply_quota_groups g JOIN above USING (id))
                 SELECT id FROM above WHERE id IS NOT NULL) AS "quotaGroupIds"
      FROM supply_accounts a WHERE a.id = ${accountId}`;
  return found ? { accountId, ...found } : null;
}
