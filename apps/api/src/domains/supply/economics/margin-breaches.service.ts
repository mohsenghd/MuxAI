// Sources that cost more than a price allows. Uses the comparison of the router's margin guard, so
// what is listed here is exactly what the router refuses.
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import {
  CLOCK,
  EVENT_BUS,
  formatNanoUsd,
  isCapacitySupplyType,
  ROUTE_COST_PORT,
  type Clock,
  type EventBus,
  type RouteCost,
  type RouteCostPort,
  type SupplyAccountSummary,
  type SupplyMarginBreachDto,
  type SupplyMarginBreachesDto,
  type SupplyMarginBreachQuery,
  type UnitPrices,
} from '@muxai/contracts';
import { withinMarginGuard } from '@muxai/gateway';
import { Prisma, type SupplyCostRate } from '@muxai/database';
import { describeError } from '../../../common/logging/redact.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { optionalPort } from '../../billing/gateway-ports.ts';
import {
  PRICE_LIMITS_PORT,
  type MarginWatchPort,
  type PriceLimit,
  type PriceLimitsPort,
} from '../../billing/supply-ports.ts';
import { groupBy } from './group-by.ts';
import { SupplyDirectoryLookup } from './supply-directory.ts';
import { effectiveCostsOf, overflowCostsOf } from './unit-costs.ts';

/** WARNING = still used by the router, but inside the warning margin of the settings. */
type Severity = 'BREACH' | 'WARNING';
type Finding = SupplyMarginBreachDto & { severity: Severity };

@Injectable()
export class MarginBreachesService implements MarginWatchPort {
  private readonly logger = new Logger('MarginBreaches');

  constructor(
    private readonly prisma: PrismaService,
    private readonly directory: SupplyDirectoryLookup,
    private readonly moduleRef: ModuleRef,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(EVENT_BUS) private readonly events: EventBus,
  ) {}

  async list(query: SupplyMarginBreachQuery): Promise<SupplyMarginBreachesDto> {
    const now = this.clock.now();
    const rates = await this.ratesAt(now, query.accountId ? [query.accountId] : null);
    const found = await this.findingsOf(rates, query.modelId ? [query.modelId] : undefined);
    const of = (wanted: Severity): SupplyMarginBreachDto[] =>
      found.flatMap(({ severity, ...breach }) => (severity === wanted ? [breach] : []));
    return { checkedAt: now.toISOString(), breaches: of('BREACH'), warnings: of('WARNING') };
  }

  /**
   * After a rate version was published: announces the models it puts above their price, or into the
   * warning margin, when they were better before. The version is stored already, so a failure here
   * never fails the publication; `list` shows the finding.
   */
  async announce(accountId: string, versionId: string, replacedVersionId: string | null) {
    try {
      const versions = await this.prisma.client.supplyCostRate.findMany({
        where: {
          versionId: { in: [versionId, ...(replacedVersionId ? [replacedVersionId] : [])] },
        },
      });
      const [before, after] = await Promise.all(
        [replacedVersionId, versionId].map((id) =>
          this.findingsOf(versions.filter((row) => row.versionId === id)),
        ),
      );
      this.publishNew(before ?? [], after ?? []);
    } catch (error) {
      this.logger.error(`version=${versionId} not checked: ${describeError(error)}`);
    }
  }

  async announceAfter<T>(
    change: () => Promise<T>,
    { modelIds, at }: { modelIds?: string[]; at?: Date | undefined } = {},
  ): Promise<T> {
    const find = async (): Promise<Finding[] | null> => {
      try {
        const when = at ?? this.clock.now();
        return await this.findingsOf(await this.ratesAt(when, null), modelIds, when);
      } catch (error) {
        this.logger.error(`margins not compared: ${describeError(error)}`);
        return null;
      }
    };
    const before = await find();
    const result = await change();
    const after = before && (await find());
    if (before && after) this.publishNew(before, after);
    return result;
  }

  /** What got worse for an account and model. A breach that became a warning is no news. */
  private publishNew(before: readonly Finding[], after: readonly Finding[]): void {
    const key = (finding: Finding, severity: Severity) =>
      `${severity}:${finding.accountId}:${finding.modelId}`;
    const known = new Set(before.map((finding) => key(finding, finding.severity)));
    for (const finding of after) {
      const { accountId, modelId, costRateId, severity } = finding;
      if (known.has(key(finding, 'BREACH')) || known.has(key(finding, severity))) continue;
      this.events.publish({
        type: 'supply.margin_breach',
        accountId,
        modelId,
        costRateId,
        ...(severity === 'WARNING' ? { severity } : {}), // absent = BREACH
        occurredAt: this.clock.now().toISOString(),
      });
    }
  }

