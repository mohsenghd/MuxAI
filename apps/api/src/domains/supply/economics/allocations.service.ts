// Splits the fixed cost of an account over the models and customers that used it, per UTC month.
// A closed month is stored once and never reopened: a cost recorded for it later belongs to the
// next open month, so all months together always carry exactly the recognized cost.
import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  CLOCK,
  formatNanoUsd,
  type Clock,
  type NanoUsd,
  type QuotaUnit,
  type SupplyAllocationQuery,
  type SupplyPeriodAllocationDto,
} from '@muxai/contracts';
import {
  addMonths,
  allocateRecognizedCost,
  consumedUnits,
  fixedExpenseBefore,
  startOfUtcMonth,
} from '@muxai/billing';
import type { SupplyExpense, SupplyRevenueAllocation } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { AccountUsageService, prepaidQuantities, type UsageLine } from './account-usage.service.ts';
import type { Reader, Tx } from './database.ts';
import { lockAccounts } from './expense-book.ts';
import { SupplyDirectoryLookup } from './supply-directory.ts';

/** Requests of the last moments of a month are stored by then. */
const GRACE_MS = 3_600_000;
/**
 * Closing a month adds up all its requests, and the month must stay locked while that happens. With
 * hundreds of thousands of them this takes longer than the 15 s every other transaction may last,
 * and a month that does not fit would never close. No request of a customer waits for it; a new
 * expense of the same account does, for `ENTRY_WAIT_MS`. It ends well inside the job's 15 minutes.
 */
const CLOSE_TIMEOUT_MS = 300_000;

export type AllocationUnit = QuotaUnit | 'PLANNING_VALUE';

interface Split {
  recognized: NanoUsd;
  unit: AllocationUnit;
  lines: {
    modelId: string;
    workspaceId: string;
    consumedUnits: bigint;
    allocatedCost: NanoUsd;
    attributedRevenue: NanoUsd;
  }[];
  unusedCapacityCost: NanoUsd;
}

/** Units and planning value of the lines decide the shares; the sum is exactly `recognized`. */
export function splitCost(
  recognized: NanoUsd,
  usage: readonly UsageLine[],
  allowanceUnit: QuotaUnit,
): Split {
  const measurable = usage.every(
    (line) => consumedUnits(prepaidQuantities(line), allowanceUnit) !== null,
  );
  const unit: AllocationUnit = measurable ? allowanceUnit : 'PLANNING_VALUE';
  const lines = usage
    .map((line) => ({
      line,
      id: JSON.stringify([line.modelId, line.workspaceId]),
      // Metered overflow has a cost of its own: it carries nothing of the prepaid one.
      consumedUnits: consumedUnits(prepaidQuantities(line), allowanceUnit) ?? line.allocated,
    }))
    .filter((share) => share.consumedUnits > 0n || share.line.revenue !== 0n);
  const { allocations, unusedCapacityCost } = allocateRecognizedCost(
    recognized,
    lines.map(({ line, id, consumedUnits: units }) => ({
      id,
      consumedUnits: units,
      cap: line.unrated > 0 ? null : line.allocated,
    })),
  );
  return {
    recognized,
    unit,
    lines: lines.map(({ line, consumedUnits: units }, index) => ({
      modelId: line.modelId,
      workspaceId: line.workspaceId,
      consumedUnits: units,
      allocatedCost: allocations[index]?.amount ?? 0n,
      attributedRevenue: line.revenue,
    })),
    unusedCapacityCost,
  };
}

