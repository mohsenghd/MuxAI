// Advice on renewals and purchases. It reads and computes; nothing here buys or renews anything.
import { Inject, Injectable, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import {
  CLOCK,
  formatNanoUsd,
  isCapacitySupplyType,
  ROUTABLE_ACCOUNT_STATES,
  ROUTE_COST_PORT,
  SUPPLY_RELIABILITY_PORT,
  type Clock,
  type QuotaUnit,
  type RouteCost,
  type RouteCostPort,
  type SupplyAccountSummary,
  type SupplyProcurementGroupDto,
  type SupplyProcurementPlanDto,
  type SourceReliability,
  type SupplyProcurementPlanQuery,
  type SupplyReliabilityPort,
} from '@muxai/contracts';
import {
  allowanceWithin,
  consumedUnits,
  dailyAverage,
  divFloor,
  projectForward,
  purchaseNeed,
  ratioBps,
  supplierCostOf,
  unpricedDimensions,
} from '@muxai/billing';
import type { SupplyCostRate } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { optionalPort } from '../../billing/gateway-ports.ts';
import { wholeDays } from './account-economics.service.ts';
import {
  AccountUsageService,
  prepaidQuantities,
  sumUsage,
  type UsageLine,
} from './account-usage.service.ts';
import { ExpenseBook, type RecordedTerm } from './expense-book.ts';
import {
  addFigures,
  NO_FIGURES,
  SupplyFiguresService,
  toBps,
  toResult,
  type AccountPeriod,
  type Figures,
} from './figures.ts';
import { groupBy } from './group-by.ts';
import { agreementProblem } from './in-service.ts';
import { SupplyDirectoryLookup } from './supply-directory.ts';

const DAY_MS = 86_400_000;
const OBSERVED_DAYS = 30;
const YEAR_DAYS = 365;
const FULL_BPS = 10_000n;

const plusDays = (date: Date, days: number) => new Date(date.getTime() + days * DAY_MS);

interface Capacity {
  account: SupplyAccountSummary;
  terms: RecordedTerm[];
  /** A row of the newest rate card: its allowance and target apply to the whole account. */
  rate: SupplyCostRate | null;
  /** End of the last paid term. */
  paidUntil: Date | null;
  /** Used up, not renewed. */
  bundle: boolean;
}

/** Allowance a term is expected to give, at the target utilization of the rate card. */
const usable = (rate: SupplyCostRate): bigint =>
  divFloor(rate.allowance * BigInt(rate.targetUtilizationBps), FULL_BPS);

/** Sum of the units; `null` when usage does not show them. */
function unitsOf(lines: readonly UsageLine[], unit: QuotaUnit): bigint | null {
  return consumedUnits(sumUsage(lines).quantities, unit);
}

const merge = (periods: readonly AccountPeriod[]): Figures =>
  periods.reduce<Figures>((sum, period) => addFigures(sum, period.figures), NO_FIGURES);

@Injectable()
export class ProcurementPlanService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly book: ExpenseBook,
    private readonly directory: SupplyDirectoryLookup,
    private readonly usage: AccountUsageService,
    private readonly figures: SupplyFiguresService,
    private readonly moduleRef: ModuleRef,
    @Inject(CLOCK) private readonly clock: Clock,
    @Optional()
    @Inject(SUPPLY_RELIABILITY_PORT)
    private readonly reliability?: SupplyReliabilityPort,
  ) {}

  async plan(query: SupplyProcurementPlanQuery): Promise<SupplyProcurementPlanDto> {
    const now = this.clock.now();
    const horizon = plusDays(now, query.horizonDays);
    const accounts = (await this.directory.accounts()).filter(
      (account) => account.archivedAt === null && isCapacitySupplyType(account.supplyType),
    );
    const until = new Date(now.getTime() + 1);
    const [bundles, terms, rates, history, observed, reliability] = await Promise.all([
      this.directory.bundles(accounts),
      this.book.terms(this.prisma.client, null),
      this.newestRates(),
      this.figures.between(new Date(0), until),
      this.figures.between(plusDays(now, -OBSERVED_DAYS), until),
      this.reliability?.reliability({
        accountIds: accounts.map((account) => account.id),
        from: plusDays(now, -OBSERVED_DAYS),
        to: now,
      }) ?? null,
    ]);
    const capacities = accounts.map((account): Capacity => {
      const own = terms.filter((term) => term.accountId === account.id);
      const ends = [...own.map((term) => term.end)];
      if (account.termEndsAt) ends.push(new Date(account.termEndsAt));
      ends.sort((a, b) => a.getTime() - b.getTime());
      return {
        account,
        terms: own,
        rate: rates.get(account.id) ?? null,
        paidUntil: ends.at(-1) ?? null,
        bundle: bundles.has(account.id),
      };
    });
    const groups = groupBy(capacities, ({ account, rate, bundle }) =>
      JSON.stringify([account.supplierId, account.planId, rate?.allowanceUnit ?? null, bundle]),
    );
    return {
      asOf: now.toISOString(),
      horizonDays: query.horizonDays,
      advisory: true,
      renewals: renewals(capacities, now, horizon),
      groups: await Promise.all(
        [...groups.values()].map((members) => {
          const ids = new Set(members.map(({ account }) => account.id));
          const ofGroup = (period: AccountPeriod) =>
            period.accountId !== null && ids.has(period.accountId);
          return this.group(members, {
            query,
            now,
            horizon,
            history: history.filter(ofGroup),
            observed: observed.filter(ofGroup),
            reliability,
          });
        }),
      ),
    };
  }

  private async group(
    members: Capacity[],
    at: {
      query: SupplyProcurementPlanQuery;
      now: Date;
      horizon: Date;
      history: AccountPeriod[];
      observed: AccountPeriod[];
      reliability: Map<string, SourceReliability> | null;
    },
  ): Promise<SupplyProcurementGroupDto> {
    const { query, now, horizon } = at;
    const [{ account: first, rate: anyRate, bundle }] = members as [Capacity];
    const unit = (anyRate?.allowanceUnit ?? null) as QuotaUnit | null;
    const lines = at.observed.flatMap((period) => period.usage);

    const started = members
      .flatMap(({ terms }) => terms.map((term) => term.start))
      .reduce<Date | null>((a, b) => (a && a < b ? a : b), null);
    const observedFrom =
      started && started < now
        ? new Date(Math.max(started.getTime(), plusDays(now, -OBSERVED_DAYS).getTime())) // non-money: dates
        : null;
    const enough = observedFrom !== null && now.getTime() - observedFrom.getTime() >= DAY_MS;
    const units = unit && unitsOf(lines, unit);
    const season = units === null ? null : await this.season(members, unit, at);

    const agreements = new Map(
      await Promise.all(
        [...new Set(members.map(({ account }) => account.agreementId))].map(
          async (id) =>
            [id, agreementProblem(await this.directory.agreement(id), now) === null] as const,
        ),
      ),
    );
    const authorized = members.filter(
      ({ account, paidUntil }) =>
        agreements.get(account.agreementId) === true &&
        (ROUTABLE_ACCOUNT_STATES as readonly string[]).includes(account.state) &&
        paidUntil !== null &&
        paidUntil > now,
    );

    let need: ReturnType<typeof purchaseNeed> | null = null;
    let demand: bigint | null = null;
    let available: bigint | null = null;
    const reference = referenceOf(members);
    // All of a bundle can be used at once; a subscription brings its allowance over its term.
    const unitsPerSubscription =
      reference &&
      (bundle
        ? usable(reference.rate)
        : allowanceWithin(
            usable(reference.rate),
            {
              start: now,
              end: new Date(
                now.getTime() + reference.term.end.getTime() - reference.term.start.getTime(),
              ),
            },
            now,
            horizon,
          ));
    if (enough && units !== null) {
      demand = projectForward(units, { from: observedFrom, to: now }, horizon);
      if (season !== null) demand = divFloor(demand * season, FULL_BPS);
      available = 0n;
      for (const capacity of authorized) available += await this.available(capacity, now, horizon);
      need = purchaseNeed({
        demandUnits: demand,
        reserveBps: query.reserveBps,
        availableUnits: available,
        unitsPerSubscription,
      });
    }
    const quantity = need?.quantity ?? null;
    const cost = reference?.term.landedCost ?? null;
    const history = toResult(merge(at.history));
    const text = (value: bigint | null | undefined) => value?.toString() ?? null;
    return {
      supplierId: first.supplierId,
      supplierName: first.supplierName,
      planId: first.planId,
      planName: first.planName,
      accountIds: members.map(({ account }) => account.id),
      ...(bundle ? { bundle } : {}),
      unit,
      history: {
        recognizedExpense: history.recognizedExpense,
        incrementalExpense: history.incrementalExpense,
        attributedNetRevenue: history.attributedNetRevenue,
        grossProfit: history.grossProfit,
        grossProfitBasis: history.grossProfitBasis,
        grossMarginBps: history.grossMarginBps,
        pendingCostRecords: history.pendingCostRecords,
      },
      forecast: {
        averageDailyUnits:
          enough && units !== null ? text(dailyAverage(units, observedFrom, now)) : null,
        demandUnits: text(demand),
        availableUnits: text(available),
        requiredUnits: text(need?.requiredUnits),
        shortageUnits: text(need?.shortageUnits),
        unusedUnits:
          available === null || demand === null
            ? null
            : text(available > demand ? available - demand : 0n),
      },
      recommendation: {
        quantity: quantity === null ? null : Number(quantity), // non-money: subscriptions
        expectedCost: quantity === null || cost === null ? null : formatNanoUsd(quantity * cost),
        unavailable:
          unit === null || (need !== null && quantity === null)
            ? 'NO_RATE_CARD'
            : units === null
              ? 'UNIT_NOT_MEASURABLE'
              : enough
                ? null
                : 'NOT_ENOUGH_DATA',
        inputs: {
          observedFrom: observedFrom?.toISOString() ?? null,
          observedDays: observedFrom ? wholeDays(observedFrom, now) : 0,
          observedUnits: text(units),
          horizonDays: query.horizonDays,
          reserveBps: query.reserveBps,
          authorizedAccounts: authorized.length,
          expiringAccounts: authorized.filter(
            ({ paidUntil }) => paidUntil !== null && paidUntil <= horizon,
          ).length,
          unitsPerSubscription: text(unitsPerSubscription),
          costPerSubscription: cost === null ? null : formatNanoUsd(cost),
          seasonality: {
            status: season === null ? 'NOT_ENOUGH_DATA' : 'APPLIED',
            factorBps: toBps(season),
          },
          reliability: reliabilityOf(members, at.reliability),
        },
      },
      comparison: {
        from: plusDays(now, -OBSERVED_DAYS).toISOString(),
        to: now.toISOString(),
        ...(await this.comparison(at.observed, lines)),
      },
    };
  }

  /** Expected usable units of the paid terms inside the horizon. */
  private async available(capacity: Capacity, now: Date, horizon: Date): Promise<bigint> {
    const { account, terms, rate, bundle } = capacity;
    if (!rate) return 0n;
    let units = 0n;
    for (const term of terms) {
      if (term.end <= now || term.start >= horizon) continue;
      if (term.start > now) {
        units += bundle ? usable(rate) : allowanceWithin(usable(rate), term, now, horizon);
        continue;
      }
      // Of the running term, what it has left, spread evenly over its remaining days.
      const lines = await this.usage.lines(
        this.prisma.client,
        [account.id],
        term.start,
        new Date(now.getTime() + 1),
      );
      const used = consumedUnits(
        prepaidQuantities(sumUsage(lines)),
        rate.allowanceUnit as QuotaUnit,
      );
      const left = usable(rate) - (used ?? 0n);
      if (left <= 0n) continue;
      units += bundle ? left : allowanceWithin(left, { start: now, end: term.end }, now, horizon);
    }
    return units;
  }

  /**
   * Demand of the coming days a year ago, relative to the days before them. `null` unless both
   * periods had usage: one year of history is the least that can show a season.
   */
  private async season(
    members: Capacity[],
    unit: QuotaUnit | null,
    { now, query }: { now: Date; query: SupplyProcurementPlanQuery },
  ): Promise<bigint | null> {
    if (!unit) return null;
    const then = plusDays(now, -YEAR_DAYS);
    const between = async (from: Date, to: Date) =>
      unitsOf(
        await this.usage.lines(
          this.prisma.client,
          members.map(({ account }) => account.id),
          from,
          to,
        ),
        unit,
      ) ?? 0n;
    const [before, after] = await Promise.all([
      between(plusDays(then, -OBSERVED_DAYS), then),
      between(then, plusDays(then, query.horizonDays)),
    ]);
    if (before === 0n || after === 0n) return null;
    return ratioBps(after * BigInt(OBSERVED_DAYS), before * BigInt(query.horizonDays));
  }

  private async comparison(
    periods: AccountPeriod[],
    lines: UsageLine[],
  ): Promise<
    Pick<
      SupplyProcurementGroupDto['comparison'],
      'subscriptionCost' | 'meteredCost' | 'modelsWithoutMeteredCost'
    >
  > {
    const { recognized, incremental } = merge(periods);
    const byModel = groupBy(lines, (line) => line.modelId);
    const port = optionalPort<RouteCostPort>(this.moduleRef, ROUTE_COST_PORT);
    const routes: RouteCost[] =
      port && byModel.size > 0 ? await port.activeRouteCosts([...byModel.keys()]) : [];
    const missing: string[] = [];
    let metered = 0n;
    for (const [modelId, ofModel] of byModel) {
      const { quantities } = sumUsage(ofModel);
      const costs = routes.flatMap(({ modelId: id, landedUnitCosts }) =>
        id === modelId &&
        landedUnitCosts !== null &&
        unpricedDimensions(quantities, landedUnitCosts).length === 0
          ? [supplierCostOf(quantities, landedUnitCosts)]
          : [],
      );
      const [cheapest] = costs.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      if (cheapest === undefined) missing.push(modelId);
      else metered += cheapest;
    }
    return {
      subscriptionCost: formatNanoUsd(recognized + incremental),
      meteredCost: byModel.size === 0 || missing.length > 0 ? null : formatNanoUsd(metered),
      modelsWithoutMeteredCost: missing,
    };
  }

  private async newestRates(): Promise<Map<string, SupplyCostRate>> {
    const rows = await this.prisma.client.supplyCostRate.findMany({
      where: { validFrom: { lte: this.clock.now() } },
      distinct: ['accountId'],
      orderBy: [{ accountId: 'asc' }, { validFrom: 'desc' }, { sequence: 'desc' }],
    });
    return new Map(rows.map((row) => [row.accountId, row]));
  }
}

