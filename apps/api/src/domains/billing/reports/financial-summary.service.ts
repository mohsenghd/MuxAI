// Operator totals, derived from the ledger, usage records and subscription terms.
//
// Revenue counts only what customers paid for: write-offs, promotional credit and reseller
// transfers are reported next to it, never inside it.
import { Inject, Injectable } from '@nestjs/common';
import {
  CLOCK,
  formatNanoUsd,
  type Clock,
  type FinancialSummaryDto,
  type GrossProfitBasis,
} from '@muxai/contracts';
import { grossMarginBps, grossProfit, recognizedRevenue } from '@muxai/billing';
import { Prisma } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { totalOf } from '../ledger/ledger.service.ts';

export interface SummaryFilter {
  from?: Date | undefined;
  to?: Date | undefined;
  workspaceIds?: string[] | undefined;
}

export interface Recognizer {
  workspaceIds: string[];
  /** Revenue earned from `start` until `end`; negative when a refund outweighs it. */
  between(start: Date, end: Date, workspaceId?: string): bigint;
}

/** Labels a profit whose supplier cost leaves out the fixed price of the capacity used. */
export function profitBasis(fixedCapacityRecords: number): {
  grossProfitBasis: GrossProfitBasis;
  fixedCapacityRecords: number;
} {
  const grossProfitBasis = fixedCapacityRecords > 0 ? 'BEFORE_FIXED_CAPACITY_COST' : 'FULL';
  return { grossProfitBasis, fixedCapacityRecords };
}

@Injectable()
export class FinancialSummaryService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async summarize(filter: SummaryFilter): Promise<FinancialSummaryDto> {
    const from = filter.from ?? new Date(0);
    // `to` is exclusive; one millisecond later includes what was written at this instant.
    const to = filter.to ?? new Date(this.clock.now().getTime() + 1);
    const { workspaceIds } = filter;
    const only = (column: string) =>
      workspaceIds ? Prisma.sql`AND ${Prisma.raw(column)} = ANY(${workspaceIds})` : Prisma.empty;

