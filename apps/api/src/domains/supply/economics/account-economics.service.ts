// Result of one supply account: joins the procurement book with the usage it served. Reads only.
import { Inject, Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import {
  AppError,
  CLOCK,
  formatNanoUsd,
  type Clock,
  type QuotaUnit,
  type SupplyAccountEconomicsDto,
  type SupplyAccountEconomicsQuery,
} from '@muxai/contracts';
import {
  accountResult,
  consumedUnits,
  dailyAverage,
  perMillionUnits,
  projectForward,
  purchaseCost,
  ratioBps,
  recognizedFixedExpense,
  recognizedIncrementalExpense,
  targetRevenue,
  totalLandedCost,
  totalTokens,
} from '@muxai/billing';
import { PrismaService } from '../../../common/prisma.service.ts';
import { optionalPort } from '../../billing/gateway-ports.ts';
import { PRICE_LIMITS_PORT, type PriceLimitsPort } from '../../billing/supply-ports.ts';
import {
  AccountUsageService,
  prepaidQuantities,
  sumUsage,
  type UsageTotals,
} from './account-usage.service.ts';
import { capacityFigure, governingWindow, SupplyCapacityLookup } from './capacity-view.ts';
import { ExpenseBook, type RecordedTerm } from './expense-book.ts';
import { certaintyOf, optionalAmount as optional, toBps } from './figures.ts';
import { SupplyDirectoryLookup } from './supply-directory.ts';

const DAY_MS = 86_400_000;
export const TRAILING_DAYS = 7;

const later = (a: Date, b: Date) => (a > b ? a : b);
const earlier = (a: Date, b: Date) => (a < b ? a : b);

@Injectable()
export class AccountEconomicsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly book: ExpenseBook,
    private readonly directory: SupplyDirectoryLookup,
    private readonly accountUsage: AccountUsageService,
    private readonly capacity: SupplyCapacityLookup,
    private readonly moduleRef: ModuleRef,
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
    const until = new Date(asOf.getTime() + 1);
    let window = { from: new Date(0), to: until };
    if (termId) {
      const term = await this.book.term(this.prisma.client, termId);
      if (term?.accountId !== accountId) throw AppError.notFound('Term not found');
      const { start, end } = term.period;
      window = { from: start, to: earlier(end, until) };
    }
    const [entries, usage, terms, capacityComparison] = await Promise.all([
      this.prisma.client.supplyExpense.findMany({
        where: { accountId, ...(termId ? { termId } : {}) },
      }),
      this.usage(accountId, window.from, window.to),
      this.book.terms(this.prisma.client, [accountId]),
      this.accountUsage.capacityComparison(this.prisma.client, [accountId], window.from, window.to),
    ]);
    const landedCost = totalLandedCost(entries);
    // Without a term nobody recorded what the capacity cost. That is unknown, not free.
    const isRecorded = entries.some((e) => e.termId !== null && e.kind !== 'INCREMENTAL_USAGE');
    const ifKnown = (amount: bigint | null) => (isRecorded ? optional(amount) : null);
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
    const tokens = totalTokens(usage.quantities);
    const prices = optionalPort<PriceLimitsPort>(this.moduleRef, PRICE_LIMITS_PORT);
    const targetMarginBps = query.targetMarginBps ?? (await prices?.defaultTargetMarginBps()) ?? 0;

    const term = termId
      ? terms.find((t) => t.termId === termId)
      : terms.findLast((t) => t.start <= asOf && t.end > asOf);
    const own = term && (await this.termUse(term, until));
    const forecast = own && term.end > asOf ? await this.forecast(term, own, asOf) : null;
    return {
      accountId,
      accountName: account.displayName,
      termId,
      asOf: asOf.toISOString(),
      actual: {
        purchaseCost: ifKnown(purchaseCost(entries)),
        landedCost: ifKnown(landedCost),
        recognizedExpense: formatNanoUsd(recognizedExpense),
        incrementalExpense: formatNanoUsd(incrementalExpense),
        attributedNetRevenue: formatNanoUsd(usage.revenue),
        promoUsage: formatNanoUsd(usage.promo),
        subscriptionUsageValue: formatNanoUsd(usage.subscription),
        grossProfit: formatNanoUsd(result.grossProfit),
        grossProfitBasis: 'FULL',
        grossMarginBps: stated(result.grossMarginBps),
        returnOnCostBps: isRecorded ? stated(result.returnOnCostBps) : null,
        pendingCostRecords: usage.pending,
        consumedTokens: tokens.toString(),
        ...certaintyOf(usage),
        costPerMillionTokens: ifKnown(perMillionUnits(recognizedExpense, tokens)),
        revenuePerMillionTokens: optional(perMillionUnits(usage.revenue, tokens)),
      },
      capacityComparison,
      targets: {
        breakEvenRevenue: ifKnown(landedCost),
        targetMarginBps,
        targetRevenue: landedCost < 0n ? null : ifKnown(targetRevenue(landedCost, targetMarginBps)),
      },
      utilization: own?.utilization ?? null,
      capacity: query.asOf ? null : await this.capacityNow(accountId),
      forecast,
      forecastUnavailable: forecast
        ? null
        : term && term.end > asOf && term.start <= asOf
          ? 'NOT_ENOUGH_DATA'
          : 'NO_CURRENT_TERM',
      planning: {
        allocatedCost: formatNanoUsd(usage.allocated),
        unallocatedAttempts: usage.unallocated,
      },
    };
  }

  private async usage(accountId: string, from: Date, to: Date): Promise<UsageTotals> {
    return sumUsage(await this.accountUsage.lines(this.prisma.client, [accountId], from, to));
  }

  private async capacityNow(accountId: string): Promise<SupplyAccountEconomicsDto['capacity']> {
    const view = (await this.capacity.availability([accountId]))?.get(accountId);
    if (!view) return null;
    const window = governingWindow(view);
    return {
      admits: view.admits,
      confidence: view.confidence,
      governing: window && capacityFigure(window),
    };
  }

  /** The term's allowance as its rate card states it, against MuxAI's own metering. */
  private async termUse(term: RecordedTerm, until: Date) {
    const [rate, usage] = await Promise.all([
      this.prisma.client.supplyCostRate.findFirst({
        where: { termId: term.termId, createdAt: { lt: until } },
        orderBy: { sequence: 'desc' },
      }),
      this.usage(term.accountId, term.start, earlier(term.end, until)),
    ]);
    if (!rate) return { usage, consumed: null, unit: null, allowance: 0n, utilization: null };
    const unit = rate.allowanceUnit as QuotaUnit;
    const { allowance } = rate;
    const consumed = consumedUnits(prepaidQuantities(usage), unit);
    const { usageSource, confidence } = certaintyOf(usage);
    return {
      usage,
      consumed,
      unit,
      allowance,
      utilization: {
        termId: term.termId,
        unit,
        allowance: allowance.toString(),
        consumed: consumed?.toString() ?? null,
        remaining:
          consumed === null ? null : (allowance > consumed ? allowance - consumed : 0n).toString(),
        utilizationBps: consumed === null ? null : toBps(ratioBps(consumed, allowance)),
        usageSource,
        confidence,
      },
    };
  }

  /** At the pace of the last days. `null` before a full day of the term has been observed. */
  private async forecast(
    term: RecordedTerm,
    own: Awaited<ReturnType<AccountEconomicsService['termUse']>>,
    asOf: Date,
  ): Promise<SupplyAccountEconomicsDto['forecast']> {
    const from = later(term.start, new Date(asOf.getTime() - TRAILING_DAYS * DAY_MS));
    if (asOf.getTime() - from.getTime() < DAY_MS) return null;
    const [recent, entries] = await Promise.all([
      this.usage(term.accountId, from, new Date(asOf.getTime() + 1)),
      this.prisma.client.supplyExpense.findMany({ where: { termId: term.termId } }),
    ]);
    const atEnd = (soFar: bigint, observed: bigint) =>
      soFar + projectForward(observed, { from, to: asOf }, term.end);
    const revenue = atEnd(own.usage.revenue, recent.revenue);
    const fees =
      atEnd(own.usage.fees, recent.fees) + recognizedIncrementalExpense(entries, term.end);
    const profit = revenue - totalLandedCost(entries) - fees;
    const units = own.unit && consumedUnits(prepaidQuantities(recent), own.unit);
    let unused: bigint | null = null;
    if (own.consumed !== null && units !== null) {
      const used = atEnd(own.consumed, units);
      unused = own.allowance > used ? own.allowance - used : 0n;
    }
    return {
      basis: 'TRAILING_DAILY_AVERAGE',
      termId: term.termId,
      termEndsAt: term.end.toISOString(),
      observedFrom: from.toISOString(),
      daysRemaining: wholeDays(asOf, term.end),
      averageDailyTokens: (
        dailyAverage(totalTokens(recent.quantities), from, asOf) ?? 0n
      ).toString(),
      estimatedUnusedUnits: unused?.toString() ?? null,
      estimatedUnusedBps: unused === null ? null : toBps(ratioBps(unused, own.allowance)),
      projectedRevenue: formatNanoUsd(revenue),
      projectedGrossProfit: formatNanoUsd(profit),
      grossProfitBasis: 'FULL',
      projectedGrossMarginBps:
        own.usage.pending + recent.pending > 0 ? null : toBps(ratioBps(profit, revenue)),
    };
  }
}

/** A started day counts. */
export const wholeDays = (from: Date, to: Date): number =>
  to <= from ? 0 : Math.ceil((to.getTime() - from.getTime()) / DAY_MS); // non-money: days
