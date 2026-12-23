// The financial summary broken down by day, model, supplier, route or workspace. Rows are computed from
// usage records, refund transactions and paid terms, and always add up to the summary.
import { Inject, Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import {
  CLOCK,
  DIRECTORY_PORT,
  formatNanoUsd,
  type Clock,
  type DirectoryPort,
  type FinancialReportDto,
  type FinancialReportRow,
  parseNanoUsd,
  type FinancialSummaryDto,
  type NanoUsd,
  type ReportGroup,
} from '@muxai/contracts';
import { grossMarginBps, grossProfit } from '@muxai/billing';
import { Prisma } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import type { Column } from '../exports/csv.ts';
import { optionalPort } from '../gateway-ports.ts';
import { SUPPLY_FINANCIALS_PORT, type SupplyFinancialsPort } from '../supply-ports.ts';
import { reportRange } from './range.ts';
import { readTokens, TOKEN_SUMS, type TokenRow } from './tokens.ts';
import {
  FinancialSummaryService,
  profitBasis,
  type Recognizer,
} from './financial-summary.service.ts';

interface Figures {
  requests: number;
  tokens: TokenTotals;
  usageRevenue: NanoUsd;
  subscriptionRevenue: NanoUsd;
  promoUsage: NanoUsd;
  writtenOff: NanoUsd;
  supplierCost: NanoUsd;
  pending: number;
  fixedCapacity: number;
  /** Set when grouped by workspace. */
  owed: { wallet: NanoUsd; deferred: NanoUsd } | null;
}
type TokenTotals = ReturnType<typeof readTokens>;
const NO_TOKENS: TokenTotals = readTokens({
  input: '0',
  cachedInput: '0',
  cacheWrite: '0',
  output: '0',
});

const ATTEMPT_COLUMN = {
  provider: Prisma.sql`provider_id`,
  route: Prisma.sql`route_id`,
};
/** The supplier or route that served a request or last failed it; '' when none was tried. */
const servedBy = (column: Prisma.Sql) => Prisma.sql`COALESCE((
  SELECT a.${column} FROM usage_attempts a WHERE a.usage_record_id = u.id
  ORDER BY (a.result = 'success') DESC, a.position DESC LIMIT 1), '')`;
const PROVIDER = servedBy(ATTEMPT_COLUMN.provider);
const ROUTE = servedBy(ATTEMPT_COLUMN.route);

const KEY: Record<ReportGroup, { usage: Prisma.Sql; refund: Prisma.Sql }> = {
  day: {
    usage: Prisma.sql`to_char(u.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')`,
    refund: Prisma.sql`to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')`,
  },
  model: { usage: Prisma.sql`u.model_id`, refund: Prisma.sql`u.model_id` },
  workspace: { usage: Prisma.sql`u.workspace_id`, refund: Prisma.sql`u.workspace_id` },
  provider: { usage: PROVIDER, refund: PROVIDER },
  route: { usage: ROUTE, refund: ROUTE },
};

const byAttempt = (groupBy: ReportGroup): groupBy is 'provider' | 'route' =>
  groupBy === 'provider' || groupBy === 'route';

@Injectable()
export class FinancialReportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly summary: FinancialSummaryService,
    @Inject(DIRECTORY_PORT) private readonly directory: DirectoryPort,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly moduleRef: ModuleRef,
  ) {}

  async report(query: {
    groupBy: ReportGroup;
    from?: Date | undefined;
    to?: Date | undefined;
    workspaceId?: string | undefined;
  }): Promise<FinancialReportDto> {
    const { groupBy } = query;
    const { from, to } = reportRange(query, this.clock.now());
    const workspaceIds = query.workspaceId ? [query.workspaceId] : undefined;
    const rows = new Map<string, Figures>();
    const at = (key: string): Figures => {
      let row = rows.get(key);
      if (!row) {
        row = {
          requests: 0,
          tokens: NO_TOKENS,
          usageRevenue: 0n,
          subscriptionRevenue: 0n,
          promoUsage: 0n,
          writtenOff: 0n,
          supplierCost: 0n,
          pending: 0,
          fixedCapacity: 0,
          owed: groupBy === 'workspace' ? { wallet: 0n, deferred: 0n } : null,
        };
        rows.set(key, row);
      }
      return row;
    };
    if (groupBy === 'day') for (const [day] of daysBetween(from, to)) at(day);

    const totals = await this.summary.summarize({ from, to, workspaceIds });
    await this.addUsage(at, groupBy, from, to, workspaceIds);
    if (byAttempt(groupBy)) await this.addAttemptCosts(at, groupBy, from, to, workspaceIds);
    await this.markFixedCapacity(at, groupBy, from, to, workspaceIds);
    const recognizer = await this.summary.recognizer(to, workspaceIds);
    const unallocated = addSubscriptions(at, groupBy, from, to, recognizer);
    if (groupBy === 'workspace') {
      const owed = await this.summary.liabilities(to, workspaceIds, recognizer);
      for (const [id, amounts] of owed) at(id).owed = amounts;
    }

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
      volume: await this.volume(from, to, workspaceIds),
      rows: sorted.map(([key, figures]) => toRow(key, names.get(key) ?? key, figures)),
      unallocatedSubscriptionRevenue: formatNanoUsd(unallocated),
      supply: workspaceIds ? null : await this.supplySection(from, to, totals),
    };
  }

  /** The fixed price of capacity: an expense of the range, not of any request or row. */
  private async supplySection(
    from: Date,
    to: Date,
    totals: FinancialSummaryDto,
  ): Promise<FinancialReportDto['supply']> {
    const port = optionalPort<SupplyFinancialsPort>(this.moduleRef, SUPPLY_FINANCIALS_PORT);
    if (!port) return null;
    const { fixed, invoicedFees, accounts } = await port.costBetween(from, to);
    const revenue = parseNanoUsd(totals.netServiceRevenue);
    const cost = parseNanoUsd(totals.supplierCost) + fixed + invoicedFees;
    return {
      requestProfitBasis: 'CONTRIBUTION_BEFORE_FIXED_CAPACITY_COST',
      fixedCapacityCost: formatNanoUsd(fixed),
      invoicedUsageFees: formatNanoUsd(invoicedFees),
      grossProfitAfterFixedCapacity: formatNanoUsd(grossProfit(revenue, cost)),
      grossMarginAfterFixedCapacityBps: toMarginNumber(
        totals.pendingCostRecords > 0 ? null : grossMarginBps(revenue, cost),
      ),
      accounts,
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
        (TokenRow & {
          key: string;
          requests: number;
          paid: string;
          promo: string;
          writtenOff: string;
          cost: string;
          pending: number;
        })[]
      >`
        SELECT ${KEY[groupBy].usage} AS key, COUNT(*)::int AS requests, ${TOKEN_SUMS},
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
      figures.tokens = readTokens(row); // one row per key
      figures.usageRevenue += BigInt(row.paid);
      figures.promoUsage += BigInt(row.promo);
      figures.writtenOff += BigInt(row.writtenOff);
      if (byAttempt(groupBy)) continue; // see addAttemptCosts
      figures.supplierCost += BigInt(row.cost);
      figures.pending += row.pending;
    }
    for (const row of refunds) at(row.key).usageRevenue -= BigInt(row.paid);
  }

  /**
   * Cost by the supplier or route that caused it: `addUsage` cannot do this, because a request may
   * have failed on one before another served it. Attempts of known cost carry their own. The rest of
   * a request's cost, stated later by an operator, goes to its attempt of unknown cost; so does the
   * pending mark while nobody has stated it. A stated total below the known attempts replaces them.
   */
  private async addAttemptCosts(
    at: (key: string) => Figures,
    groupBy: 'provider' | 'route',
    from: Date,
    to: Date,
    workspaceIds: string[] | undefined,
  ): Promise<void> {
    const only = workspaceIds
      ? Prisma.sql`AND u.workspace_id = ANY(${workspaceIds})`
      : Prisma.empty;
    const column = ATTEMPT_COLUMN[groupBy];
    const records = Prisma.sql`
      SELECT r.*, r.total >= r.known AS split FROM (
        SELECT u.id, ${servedBy(column)} AS served_by, u.supplier_cost IS NULL AS pending,
               COALESCE(u.supplier_cost, u.known_supplier_cost) AS total,
               COALESCE((SELECT SUM(a.supplier_cost) FROM usage_attempts a
                         WHERE a.usage_record_id = u.id), 0) AS known,
               (SELECT a.${column} FROM usage_attempts a
                WHERE a.usage_record_id = u.id AND a.supplier_cost IS NULL
                ORDER BY (a.result = 'success') DESC, a.position DESC LIMIT 1) AS open_attempt
        FROM usage_records u
        WHERE u.created_at >= ${from} AND u.created_at < ${to} ${only}) r`;
    const [costs, pending] = await Promise.all([
      this.prisma.client.$queryRaw<{ key: string; cost: string }[]>`
        WITH records AS (${records})
        SELECT key, SUM(cost)::text AS cost FROM (
          SELECT a.${column} AS key, a.supplier_cost AS cost
          FROM records r JOIN usage_attempts a ON a.usage_record_id = r.id
          WHERE r.split AND a.supplier_cost > 0
          UNION ALL
          SELECT COALESCE(r.open_attempt, r.served_by), r.total - CASE WHEN r.split THEN r.known ELSE 0 END
          FROM records r) parts
        GROUP BY 1`,
      this.prisma.client.$queryRaw<{ key: string; records: number }[]>`
        WITH records AS (${records})
        SELECT COALESCE(a.${column}, r.served_by) AS key, COUNT(DISTINCT r.id)::int AS records
        FROM records r
        LEFT JOIN usage_attempts a ON a.usage_record_id = r.id AND a.supplier_cost IS NULL
        WHERE r.pending
        GROUP BY 1`,
    ]);
    for (const { key, cost } of costs) at(key).supplierCost += BigInt(cost);
    for (const row of pending) at(row.key).pending += row.records;
  }

  /** Rows whose cost leaves out the price of fixed capacity must say so. */
  private async markFixedCapacity(
    at: (key: string) => Figures,
    groupBy: ReportGroup,
    from: Date,
    to: Date,
    workspaceIds: string[] | undefined,
  ): Promise<void> {
    const only = workspaceIds
      ? Prisma.sql`AND u.workspace_id = ANY(${workspaceIds})`
      : Prisma.empty;
    const key = byAttempt(groupBy) ? Prisma.sql`f.${ATTEMPT_COLUMN[groupBy]}` : KEY[groupBy].usage;
    const rows = await this.prisma.client.$queryRaw<{ key: string; records: number }[]>`
      SELECT ${key} AS key, COUNT(DISTINCT u.id)::int AS records
      FROM usage_records u JOIN usage_attempts f ON f.usage_record_id = u.id
      WHERE f.cost_basis::text = 'FIXED_CAPACITY'
        AND u.created_at >= ${from} AND u.created_at < ${to} ${only}
      GROUP BY 1`;
    for (const row of rows) at(row.key).fixedCapacity = row.records;
  }

  private async volume(from: Date, to: Date, workspaceIds: string[] | undefined) {
    const only = workspaceIds
      ? Prisma.sql`AND u.workspace_id = ANY(${workspaceIds})`
      : Prisma.empty;
    const [row] = await this.prisma.client.$queryRaw<
      (TokenRow & { requests: number; activeWorkspaces: number })[]
    >`
      SELECT COUNT(*)::int AS requests, ${TOKEN_SUMS},
             COUNT(DISTINCT u.workspace_id)::int AS "activeWorkspaces"
      FROM usage_records u WHERE u.created_at >= ${from} AND u.created_at < ${to} ${only}`;
    return {
      requests: row?.requests ?? 0,
      ...(row ? readTokens(row) : NO_TOKENS),
      activeWorkspaces: row?.activeWorkspaces ?? 0,
    };
  }
}

/** Returns the revenue that no row can claim. */
function addSubscriptions(
  at: (key: string) => Figures,
  groupBy: ReportGroup,
  from: Date,
  to: Date,
  recognizer: Recognizer,
): NanoUsd {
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
  // An unknown cost is not zero: no margin is stated for a row that has one.
  const margin = figures.pending > 0 ? null : grossMarginBps(revenue, figures.supplierCost);
  return {
    key,
    label,
    requests: figures.requests,
    ...figures.tokens,
    usageRevenue: formatNanoUsd(figures.usageRevenue),
    subscriptionRevenue: formatNanoUsd(figures.subscriptionRevenue),
    promoUsage: formatNanoUsd(figures.promoUsage),
    writtenOff: formatNanoUsd(figures.writtenOff),
    supplierCost: formatNanoUsd(figures.supplierCost),
    pendingCostRecords: figures.pending,
    grossProfit: formatNanoUsd(grossProfit(revenue, figures.supplierCost)),
    grossMarginBps: toMarginNumber(margin),
    ...profitBasis(figures.fixedCapacity),
    walletLiability: figures.owed && formatNanoUsd(figures.owed.wallet),
    deferredRevenue: figures.owed && formatNanoUsd(figures.owed.deferred),
  };
}

/** Rows of a tiny revenue against a large cost: keep the ratio within the DTO's safe integers. */
function toMarginNumber(margin: bigint | null): number | null {
  if (margin === null) return null;
  const min = -2_147_483_648n;
  return Number(margin < min ? min : margin); // non-money: basis points
}

export const FINANCIAL_COLUMNS: Column<FinancialReportRow>[] = [
  { header: 'key', text: true, value: (r) => r.key },
  { header: 'name', text: true, value: (r) => r.label },
  { header: 'requests', value: (r) => r.requests },
  { header: 'input_tokens', value: (r) => r.inputTokens },
  { header: 'cached_input_tokens', value: (r) => r.cachedInputTokens },
  { header: 'cache_write_tokens', value: (r) => r.cacheWriteTokens },
  { header: 'output_tokens', value: (r) => r.outputTokens },
  { header: 'usage_revenue_usd', value: (r) => r.usageRevenue },
  { header: 'subscription_revenue_usd', value: (r) => r.subscriptionRevenue },
  { header: 'promo_usage_usd', value: (r) => r.promoUsage },
  { header: 'written_off_usd', value: (r) => r.writtenOff },
  { header: 'supplier_cost_usd', value: (r) => r.supplierCost },
  { header: 'pending_cost_records', value: (r) => r.pendingCostRecords },
  { header: 'gross_profit_usd', value: (r) => r.grossProfit },
  { header: 'gross_margin_bps', value: (r) => r.grossMarginBps },
  { header: 'wallet_liability_usd', value: (r) => r.walletLiability },
  { header: 'deferred_revenue_usd', value: (r) => r.deferredRevenue },
  { header: 'gross_profit_basis', value: (r) => r.grossProfitBasis ?? null },
];
