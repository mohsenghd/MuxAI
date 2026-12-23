// Results of supply accounts over a range: the one computation behind the summary, the overview,
// the plan and the financial report, so they cannot disagree.
import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  CLOCK,
  formatNanoUsd,
  type Clock,
  type NanoUsd,
  type SupplyEconomicsRowDto,
  type SupplyProfitBasis,
} from '@muxai/contracts';
import {
  fixedExpenseBefore,
  incrementalExpenseBefore,
  perMillionUnits,
  purchaseCost,
  ratioBps,
  startOfUtcMonth,
  totalLandedCost,
  totalTokens,
} from '@muxai/billing';
import type { SupplyExpense } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { AccountUsageService, sumUsage, type UsageLine } from './account-usage.service.ts';

export interface Figures {
  /** Fixed payments made in the range. */
  paid: NanoUsd;
  recognized: NanoUsd;
  /** Invoiced and metered usage fees. */
  incremental: NanoUsd;
  revenue: NanoUsd;
  promo: NanoUsd;
  subscription: NanoUsd;
  pending: number;
  tokens: bigint;
  unknownUsage: number;
  estimatedUsage: number;
}
export const NO_FIGURES: Readonly<Figures> = {
  paid: 0n,
  recognized: 0n,
  incremental: 0n,
  revenue: 0n,
  promo: 0n,
  subscription: 0n,
  pending: 0,
  tokens: 0n,
  unknownUsage: 0,
  estimatedUsage: 0,
};

export const addFigures = (a: Readonly<Figures>, b: Readonly<Figures>): Figures => ({
  paid: a.paid + b.paid,
  recognized: a.recognized + b.recognized,
  incremental: a.incremental + b.incremental,
  revenue: a.revenue + b.revenue,
  promo: a.promo + b.promo,
  subscription: a.subscription + b.subscription,
  pending: a.pending + b.pending,
  tokens: a.tokens + b.tokens,
  unknownUsage: a.unknownUsage + b.unknownUsage,
  estimatedUsage: a.estimatedUsage + b.estimatedUsage,
});

export function usageFigures(lines: readonly UsageLine[]): Figures {
  const usage = sumUsage(lines);
  return {
    ...NO_FIGURES,
    incremental: usage.fees,
    revenue: usage.revenue,
    promo: usage.promo,
    subscription: usage.subscription,
    pending: usage.pending,
    tokens: totalTokens(usage.quantities),
    unknownUsage: usage.unknownUsage,
    estimatedUsage: usage.estimatedUsage,
  };
}

/** Own metering is a measurement unless a part was estimated; anything unknown lowers confidence. */
export const certaintyOf = (usage: Pick<Figures, 'unknownUsage' | 'estimatedUsage'>) => ({
  usageSource: usage.estimatedUsage > 0 ? ('ESTIMATED' as const) : ('MEASURED' as const),
  confidence: usage.unknownUsage + usage.estimatedUsage > 0 ? ('LOW' as const) : ('HIGH' as const),
  unknownUsageAttempts: usage.unknownUsage,
});

export const optionalAmount = (amount: NanoUsd | null): string | null =>
  amount === null ? null : formatNanoUsd(amount);

export function toResult(
  figures: Readonly<Figures>,
  grossProfitBasis: SupplyProfitBasis = 'FULL',
): Omit<SupplyEconomicsRowDto, 'line' | 'key' | 'label'> {
  const profit = figures.revenue - figures.recognized - figures.incremental;
  return {
    procurementPaid: formatNanoUsd(figures.paid),
    recognizedExpense: formatNanoUsd(figures.recognized),
    incrementalExpense: formatNanoUsd(figures.incremental),
    attributedNetRevenue: formatNanoUsd(figures.revenue),
    promoUsage: formatNanoUsd(figures.promo),
    subscriptionUsageValue: formatNanoUsd(figures.subscription),
    grossProfit: formatNanoUsd(profit),
    grossProfitBasis,
    // An unknown cost is not zero: no margin is stated while one is open.
    grossMarginBps: figures.pending > 0 ? null : toBps(ratioBps(profit, figures.revenue)),
    pendingCostRecords: figures.pending,
    consumedTokens: figures.tokens.toString(),
    ...certaintyOf(figures),
    costPerMillionTokens: optionalAmount(perMillionUnits(figures.recognized, figures.tokens)),
    revenuePerMillionTokens: optionalAmount(perMillionUnits(figures.revenue, figures.tokens)),
  };
}