/** Shown next to the recommendation. No rule turns an error rate into a number of subscriptions. */
function reliabilityOf(
  members: readonly Capacity[],
  measured: Map<string, SourceReliability> | null,
): SupplyProcurementGroupDto['recommendation']['inputs']['reliability'] {
  if (!measured) return { status: 'NOT_AVAILABLE', accounts: [] };
  const accounts = members.flatMap(({ account: { id: accountId } }) => {
    const found = measured.get(accountId);
    return found ? [{ accountId, ...found }] : [];
  });
  return { status: accounts.length > 0 ? 'INFORMATION' : 'NOT_ENOUGH_DATA', accounts };
}

/** The newest term with a rate card: what one more subscription costs and brings. */
function referenceOf(members: Capacity[]): { term: RecordedTerm; rate: SupplyCostRate } | null {
  let newest: { term: RecordedTerm; rate: SupplyCostRate } | null = null;
  for (const { terms, rate } of members) {
    const term = terms.at(-1);
    if (term && rate && (!newest || term.start > newest.term.start)) newest = { term, rate };
  }
  return newest;
}

function renewals(
  capacities: Capacity[],
  now: Date,
  horizon: Date,
): SupplyProcurementPlanDto['renewals'] {
  let requiredBudget = 0n;
  let unknownCosts = 0;
  const items = capacities
    .filter(({ bundle }) => !bundle)
    .flatMap(({ account, terms, paidUntil }) => {
      const last = terms.at(-1);
      const termId = last?.termId ?? account.currentTermId;
      if (!paidUntil || paidUntil <= now || paidUntil > horizon || !termId) return [];
      if (last) requiredBudget += last.landedCost;
      else unknownCosts += 1;
      return [
        {
          accountId: account.id,
          accountName: account.displayName,
          termId,
          endsAt: paidUntil.toISOString(),
          daysRemaining: wholeDays(now, paidUntil),
          expectedCost: last ? formatNanoUsd(last.landedCost) : null,
        },
      ];
    })
    .sort((a, b) => (a.endsAt < b.endsAt ? -1 : a.endsAt > b.endsAt ? 1 : 0));
  return { items, requiredBudget: formatNanoUsd(requiredBudget), unknownCosts };
}