    const [flow, usage, liability, recognizer] = await Promise.all([
      this.flow(from, to, only('t.workspace_id')),
      this.usage(from, to, only('workspace_id')),
      this.liability(to, only('a.workspace_id'), only('t.workspace_id')),
      this.recognizer(to, workspaceIds),
    ]);
    const subscriptionRevenue = recognizer.between(from, to);
    const deferred = liability.deferred - recognizer.between(new Date(0), to);
    const netRevenue = usage.paid - flow.paidUsageRefunds + subscriptionRevenue;
    const margin = grossMarginBps(netRevenue, usage.cost);
    return {
      deposits: formatNanoUsd(flow.deposits),
      depositRefunds: formatNanoUsd(flow.depositRefunds),
      subscriptionPayments: formatNanoUsd(flow.subscriptionPayments),
      subscriptionRefunds: formatNanoUsd(flow.subscriptionRefunds),
      creditGranted: formatNanoUsd(flow.granted),
      creditExpired: formatNanoUsd(flow.expired),
      resellerTransfers: formatNanoUsd(flow.transfers),
      meteredUsage: formatNanoUsd(usage.paid + usage.promo),
      paidUsage: formatNanoUsd(usage.paid),
      promoUsage: formatNanoUsd(usage.promo),
      writtenOff: formatNanoUsd(usage.writtenOff),
      usageRefunds: formatNanoUsd(flow.usageRefunds),
      subscriptionRevenue: formatNanoUsd(subscriptionRevenue),
      netServiceRevenue: formatNanoUsd(netRevenue),
      supplierCost: formatNanoUsd(usage.cost),
      pendingCostRecords: usage.pending,
      grossProfit: formatNanoUsd(grossProfit(netRevenue, usage.cost)),
      grossMarginBps: margin === null ? null : Number(margin), // non-money: basis points
      ...profitBasis(usage.fixedCapacity),
      walletLiability: formatNanoUsd(liability.wallets),
      deferredRevenue: formatNanoUsd(deferred),
      creditLiability: formatNanoUsd(liability.wallets + deferred),
    };
  }

  private async flow(from: Date, to: Date, only: Prisma.Sql) {
    const [row] = await this.prisma.client.$queryRaw<Record<string, string>[]>`
      SELECT
        COALESCE(SUM(g.amount) FILTER (WHERE g.from_account_id = 'platform:EXTERNAL_PAYMENTS'
          AND g.to_account_id LIKE 'wallet:%'), 0)::text AS deposits,
        COALESCE(SUM(g.amount) FILTER (WHERE g.to_account_id = 'platform:EXTERNAL_PAYMENTS'
          AND g.from_account_id LIKE 'wallet:%'), 0)::text AS "depositRefunds",
        COALESCE(SUM(g.amount) FILTER (WHERE g.to_account_id = 'platform:SUBSCRIPTION_DEFERRED'), 0)::text
          AS "subscriptionPayments",
        COALESCE(SUM(g.amount) FILTER (WHERE g.from_account_id = 'platform:SUBSCRIPTION_DEFERRED'), 0)::text
          AS "subscriptionRefunds",
        COALESCE(SUM(g.amount) FILTER (WHERE g.from_account_id = 'platform:PROMO_FUNDING'), 0)::text AS granted,
        COALESCE(SUM(g.amount) FILTER (WHERE g.to_account_id = 'platform:BREAKAGE'), 0)::text AS expired,
        COALESCE(SUM(g.amount) FILTER (WHERE t.type::text = 'TRANSFER'), 0)::text AS transfers,
        COALESCE(SUM(g.amount) FILTER (WHERE g.from_account_id = 'platform:REVENUE_USAGE'), 0)::text
          AS "usageRefunds",
        COALESCE(SUM((SELECT SUM(l.original_amount) FROM credit_lots l
                      WHERE l.source_transaction_id = t.id AND l.kind::text = 'PAID'))
          FILTER (WHERE g.from_account_id = 'platform:REVENUE_USAGE'), 0)::text AS "paidUsageRefunds"
      FROM ledger_transactions t JOIN ledger_legs g ON g.transaction_id = t.id
      WHERE t.created_at >= ${from} AND t.created_at < ${to} ${only}`;
    const value = (key: string) => BigInt(row?.[key] ?? '0');
    return {
      deposits: value('deposits'),
      depositRefunds: value('depositRefunds'),
      subscriptionPayments: value('subscriptionPayments'),
      subscriptionRefunds: value('subscriptionRefunds'),
      granted: value('granted'),
      expired: value('expired'),
      transfers: value('transfers'),
      usageRefunds: value('usageRefunds'),
      paidUsageRefunds: value('paidUsageRefunds'),
    };
  }

  private async usage(from: Date, to: Date, only: Prisma.Sql) {
    const [row] = await this.prisma.client.$queryRaw<
      {
        paid: string;
        promo: string;
        writtenOff: string;
        cost: string;
        pending: number;
        fixedCapacity: number;
      }[]
    >`
      SELECT COALESCE(SUM(charged_paid), 0)::text AS paid,
             COALESCE(SUM(charged_promo), 0)::text AS promo,
             COALESCE(SUM(written_off) FILTER (WHERE funding::text = 'WALLET'), 0)::text AS "writtenOff",
             COALESCE(SUM(COALESCE(supplier_cost, known_supplier_cost)), 0)::text AS cost,
             (COUNT(*) FILTER (WHERE supplier_cost IS NULL))::int AS pending,
             (COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM usage_attempts a
                WHERE a.usage_record_id = usage_records.id
                  AND a.cost_basis::text = 'FIXED_CAPACITY')))::int AS "fixedCapacity"
      FROM usage_records WHERE created_at >= ${from} AND created_at < ${to} ${only}`;
    return {
      paid: BigInt(row?.paid ?? '0'),
      promo: BigInt(row?.promo ?? '0'),
      writtenOff: BigInt(row?.writtenOff ?? '0'),
      cost: BigInt(row?.cost ?? '0'),
      pending: row?.pending ?? 0,
      fixedCapacity: row?.fixedCapacity ?? 0,
    };
  }

  private async liability(to: Date, walletsOf: Prisma.Sql, deferredOf: Prisma.Sql) {
    const [row] = await this.prisma.client.$queryRaw<{ wallets: string; deferred: string }[]>`
      SELECT
        (SELECT COALESCE(SUM(CASE WHEN g.to_account_id = a.id THEN g.amount ELSE 0 END)
                       - SUM(CASE WHEN g.from_account_id = a.id THEN g.amount ELSE 0 END), 0)
         FROM ledger_accounts a
         JOIN ledger_legs g ON a.id IN (g.to_account_id, g.from_account_id)
         JOIN ledger_transactions t ON t.id = g.transaction_id
         WHERE a.workspace_id IS NOT NULL AND t.created_at < ${to} ${walletsOf})::text AS wallets,
        (SELECT COALESCE(SUM(CASE WHEN g.to_account_id = 'platform:SUBSCRIPTION_DEFERRED'
                                  THEN g.amount ELSE -g.amount END), 0)
         FROM ledger_legs g JOIN ledger_transactions t ON t.id = g.transaction_id
         WHERE 'platform:SUBSCRIPTION_DEFERRED' IN (g.to_account_id, g.from_account_id)
           AND t.created_at < ${to} ${deferredOf})::text AS deferred`;
    return { wallets: BigInt(row?.wallets ?? '0'), deferred: BigInt(row?.deferred ?? '0') };
  }

  /** What each workspace is owed at `to`: unspent credit, and paid service not yet delivered. */
  async liabilities(
    to: Date,
    workspaceIds: string[] | undefined,
    recognizer: Recognizer,
  ): Promise<Map<string, { wallet: bigint; deferred: bigint }>> {
    const only = (column: string) =>
      workspaceIds ? Prisma.sql`AND ${Prisma.raw(column)} = ANY(${workspaceIds})` : Prisma.empty;
    const [wallets, deferred] = await Promise.all([
      this.prisma.client.$queryRaw<{ workspaceId: string; amount: string }[]>`
        SELECT a.workspace_id AS "workspaceId",
               SUM(CASE WHEN g.to_account_id = a.id THEN g.amount ELSE 0 END
                 - CASE WHEN g.from_account_id = a.id THEN g.amount ELSE 0 END)::text AS amount
        FROM ledger_accounts a
        JOIN ledger_legs g ON a.id IN (g.to_account_id, g.from_account_id)
        JOIN ledger_transactions t ON t.id = g.transaction_id
        WHERE a.workspace_id IS NOT NULL AND t.created_at < ${to} ${only('a.workspace_id')}
        GROUP BY 1`,
      this.prisma.client.$queryRaw<{ workspaceId: string; amount: string }[]>`
        SELECT t.workspace_id AS "workspaceId",
               SUM(CASE WHEN g.to_account_id = 'platform:SUBSCRIPTION_DEFERRED'
                        THEN g.amount ELSE -g.amount END)::text AS amount
        FROM ledger_legs g JOIN ledger_transactions t ON t.id = g.transaction_id
        WHERE 'platform:SUBSCRIPTION_DEFERRED' IN (g.to_account_id, g.from_account_id)
          AND t.created_at < ${to} ${only('t.workspace_id')}
        GROUP BY 1`,
    ]);
    const owed = new Map<string, { wallet: bigint; deferred: bigint }>();
    const at = (id: string) => {
      const entry = owed.get(id) ?? { wallet: 0n, deferred: 0n };
      owed.set(id, entry);
      return entry;
    };
    for (const row of wallets) at(row.workspaceId).wallet = BigInt(row.amount);
    for (const { workspaceId, amount } of deferred) {
      at(workspaceId).deferred = BigInt(amount) - recognizer.between(new Date(0), to, workspaceId);
    }
    return new Map([...owed].filter(([, o]) => o.wallet !== 0n || o.deferred !== 0n));
  }

  /** Straight-line revenue of the terms paid before `to`, net of subscription refunds. */
  async recognizer(to: Date, workspaceIds: string[] | undefined): Promise<Recognizer> {
    const rows = await this.prisma.client.subscriptionTerm.findMany({
      where: {
        createdAt: { lt: to },
        ...(workspaceIds ? { workspaceId: { in: workspaceIds } } : {}),
      },
      include: { payment: { select: { ledgerTransactionId: true } } },
    });
    const originals = rows.flatMap((term) => term.payment.ledgerTransactionId ?? []);
    const refunds = await this.prisma.client.ledgerTransaction.findMany({
      where: { type: 'REFUND', relatedTransactionId: { in: originals } },
      include: { legs: true },
    });
    const terms = rows.map(({ payment, ...term }) => ({
      ...term,
      refunds: refunds
        .filter((r) => r.relatedTransactionId === payment.ledgerTransactionId)
        .map((r) => ({ amount: totalOf(r), at: r.createdAt })),
    }));
    return {
      workspaceIds: [...new Set(terms.map((term) => term.workspaceId))],
      between: (start, end, workspaceId) =>
        terms
          .filter((term) => workspaceId === undefined || term.workspaceId === workspaceId)
          .reduce(
            (sum, term) => sum + recognizedRevenue(term, end) - recognizedRevenue(term, start),
            0n,
          ),
    };
  }
}