@Injectable()
export class AllocationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly usage: AccountUsageService,
    private readonly directory: SupplyDirectoryLookup,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async forAccount(
    accountId: string,
    query: SupplyAllocationQuery,
  ): Promise<SupplyPeriodAllocationDto> {
    const now = this.clock.now();
    const start = query.period
      ? new Date(`${query.period}-01T00:00:00.000Z`)
      : startOfUtcMonth(now);
    if (start > now) {
      throw AppError.badRequest('VALIDATION_ERROR', 'The month has not started', {
        field: 'period',
      });
    }
    const account = await this.directory.account(accountId);
    if (!account) throw AppError.notFound('Supply account not found');
    const end = addMonths(start, 1);
    const stored = await this.prisma.client.supplyRevenueAllocation.findMany({
      where: { accountId, periodStart: start, periodEnd: end },
      orderBy: [{ modelId: 'asc' }, { workspaceId: 'asc' }],
    });
    // One millisecond later includes what was written at this instant.
    const until = end <= now ? end : new Date(now.getTime() + 1);
    const split =
      stored.length > 0
        ? readSplit(stored)
        : await this.compute(this.prisma.client, accountId, start, until);
    return {
      accountId,
      accountName: account.displayName,
      periodStart: start.toISOString(),
      periodEnd: end.toISOString(),
      state: stored.length > 0 ? 'CLOSED' : 'PROVISIONAL',
      closedAt: stored[0]?.createdAt.toISOString() ?? null,
      recognizedExpense: formatNanoUsd(split.recognized),
      unit: split.unit,
      lines: split.lines.map((line) => ({
        modelId: line.modelId,
        workspaceId: line.workspaceId,
        consumedUnits: line.consumedUnits.toString(),
        allocatedCost: formatNanoUsd(line.allocatedCost),
        attributedRevenue: formatNanoUsd(line.attributedRevenue),
      })),
      unusedCapacityCost: formatNanoUsd(split.unusedCapacityCost),
    };
  }

  /** Job: closes every month that has ended, for every account with a fixed cost. */
  async closeDue(): Promise<{ closed: number; failed: string[] }> {
    const accounts = await this.prisma.client.$queryRaw<{ accountId: string; first: Date }[]>`
      SELECT account_id AS "accountId",
             MIN(CASE WHEN recognition::text = 'STRAIGHT_LINE' THEN service_period_start ELSE paid_at END) AS first
      FROM supply_expenses
      WHERE account_id IS NOT NULL AND kind::text <> 'INCREMENTAL_USAGE'
      GROUP BY 1 ORDER BY 1`;
    const last = await this.prisma.client.supplyRevenueAllocation.groupBy({
      by: ['accountId'],
      _max: { periodEnd: true },
    });
    const closedUntil = new Map(last.map((row) => [row.accountId, row._max.periodEnd]));
    const due = this.clock.now().getTime() - GRACE_MS;
    let closed = 0;
    const failed: string[] = [];
    for (const { accountId, first } of accounts) {
      let start = closedUntil.get(accountId) ?? startOfUtcMonth(first);
      try {
        for (; addMonths(start, 1).getTime() <= due; start = addMonths(start, 1)) {
          if (await this.close(accountId, start)) closed += 1;
        }
      } catch {
        failed.push(accountId); // its later months wait for this one
      }
    }
    return { closed, failed };
  }

  /** `false` when the month is closed already. */
  close(accountId: string, start: Date): Promise<boolean> {
    const end = addMonths(start, 1);
    return this.prisma.client.$transaction(
      async (tx) => {
        await lockAccounts(tx, [accountId]);
        const period = { accountId, periodStart: start, periodEnd: end };
        if (await tx.supplyRevenueAllocation.findFirst({ where: period })) return false;
        const split = await this.compute(tx, accountId, start, end);
        const common = { ...period, unit: split.unit, createdAt: this.clock.now() };
        await tx.supplyRevenueAllocation.createMany({
          data: [
            ...split.lines.map((line) => ({ ...common, line: 'USED' as const, ...line })),
            // Always written, also for zero: it marks the month as closed.
            { ...common, line: 'UNUSED' as const, allocatedCost: split.unusedCapacityCost },
          ],
        });
        return true;
      },
      { timeout: CLOSE_TIMEOUT_MS },
    );
  }

  private async compute(
    db: Reader | Tx,
    accountId: string,
    start: Date,
    until: Date,
  ): Promise<Split> {
    const [entries, closed, usage, unit] = [
      await db.supplyExpense.findMany({ where: { accountId } }),
      await db.supplyRevenueAllocation.aggregate({
        where: { accountId, periodEnd: { lte: start } },
        _sum: { allocatedCost: true },
        _max: { periodEnd: true },
      }),
      await this.usage.lines(db, [accountId], start, until),
      await this.unitAt(db, accountId, until),
    ];
    const carried =
      closed._max.periodEnd?.getTime() === start.getTime()
        ? (closed._sum.allocatedCost ?? 0n)
        : fixedExpenseBefore(entries, start);
    return splitCost(fixedExpenseBefore(entries, until) - carried, usage, unit);
  }

  /** Unit of the rate card in force at the end of the month. */
  private async unitAt(db: Reader | Tx, accountId: string, until: Date): Promise<QuotaUnit> {
    const rate = await db.supplyCostRate.findFirst({
      where: { accountId, validFrom: { lt: until } },
      orderBy: [{ validFrom: 'desc' }, { sequence: 'desc' }],
      select: { allowanceUnit: true },
    });
    return (rate?.allowanceUnit ?? 'TOKENS_TOTAL') as QuotaUnit;
  }

  /** Units of the rate cards in force, for a split over any range. */
  async unitsAt(db: Reader, until: Date): Promise<Map<string, QuotaUnit>> {
    const rows = await db.$queryRaw<{ accountId: string; unit: QuotaUnit }[]>`
      SELECT DISTINCT ON (account_id) account_id AS "accountId", allowance_unit AS unit
      FROM supply_cost_rates WHERE valid_from < ${until}
      ORDER BY account_id, valid_from DESC, sequence DESC`;
    return new Map(rows.map((row) => [row.accountId, row.unit]));
  }
}

function readSplit(rows: SupplyRevenueAllocation[]): Split {
  let recognized = 0n;
  let unusedCapacityCost = 0n;
  const lines: Split['lines'] = [];
  for (const row of rows) {
    recognized += row.allocatedCost;
    if (row.modelId === null || row.workspaceId === null) unusedCapacityCost += row.allocatedCost;
    else
      lines.push({
        modelId: row.modelId,
        workspaceId: row.workspaceId,
        consumedUnits: row.consumedUnits,
        allocatedCost: row.allocatedCost,
        attributedRevenue: row.attributedRevenue,
      });
  }
  return {
    recognized,
    unit: (rows[0]?.unit ?? 'TOKENS_TOTAL') as AllocationUnit,
    lines,
    unusedCapacityCost,
  };
}

/**
 * What the closed months of an account should add up to: the cost recognized by the end of the last
 * one, from the entries recorded before it was closed.
 */
export const closedMonthsTotal = (
  entries: readonly SupplyExpense[],
  last: { periodEnd: Date; createdAt: Date },
): NanoUsd =>
  fixedExpenseBefore(
    entries.filter((entry) => entry.createdAt <= last.createdAt),
    last.periodEnd,
  );
