// The financial summary broken down by day, model, supplier or workspace. Rows are computed from
// usage records, refund transactions and paid terms, and always add up to the summary.
import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  CLOCK,
  DIRECTORY_PORT,
  formatNanoUsd,
  type Clock,
  type DirectoryPort,
  type FinancialReportDto,
  type FinancialReportRow,
  type NanoUsd,
  type ReportGroup,
} from '@muxai/contracts';
import { grossMarginBps, grossProfit } from '@muxai/billing';
import { Prisma } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { FinancialSummaryService } from './financial-summary.service.ts';

const DAY_MS = 86_400_000;
const MAX_DAYS = 366;

interface Figures {
  requests: number;
  usageRevenue: NanoUsd;
  subscriptionRevenue: NanoUsd;
  promoUsage: NanoUsd;
  writtenOff: NanoUsd;
  supplierCost: NanoUsd;
  pending: number;
}

/** Requests whose supplier served or last failed them; '' when none was tried. */
const SERVED_BY = Prisma.sql`COALESCE((
  SELECT a.provider_id FROM usage_attempts a WHERE a.usage_record_id = u.id
  ORDER BY (a.result = 'success') DESC, a.position DESC LIMIT 1), '')`;

const KEY: Record<ReportGroup, { usage: Prisma.Sql; refund: Prisma.Sql }> = {
  day: {
    usage: Prisma.sql`to_char(u.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')`,
    refund: Prisma.sql`to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')`,
  },
  model: { usage: Prisma.sql`u.model_id`, refund: Prisma.sql`u.model_id` },
  workspace: { usage: Prisma.sql`u.workspace_id`, refund: Prisma.sql`u.workspace_id` },
  provider: { usage: SERVED_BY, refund: SERVED_BY },
};