  /** All rows of the version in force of each account. */
  private ratesAt(at: Date, accountIds: string[] | null): Promise<SupplyCostRate[]> {
    const only = accountIds ? Prisma.sql`AND account_id = ANY(${accountIds})` : Prisma.empty;
    return this.prisma.client.$queryRaw<{ versionId: string }[]>`
        SELECT DISTINCT ON (account_id) version_id AS "versionId"
        FROM supply_cost_rates WHERE valid_from <= ${at} ${only}
        ORDER BY account_id, valid_from DESC, sequence DESC`.then((rows) =>
      this.prisma.client.supplyCostRate.findMany({
        where: { versionId: { in: rows.map((row) => row.versionId) } },
        orderBy: [{ accountId: 'asc' }, { sequence: 'asc' }],
      }),
    );
  }

  /** At most one finding per account and model: a breach hides the warnings of other lists. */
  private async findingsOf(
    rates: readonly SupplyCostRate[],
    modelIds?: string[],
    at?: Date,
  ): Promise<Finding[]> {
    if (rates.length === 0) return [];
    const priceLimits = optionalPort<PriceLimitsPort>(this.moduleRef, PRICE_LIMITS_PORT);
    if (!priceLimits) return [];
    const limits = groupBy(await priceLimits.limits(modelIds, at), (limit) => limit.modelId);
    const routes = await this.routesOf([...limits.keys()]);
    const accounts = new Map((await this.directory.accounts()).map((a) => [a.id, a]));
    const overflowing = await this.directory.mayOverflow(
      [...new Set(rates.map((rate) => rate.accountId))].flatMap((id) => accounts.get(id) ?? []),
    );
    const findings: Finding[] = [];
    for (const [accountId, card] of groupBy(rates, (rate) => rate.accountId)) {
      const account = accounts.get(accountId);
      if (!account || account.archivedAt !== null || !isCapacitySupplyType(account.supplyType))
        continue;
      const fallback = card.find((rate) => rate.modelId === null);
      for (const [modelId, ofModel] of limits) {
        const rate = card.find((row) => row.modelId === modelId) ?? fallback;
        const serving = routesThrough(account, routes?.get(modelId), routes === null);
        // A model the account's provider has no route for is not sold from this account.
        if (!rate || serving === 'none') continue;
        const beyond = overflowing.has(accountId) ? overflowCostsOf(rate) : null;
        const costs = effectiveCostsOf(rate, beyond);
        const above = (bound: (limit: PriceLimit) => UnitPrices | undefined) =>
          ofModel.flatMap((limit) => {
            const maximum = bound(limit);
            return maximum && !withinMarginGuard(costs, maximum)
              ? [brokenPrice(limit, costs, maximum)]
              : [];
          });
        let severity: Severity = 'BREACH';
        let prices = above((limit) => limit.maxLandedUnitCosts);
        if (prices.length === 0) {
          severity = 'WARNING';
          prices = above((limit) => limit.warningUnitCosts);
        }
        if (prices.length === 0) continue;
        findings.push({
          severity,
          accountId,
          accountName: account.displayName,
          modelId,
          agreementId: account.agreementId,
          supplierId: account.supplierId,
          costRateId: rate.id,
          routeIds: serving,
          prices,
          ...(beyond ? { overflowRate: true as const } : {}),
        });
      }
    }
    return findings;
  }

  /** `null` = the gateway is not there. */
  private async routesOf(modelIds: string[]): Promise<Map<string, RouteCost[]> | null> {
    const port = optionalPort<RouteCostPort>(this.moduleRef, ROUTE_COST_PORT);
    if (!port) return null;
    return groupBy(await port.activeRouteCosts(modelIds), (route) => route.modelId);
  }
}

function routesThrough(
  account: SupplyAccountSummary,
  routes: readonly RouteCost[] | undefined,
  unknown: boolean,
): string[] | null | 'none' {
  if (unknown) return null;
  // Capacity routes have no cost of their own; a route with one is metered.
  const candidates = (routes ?? []).filter((route) => route.landedUnitCosts === null);
  if (candidates.length === 0) return 'none';
  if (candidates.some((route) => route.providerId === undefined)) return null;
  const own = candidates.filter((route) => route.providerId === account.providerId);
  return own.length === 0 ? 'none' : own.map((route) => route.routeId);
}

function brokenPrice(
  limit: PriceLimit,
  costs: UnitPrices,
  maxUnitCosts: UnitPrices,
): SupplyMarginBreachDto['prices'][number] {
  const { scope, workspaceId, targetMarginBps, discountBps } = limit;
  return {
    scope,
    workspaceId,
    targetMarginBps,
    discountBps,
    dimensions: (Object.keys(costs) as (keyof UnitPrices)[]).flatMap((dimension) => {
      const unitCost = costs[dimension] ?? 0n;
      const maximum = maxUnitCosts[dimension] ?? 0n;
      if (unitCost <= maximum) return [];
      return [
        {
          dimension,
          unitCost: formatNanoUsd(unitCost),
          maximumUnitCost: formatNanoUsd(maximum),
        },
      ];
    }),
  };
}