/** A tiny denominator against a large cost: keep the ratio within safe integers. */
export function toBps(bps: bigint | null): number | null {
  if (bps === null) return null;
  const limit = 2_147_483_647n;
  return Number(bps < -limit ? -limit : bps > limit ? limit : bps); // non-money: basis points
}

export interface AccountPeriod {
  /** `null` = cost recorded for an agreement only. */
  accountId: string | null;
  agreementId: string | null;
  /** Invoiced usage fees; part of `figures.incremental`. */
  invoiced: NanoUsd;
  /** Whole cost of the entries in service in the range, recognized in it or not. */
  inService: { purchase: NanoUsd; landed: NanoUsd };
  usage: UsageLine[];
  figures: Figures;
}

@Injectable()
export class SupplyFiguresService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly usage: AccountUsageService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** Default: the current UTC month to date. `to` is exclusive. */
  range(query: { from?: string | undefined; to?: string | undefined }): { from: Date; to: Date } {
    // One millisecond later includes what was written at this instant.
    const end = new Date(this.clock.now().getTime() + 1);
    const to = query.to ? new Date(query.to) : end;
    if (to > end) {
      throw AppError.badRequest('VALIDATION_ERROR', 'Results exist only up to now', {
        field: 'to',
      });
    }
    const from = query.from ? new Date(query.from) : startOfUtcMonth(new Date(to.getTime() - 1));
    if (from >= to) {
      throw AppError.badRequest('VALIDATION_ERROR', 'from must precede to', { field: 'from' });
    }
    return { from, to };
  }

  /** One entry per account with a cost or usage in the range, and per agreement with own costs. */
  async between(from: Date, to: Date): Promise<AccountPeriod[]> {
    const [entries, lines] = await Promise.all([
      this.prisma.client.supplyExpense.findMany({
        where: {
          OR: [
            { paidAt: { gte: from, lt: to } },
            {
              recognition: 'STRAIGHT_LINE',
              servicePeriodStart: { lt: to },
              servicePeriodEnd: { gte: from },
            },
          ],
        },
      }),
      this.usage.lines(this.prisma.client, null, from, to),
    ]);
    const byKey = new Map<string, { entries: SupplyExpense[]; period: AccountPeriod }>();
    const at = (accountId: string | null, agreementId: string | null) => {
      const key = accountId === null ? `agreement:${agreementId ?? ''}` : `account:${accountId}`;
      let found = byKey.get(key);
      if (!found) {
        const period = {
          accountId,
          agreementId,
          invoiced: 0n,
          inService: { purchase: 0n, landed: 0n },
          usage: [],
          figures: NO_FIGURES,
        };
        found = { entries: [], period };
        byKey.set(key, found);
      }
      return found;
    };
    for (const entry of entries) at(entry.accountId, entry.agreementId).entries.push(entry);
    for (const line of lines) at(line.accountId, null).period.usage.push(line);
    return [...byKey.values()].map(({ entries: own, period }) => {
      const difference = (before: typeof fixedExpenseBefore) => before(own, to) - before(own, from);
      const invoiced = difference(incrementalExpenseBefore);
      const usage = usageFigures(period.usage);
      const inService = own.filter(
        ({ recognition, paidAt, servicePeriodStart: start, servicePeriodEnd: end }) =>
          recognition === 'IMMEDIATE'
            ? paidAt >= from && paidAt < to
            : start !== null && end !== null && start < to && end > from,
      );
      return {
        ...period,
        invoiced,
        inService: { purchase: purchaseCost(inService), landed: totalLandedCost(inService) },
        figures: {
          ...usage,
          incremental: usage.incremental + invoiced,
          recognized: difference(fixedExpenseBefore),
          paid: own
            .filter((e) => e.kind !== 'INCREMENTAL_USAGE' && e.paidAt >= from && e.paidAt < to)
            .reduce((sum, e) => sum + e.amount, 0n),
        },
      };
    });
  }
}
