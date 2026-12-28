// The overage gate and the overflow caps as other areas ask about them.
import { Inject, Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { AppError, AUDIT_PORT, CLOCK, OVERAGE_CONTROL_GAPS } from '@muxai/contracts';
import type {
  AccountOverageFacts,
  AuditPort,
  CapacityScopes,
  Clock,
  OverageControlGap,
  OverflowState,
  SupplierBalanceReport,
  SupplyCapacityPort,
} from '@muxai/contracts';
import type { SupplyQuotaDefinition } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { SUPPLY_BALANCE_PORT, type SupplyBalancePort } from '../economics/balance-port.ts';
import { AccountScopesService } from './account-scopes.service.ts';
import type { Tx } from './database.ts';
import { gapsOf, mayOverflow, needsWorstCase, underGate, type SellerSide } from './overage-gate.ts';
import {
  correctKnown,
  inPeriod,
  invoiceOnly,
  notOpen,
  readCaps,
  resolveOpen,
  tightestCap,
} from './overflow.ts';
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
      const scopes = tx ? await scopesIn(tx, accountId) : await this.scopes.of(accountId);
      if (!scopes) continue;
      const db = tx ?? this.prisma.client;
      const definitions = await db.supplyQuotaDefinition.findMany({ where: appliesTo(scopes) });
      // Even without a profile, an explicit metered quota can incur upstream spend.
      if (!about) {
        if (needsWorstCase(null, definitions)) found.set(accountId, ['NO_SUPPLIER_HARD_STOP']);
        continue;
      }
      const now = this.clock.now();
      const gated = underGate(about);
      const side = gated && (await sellerSide(db, accountId, await this.balanceOf(accountId, tx)));
      const gaps = side ? gapsOf(about, about.modelIds, definitions, side, now) : [];
      const { modelIds } = about;
      const missing = await this.unbounded(db, scopes, about, definitions, modelIds, now);
      const all = [...new Set([...missing, ...gaps])];
      all.sort((a, b) => OVERAGE_CONTROL_GAPS.indexOf(a) - OVERAGE_CONTROL_GAPS.indexOf(b));
      if (gated || missing.length > 0) found.set(accountId, all);
    }
    return found;
  }

  /**
   * What is missing where the seller can charge beyond the bundle without a worst case on a cap: an
   * authorization with a cap, the metered rate, or both. As far as known before there is a request: `reserve` decides with the price of each dimension it uses.
   */
  async unbounded(
    db: Tx,
    { accountId }: Pick<AccountScopes, 'accountId'>,
    facts: AccountOverageFacts | null,
    definitions: SupplyQuotaDefinition[],
    modelIds: readonly string[] | undefined,
    now: Date,
  ): Promise<OverageControlGap[]> {
    if (!needsWorstCase(facts, definitions, modelIds)) return [];
    const missing: OverageControlGap[] = mayOverflow(facts) ? [] : ['NO_SUPPLIER_HARD_STOP'];
    if (await lacksMeteredRate(db, accountId, modelIds ?? [], now))
      missing.push('NO_OVERFLOW_RATE');
    return missing;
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
    const [locked] = await tx.$queryRaw<{ state: string }[]>`
      SELECT state::text AS state FROM supply_capacity_reservations WHERE id = ${reservationId} FOR UPDATE`;
    const now = this.clock.now();
    const existing = await tx.supplyOverflowUsage.findUnique({ where: { reservationId } });
    // The fixed-capacity attempt can have been dispatched before the limit was marked metered.
    const row =
      existing ??
      (cost > 0n && (locked?.state === 'SETTLED' || locked?.state === 'RELEASED')
        ? await invoiceOnly(tx, reservationId, cost, now)
        : null);
    if (!row) throw AppError.notFound('This attempt has no overflow');
    if (row.split === 'NONE' && locked?.state === 'RECONCILE') throw notOpen(row);
    if (row.split === 'NONE' && cost === 0n) return;
    const settled = row.split === 'KNOWN' || row.resolvedAt !== null;
    if (settled && row.cost === cost) return;
    const decision = { cost, operatorUserId, reason };
    if (row.split === 'KNOWN') await correctKnown(tx, row, decision, now);
    else if ((row.split === 'UNKNOWN' || row.split === 'NONE') && row.resolvedAt === null) {
      await resolveOpen(tx, row, decision, now);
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
          previousSplit: existing?.split ?? null,
          cost: cost.toString(),
          previousCost: existing?.cost?.toString() ?? null,
          openCost: row.openCost?.toString() ?? null,
          operatorUserId,
          reason,
        },
      },
      { transaction: tx },
    );
  }
}

/**
 * Whether the rate card in force has no metered rate for one of the models. An account without any
 * rate card is not asked about: no request is routed to it. Read only: the table belongs to economics.
 */
async function lacksMeteredRate(
  db: Tx,
  accountId: string,
  modelIds: readonly string[],
  now: Date,
): Promise<boolean> {
  const [answer] = await db.$queryRaw<{ lacks: boolean }[]>`
    WITH card AS (
      SELECT model_id, overflow_input FROM supply_cost_rates
       WHERE version_id = (
         SELECT version_id FROM supply_cost_rates
          WHERE account_id = ${accountId} AND valid_from <= ${now}
          ORDER BY valid_from DESC, sequence DESC LIMIT 1))
    SELECT EXISTS (
      SELECT 1 FROM unnest(${[...modelIds]}::text[]) AS model(id)
       CROSS JOIN LATERAL (
         SELECT overflow_input FROM card WHERE model_id = model.id OR model_id IS NULL
          ORDER BY model_id NULLS LAST LIMIT 1) rate
       WHERE rate.overflow_input IS NULL) AS lacks`;
  return answer!.lacks;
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
