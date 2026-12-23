// Minimum price for the target margin, checked when a price, margin or discount is published.
// The router enforces the same rule per request, because supplier costs change later.
import { Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import {
  AppError,
  formatNanoUsd,
  ROUTE_COST_PORT,
  type RouteCostPort,
  type UnitPrices,
} from '@muxai/contracts';
import { discountedPrices, divCeil, minimumSellingPrice } from '@muxai/billing';
import { BillingSettingsService } from '../settings.service.ts';
import { optionalPort } from '../gateway-ports.ts';

export interface PriceCheck {
  modelId: string;
  prices: UnitPrices;
  /** `null` = the global default. */
  targetMarginBps: number | null;
  /** Largest volume discount that can apply to these prices. */
  discountBps: number;
}

export interface PriceViolation {
  modelId: string;
  routeId: string;
  dimension: string;
  price: string;
  /** Lowest list price that meets the target on this route. */
  minimum: string;
}

@Injectable()
export class MinimumPriceGuard {
  private readonly logger = new Logger('MinimumPriceGuard');

  constructor(
    private readonly moduleRef: ModuleRef,
    private readonly settings: BillingSettingsService,
  ) {}

  async violations(checks: PriceCheck[]): Promise<PriceViolation[]> {
    if (checks.length === 0) return [];
    const port = optionalPort<RouteCostPort>(this.moduleRef, ROUTE_COST_PORT);
    if (!port) {
      this.logger.warn('no RouteCostPort: the minimum price was not checked at publication');
      return [];
    }
    const [routes, settings] = await Promise.all([
      port.activeRouteCosts([...new Set(checks.map((check) => check.modelId))]),
      this.settings.get(),
    ]);
    return checks.flatMap((check) => {
      const target = check.targetMarginBps ?? settings.defaultTargetMarginBps;
      const net = discountedPrices(check.prices, check.discountBps);
      return routes
        .filter((route) => route.modelId === check.modelId && route.landedUnitCosts !== null)
        .flatMap((route) =>
          (Object.keys(net) as (keyof UnitPrices)[]).flatMap((dimension) => {
            const price = net[dimension];
            const landed = route.landedUnitCosts?.[dimension];
            if (price === undefined || landed === undefined) return [];
            const minimum = minimumSellingPrice(landed, target);
            if (price >= minimum) return [];
            const listed = divCeil(minimum * 10_000n, BigInt(10_000 - check.discountBps));
            return [
              {
                modelId: check.modelId,
                routeId: route.routeId,
                dimension,
                price: formatNanoUsd(check.prices[dimension] ?? 0n),
                minimum: formatNanoUsd(listed),
              },
            ];
          }),
        );
    });
  }

  /** Refuses unless the operator overrides. Returns what was overridden, for the audit trail. */
  async enforce(checks: PriceCheck[], override: boolean): Promise<PriceViolation[]> {
    const violations = await this.violations(checks);
    if (violations.length > 0 && !override) {
      throw AppError.conflict(
        'PRICE_BELOW_MINIMUM',
        'The price is below the minimum for the target margin',
        { violations: violations.slice(0, 50) },
      );
    }
    return violations;
  }
}