@Injectable()
export class FinancialReportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly summary: FinancialSummaryService,
    @Inject(DIRECTORY_PORT) private readonly directory: DirectoryPort,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async report(query: {
    groupBy: ReportGroup;
    from?: Date | undefined;
    to?: Date | undefined;
    workspaceId?: string | undefined;
  }): Promise<FinancialReportDto> {
    const { groupBy } = query;
    const to = query.to ?? new Date(this.clock.now().getTime() + 1);
    const from = query.from ?? new Date(to.getTime() - 30 * DAY_MS);
    if (from >= to || to.getTime() - from.getTime() > MAX_DAYS * DAY_MS) {
      throw AppError.badRequest(
        'VALIDATION_ERROR',
        `The range must be 1 to ${String(MAX_DAYS)} days`,
      );
    }
    const workspaceIds = query.workspaceId ? [query.workspaceId] : undefined;
    const rows = new Map<string, Figures>();
    const at = (key: string): Figures => {
      let row = rows.get(key);
      if (!row) {
        row = {
          requests: 0,
          usageRevenue: 0n,
          subscriptionRevenue: 0n,
          promoUsage: 0n,
          writtenOff: 0n,
          supplierCost: 0n,
          pending: 0,
        };
        rows.set(key, row);
      }
      return row;
    };
    if (groupBy === 'day') for (const [day] of daysBetween(from, to)) at(day);

    const totals = await this.summary.summarize({ from, to, workspaceIds });
    await this.addUsage(at, groupBy, from, to, workspaceIds);
    if (groupBy === 'provider') await this.addAttemptCosts(at, from, to, workspaceIds);
    const unallocated = await this.addSubscriptions(at, groupBy, from, to, workspaceIds);

    const names = new Map<string, string>();
    if (groupBy === 'workspace') {
      for (const workspace of await this.directory.getWorkspaces([...rows.keys()])) {
        names.set(workspace.id, workspace.name);
      }
    }
    const sorted = [...rows].sort(([keyA, a], [keyB, b]) => {
      const difference =
        groupBy === 'day'
          ? 0n
          : b.usageRevenue + b.subscriptionRevenue - a.usageRevenue - a.subscriptionRevenue;
      return difference === 0n ? (keyA < keyB ? -1 : 1) : difference > 0n ? 1 : -1;
    });
    return {
      from: from.toISOString(),
      to: to.toISOString(),
      groupBy,
      totals,
      rows: sorted.map(([key, figures]) => toRow(key, names.get(key) ?? key, figures)),
      unallocatedSubscriptionRevenue: formatNanoUsd(unallocated),
    };
  }

  private async addUsage(
    at: (key: string) => Figures,
    groupBy: ReportGroup,
    from: Date,
    to: Date,
    workspaceIds: string[] | undefined,
  ): Promise<void> {
    const only = workspaceIds
      ? Prisma.sql`AND u.workspace_id = ANY(${workspaceIds})`
      : Prisma.empty;
    const [usage, refunds] = await Promise.all([
      this.prisma.client.$queryRaw<
        {
          key: string;
          requests: number;
          paid: string;
          promo: string;
          writtenOff: string;
          cost: string;
          pending: number;
        }[]
      >`
        SELECT ${KEY[groupBy].usage} AS key, COUNT(*)::int AS requests,
               SUM(u.charged_paid)::text AS paid, SUM(u.charged_promo)::text AS promo,
               COALESCE(SUM(u.written_off) FILTER (WHERE u.funding::text = 'WALLET'), 0)::text AS "writtenOff",
               SUM(COALESCE(u.supplier_cost, u.known_supplier_cost))::text AS cost,
               (COUNT(*) FILTER (WHERE u.supplier_cost IS NULL))::int AS pending
        FROM usage_records u
        WHERE u.created_at >= ${from} AND u.created_at < ${to} ${only}
        GROUP BY 1`,
      // Paid credit given back, on the day of the refund, as in the summary.
      this.prisma.client.$queryRaw<{ key: string; paid: string }[]>`
        SELECT ${KEY[groupBy].refund} AS key, SUM(l.original_amount)::text AS paid
        FROM ledger_transactions t
        JOIN usage_records u ON u.request_id = t.related_request_id
        JOIN credit_lots l ON l.source_transaction_id = t.id AND l.kind::text = 'PAID'
        WHERE t.type::text = 'REFUND' AND t.created_at >= ${from} AND t.created_at < ${to} ${only}
        GROUP BY 1`,
    ]);
    for (const row of usage) {
      const figures = at(row.key);
      figures.requests += row.requests;
      figures.usageRevenue += BigInt(row.paid);
      figures.promoUsage += BigInt(row.promo);
      figures.writtenOff += BigInt(row.writtenOff);
      figures.supplierCost += BigInt(row.cost);
      figures.pending += row.pending;
    }
    for (const row of refunds) at(row.key).usageRevenue -= BigInt(row.paid);
  }

  /**
   * `addUsage` put the whole cost of a request on the supplier that served it. Move the cost of
   * failed attempts to the suppliers that caused it.
   */
  private async addAttemptCosts(
    at: (key: string) => Figures,
    from: Date,
    to: Date,
    workspaceIds: string[] | undefined,
  ): Promise<void> {
    const only = workspaceIds
      ? Prisma.sql`AND u.workspace_id = ANY(${workspaceIds})`
      : Prisma.empty;
    const moved = await this.prisma.client.$queryRaw<
      { servedBy: string; providerId: string; cost: string }[]
    >`
      SELECT s.served_by AS "servedBy", a.provider_id AS "providerId", SUM(a.supplier_cost)::text AS cost
      FROM (SELECT u.id, ${SERVED_BY} AS served_by FROM usage_records u
            WHERE u.created_at >= ${from} AND u.created_at < ${to} ${only}) s
      JOIN usage_attempts a ON a.usage_record_id = s.id
      WHERE a.supplier_cost > 0 AND a.provider_id <> s.served_by
      GROUP BY 1, 2`;
    for (const { servedBy, providerId, cost } of moved) {
      at(servedBy).supplierCost -= BigInt(cost);
      at(providerId).supplierCost += BigInt(cost);
    }
  }

  /** Returns the revenue that no row can claim. */
  private async addSubscriptions(
    at: (key: string) => Figures,
    groupBy: ReportGroup,
    from: Date,
    to: Date,
    workspaceIds: string[] | undefined,
  ): Promise<NanoUsd> {
    const recognizer = await this.summary.recognizer(to, workspaceIds);
    if (groupBy === 'day') {
      for (const [day, start, end] of daysBetween(from, to)) {
        at(day).subscriptionRevenue += recognizer.between(start, end);
      }
      return 0n;
    }
    if (groupBy === 'workspace') {
      for (const workspaceId of recognizer.workspaceIds) {
        const amount = recognizer.between(from, to, workspaceId);
        if (amount !== 0n) at(workspaceId).subscriptionRevenue += amount;
      }
      return 0n;
    }
    return recognizer.between(from, to);
  }
}

/** [UTC date, start, end) pieces that cover the range without gaps. */
function daysBetween(from: Date, to: Date): [string, Date, Date][] {
  const days: [string, Date, Date][] = [];
  let start = from;
  while (start < to) {
    const midnight = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate() + 1);
    const end = midnight < to.getTime() ? new Date(midnight) : to;
    days.push([start.toISOString().slice(0, 10), start, end]);
    start = end;
  }
  return days;
}

function toRow(key: string, label: string, figures: Figures): FinancialReportRow {
  const revenue = figures.usageRevenue + figures.subscriptionRevenue;
  const margin = grossMarginBps(revenue, figures.supplierCost);
  return {
    key,
    label,
    requests: figures.requests,
    usageRevenue: formatNanoUsd(figures.usageRevenue),
    subscriptionRevenue: formatNanoUsd(figures.subscriptionRevenue),
    promoUsage: formatNanoUsd(figures.promoUsage),
    writtenOff: formatNanoUsd(figures.writtenOff),
    supplierCost: formatNanoUsd(figures.supplierCost),
    pendingCostRecords: figures.pending,
    grossProfit: formatNanoUsd(grossProfit(revenue, figures.supplierCost)),
    grossMarginBps: toMarginNumber(margin),
  };
}

/** Rows of a tiny revenue against a large cost: keep the ratio within the DTO's safe integers. */
function toMarginNumber(margin: bigint | null): number | null {
  if (margin === null) return null;
  const min = -2_147_483_648n;
  return Number(margin < min ? min : margin); // non-money: basis points
}
