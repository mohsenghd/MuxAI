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
  type PriceLimit,
  type PriceLimitsPort,
} from '../../billing/supply-ports.ts';
import { groupBy } from './group-by.ts';
import { SupplyDirectoryLookup } from './supply-directory.ts';
import { effectiveCostsOf } from './unit-costs.ts';

/** `providerId` is requested as an addition to the contract; without it routes cannot be named. */
type ProviderRoute = RouteCost & { providerId?: string };

@Injectable()
export class MarginBreachesService {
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
    return {
      checkedAt: now.toISOString(),
      breaches: await this.breachesOf(rates, query.modelId ? [query.modelId] : undefined),
    };
  }

  /**
   * After a rate version was published: announces the models it puts above their price. The version
   * is stored already, so a failure here never fails the publication; `list` shows the breach.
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
          this.breachesOf(versions.filter((row) => row.versionId === id)),
        ),
      );
      const known = new Set(before?.map((breach) => breach.modelId));
      for (const { modelId, costRateId } of after ?? []) {
        if (known.has(modelId)) continue;
        this.events.publish({
          type: 'supply.margin_breach',
          accountId,
          modelId,
          costRateId,
          occurredAt: this.clock.now().toISOString(),
        });
      }
    } catch (error) {
      this.logger.error(`version=${versionId} not checked: ${describeError(error)}`);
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

  private async breachesOf(
    rates: readonly SupplyCostRate[],
    modelIds?: string[],
  ): Promise<SupplyMarginBreachDto[]> {
    if (rates.length === 0) return [];
    const prices = optionalPort<PriceLimitsPort>(this.moduleRef, PRICE_LIMITS_PORT);
    if (!prices) return [];
    const limits = groupBy(await prices.limits(modelIds), (limit) => limit.modelId);
    const routes = await this.routesOf([...limits.keys()]);
    const accounts = new Map((await this.directory.accounts()).map((a) => [a.id, a]));
    const breaches: SupplyMarginBreachDto[] = [];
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
        const costs = effectiveCostsOf(rate);
        const broken = ofModel.filter(
          (limit) => !withinMarginGuard(costs, limit.maxLandedUnitCosts),
        );
        if (broken.length === 0) continue;
        breaches.push({
          accountId,
          accountName: account.displayName,
          modelId,
          agreementId: account.agreementId,
          supplierId: account.supplierId,
          costRateId: rate.id,
          routeIds: serving,
          prices: broken.map((limit) => brokenPrice(limit, costs)),
        });
      }
    }
    return breaches;
  }

  /** `null` = the gateway is not there. */
  private async routesOf(modelIds: string[]): Promise<Map<string, ProviderRoute[]> | null> {
    const port = optionalPort<RouteCostPort>(this.moduleRef, ROUTE_COST_PORT);
    if (!port) return null;
    return groupBy(await port.activeRouteCosts(modelIds), (route) => route.modelId);
  }
}

function routesThrough(
  account: SupplyAccountSummary,
  routes: readonly ProviderRoute[] | undefined,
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
): SupplyMarginBreachDto['prices'][number] {
  const { scope, workspaceId, targetMarginBps, discountBps, maxLandedUnitCosts } = limit;
  return {
    scope,
    workspaceId,
    targetMarginBps,
    discountBps,
    dimensions: (Object.keys(costs) as (keyof UnitPrices)[]).flatMap((dimension) => {
      const unitCost = costs[dimension] ?? 0n;
      const maximum = maxLandedUnitCosts[dimension] ?? 0n;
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
