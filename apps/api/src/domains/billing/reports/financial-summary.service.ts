// Operator totals, derived from the ledger, usage records and subscription terms.
//
// Revenue counts only what customers paid for: write-offs, promotional credit and reseller
// transfers are reported next to it, never inside it.
import { Inject, Injectable } from '@nestjs/common';
import { CLOCK, formatNanoUsd, type Clock, type FinancialSummaryDto } from '@muxai/contracts';
import { grossMarginBps, grossProfit, recognizedRevenue } from '@muxai/billing';
import { Prisma } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { totalOf } from '../ledger/ledger.service.ts';

export interface SummaryFilter {
  from?: Date | undefined;
  to?: Date | undefined;
  workspaceIds?: string[] | undefined;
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

    const [flow, usage, liability, recognized] = await Promise.all([
      this.flow(from, to, only('t.workspace_id')),
      this.usage(from, to, only('workspace_id')),
      this.liability(to, only('a.workspace_id'), only('t.workspace_id')),
      this.recognized(from, to, workspaceIds),
    ]);
    const netRevenue = usage.paid - flow.paidUsageRefunds + recognized.inRange;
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
      subscriptionRevenue: formatNanoUsd(recognized.inRange),
      netServiceRevenue: formatNanoUsd(netRevenue),
      supplierCost: formatNanoUsd(usage.cost),
      pendingCostRecords: usage.pending,
      grossProfit: formatNanoUsd(grossProfit(netRevenue, usage.cost)),
      grossMarginBps: margin === null ? null : Number(margin), // non-money: basis points
      creditLiability: formatNanoUsd(liability.wallets + liability.deferred - recognized.untilTo),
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
      { paid: string; promo: string; writtenOff: string; cost: string; pending: number }[]
    >`
      SELECT COALESCE(SUM(charged_paid), 0)::text AS paid,
             COALESCE(SUM(charged_promo), 0)::text AS promo,
             COALESCE(SUM(written_off) FILTER (WHERE funding::text = 'WALLET'), 0)::text AS "writtenOff",
             COALESCE(SUM(COALESCE(supplier_cost, known_supplier_cost)), 0)::text AS cost,
             (COUNT(*) FILTER (WHERE supplier_cost IS NULL))::int AS pending
      FROM usage_records WHERE created_at >= ${from} AND created_at < ${to} ${only}`;
    return {
      paid: BigInt(row?.paid ?? '0'),
      promo: BigInt(row?.promo ?? '0'),
      writtenOff: BigInt(row?.writtenOff ?? '0'),
      cost: BigInt(row?.cost ?? '0'),
      pending: row?.pending ?? 0,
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

  /** Straight-line from the paid terms, net of subscription refunds. */
  private async recognized(from: Date, to: Date, workspaceIds: string[] | undefined) {
    const terms = await this.prisma.client.subscriptionTerm.findMany({
      where: {
        createdAt: { lt: to },
        ...(workspaceIds ? { workspaceId: { in: workspaceIds } } : {}),
      },
      include: { payment: { select: { ledgerTransactionId: true } } },
    });
    const originals = terms.flatMap((term) => term.payment.ledgerTransactionId ?? []);
    const refunds = await this.prisma.client.ledgerTransaction.findMany({
      where: { type: 'REFUND', relatedTransactionId: { in: originals } },
      include: { legs: true },
    });
    let inRange = 0n;
    let untilTo = 0n;
    for (const { payment, ...term } of terms) {
      const own = refunds
        .filter((r) => r.relatedTransactionId === payment.ledgerTransactionId)
        .map((r) => ({ amount: totalOf(r), at: r.createdAt }));
      const until = recognizedRevenue({ ...term, refunds: own }, to);
      untilTo += until;
      inRange += until - recognizedRevenue({ ...term, refunds: own }, from);
    }
    return { inRange, untilTo };
  }
}
