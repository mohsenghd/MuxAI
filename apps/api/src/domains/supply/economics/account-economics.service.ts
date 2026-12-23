// Result of one supply account: joins the procurement book with the usage it served. Reads only.
import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  CLOCK,
  formatNanoUsd,
  type Clock,
  type SupplyAccountEconomicsDto,
  type SupplyAccountEconomicsQuery,
} from '@muxai/contracts';
import {
  accountResult,
  purchaseCost,
  recognizedFixedExpense,
  recognizedIncrementalExpense,
  totalLandedCost,
} from '@muxai/billing';
import { PrismaService } from '../../../common/prisma.service.ts';
import { ExpenseBook } from './expense-book.ts';
import { SupplyDirectoryLookup } from './supply-directory.ts';

@Injectable()
export class AccountEconomicsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly book: ExpenseBook,
    private readonly directory: SupplyDirectoryLookup,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async forAccount(
    accountId: string,
    query: SupplyAccountEconomicsQuery,
  ): Promise<SupplyAccountEconomicsDto> {
    const now = this.clock.now();
    const asOf = query.asOf ? new Date(query.asOf) : now;
    if (asOf > now) {
      throw AppError.badRequest('VALIDATION_ERROR', 'Results exist only up to now', {
        field: 'asOf',
      });
    }
    const account = await this.directory.account(accountId);
    if (!account) throw AppError.notFound('Supply account not found');
    const termId = query.termId ?? null;
    // `to` is exclusive; one millisecond later includes what was written at this instant.
    let window = { from: new Date(0), to: new Date(asOf.getTime() + 1) };
    if (termId) {
      const term = await this.book.term(this.prisma.client, termId);
      if (term?.accountId !== accountId) throw AppError.notFound('Term not found');
      const { start, end } = term.period;
      window = { from: start, to: end < window.to ? end : window.to };
    }
    const [entries, usage] = await Promise.all([
      this.prisma.client.supplyExpense.findMany({
        where: { accountId, ...(termId ? { termId } : {}) },
      }),
      this.usage(accountId, window.from, window.to),
    ]);
    const landedCost = totalLandedCost(entries);
    const recognizedExpense = recognizedFixedExpense(entries, asOf);
    const incrementalExpense = recognizedIncrementalExpense(entries, asOf) + usage.fees;
    const result = accountResult({
      attributedNetRevenue: usage.revenue,
      recognizedExpense,
      incrementalExpense,
      landedCost,
    });
    // An unknown cost is not zero: no ratio is stated while one is open.
    const stated = (bps: bigint | null) => (usage.pending > 0 ? null : toBps(bps));
    return {
      accountId,
      accountName: account.displayName,
      termId,
      asOf: asOf.toISOString(),
      actual: {
        purchaseCost: formatNanoUsd(purchaseCost(entries)),
        landedCost: formatNanoUsd(landedCost),
        recognizedExpense: formatNanoUsd(recognizedExpense),
        incrementalExpense: formatNanoUsd(incrementalExpense),
        attributedNetRevenue: formatNanoUsd(usage.revenue),
        promoUsage: formatNanoUsd(usage.promo),
        subscriptionUsageValue: formatNanoUsd(usage.subscription),
        grossProfit: formatNanoUsd(result.grossProfit),
        grossMarginBps: stated(result.grossMarginBps),
        returnOnCostBps: stated(result.returnOnCostBps),
        pendingCostRecords: usage.pending,
      },
      planning: {
        allocatedCost: formatNanoUsd(usage.allocated),
        unallocatedAttempts: usage.unallocated,
      },
    };
  }

  /**
   * Revenue belongs to the account whose attempt served the request (or failed it last), usage fees
   * to each account that caused them. A cost an operator stated later goes to the attempt that was
   * open, as in the financial report.
   */
  private async usage(accountId: string, from: Date, to: Date) {
    const [row] = await this.prisma.client.$queryRaw<
      {
        revenue: string;
        promo: string;
        subscription: string;
        fees: string;
        pending: number;
        allocated: string;
        unallocated: number;
      }[]
    >`
      WITH own AS (
        SELECT usage_record_id AS id, COALESCE(SUM(supplier_cost), 0) AS known,
               BOOL_OR(supplier_cost IS NULL) AS open, COALESCE(SUM(allocated_cost), 0) AS allocated,
               COUNT(*) FILTER (WHERE cost_basis::text = 'FIXED_CAPACITY' AND allocated_cost IS NULL) AS unallocated
        FROM usage_attempts WHERE supply_account_id = ${accountId} GROUP BY usage_record_id
      ),
      records AS (
        SELECT u.*, own.known AS own_known, own.open AS own_open, own.allocated, own.unallocated,
               COALESCE((SELECT SUM(a.supplier_cost) FROM usage_attempts a
                         WHERE a.usage_record_id = u.id), 0) AS known,
               (SELECT a.supply_account_id IS NOT DISTINCT FROM ${accountId} FROM usage_attempts a
                WHERE a.usage_record_id = u.id
                ORDER BY (a.result = 'success') DESC, a.position DESC LIMIT 1) AS served,
               (SELECT a.supply_account_id IS NOT DISTINCT FROM ${accountId} FROM usage_attempts a
                WHERE a.usage_record_id = u.id AND a.supplier_cost IS NULL
                ORDER BY (a.result = 'success') DESC, a.position DESC LIMIT 1) AS holds_open
        FROM own JOIN usage_records u ON u.id = own.id
        WHERE u.created_at >= ${from} AND u.created_at < ${to}
      )
      SELECT
        COALESCE(SUM(charged_paid - refunded_paid) FILTER (WHERE served), 0)::text AS revenue,
        COALESCE(SUM(charged_promo - (refunded - refunded_paid))
          FILTER (WHERE served AND funding::text = 'WALLET'), 0)::text AS promo,
        COALESCE(SUM(charged - refunded)
          FILTER (WHERE served AND funding::text = 'SUBSCRIPTION'), 0)::text AS subscription,
        COALESCE(SUM(CASE
          WHEN supplier_cost IS NULL THEN own_known
          WHEN supplier_cost >= known THEN
            own_known + CASE WHEN COALESCE(holds_open, served) THEN supplier_cost - known ELSE 0 END
          WHEN served THEN supplier_cost
          ELSE 0 END), 0)::text AS fees,
        (COUNT(*) FILTER (WHERE supplier_cost IS NULL AND own_open))::int AS pending,
        COALESCE(SUM(allocated), 0)::text AS allocated,
        COALESCE(SUM(unallocated), 0)::int AS unallocated
      FROM records`;
    return {
      revenue: BigInt(row?.revenue ?? '0'),
      promo: BigInt(row?.promo ?? '0'),
      subscription: BigInt(row?.subscription ?? '0'),
      fees: BigInt(row?.fees ?? '0'),
      pending: row?.pending ?? 0,
      allocated: BigInt(row?.allocated ?? '0'),
      unallocated: row?.unallocated ?? 0,
    };
  }
}

/** A tiny revenue against a large cost: keep the ratio within safe integers. */
function toBps(bps: bigint | null): number | null {
  if (bps === null) return null;
  const min = -2_147_483_648n;
  return Number(bps < min ? min : bps); // non-money: basis points
}
