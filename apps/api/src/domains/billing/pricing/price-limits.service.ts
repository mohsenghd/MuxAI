import { Injectable } from '@nestjs/common';
import { discountedPrices, maxLandedUnitCosts } from '@muxai/billing';
import { BillingSettingsService } from '../settings.service.ts';
import type { PriceLimit, PriceLimitsPort } from '../supply-ports.ts';
import { PricingService, toUnitPrices } from './pricing.service.ts';
import { VolumeDiscountsService } from './volume-discounts.service.ts';

@Injectable()
export class PriceLimitsService implements PriceLimitsPort {
  constructor(
    private readonly pricing: PricingService,
    private readonly discounts: VolumeDiscountsService,
    private readonly settings: BillingSettingsService,
  ) {}

  async defaultTargetMarginBps(): Promise<number> {
    return (await this.settings.get()).defaultTargetMarginBps;
  }

  /** The limits the router gets with an authorization, at the largest discount a list can give. */
  async limits(modelIds?: string[], at?: Date): Promise<PriceLimit[]> {
    const rows = await this.pricing.everyCurrentPrice(modelIds, at);
    const { defaultTargetMarginBps: fallback, marginWarningBps } = await this.settings.get();
    const publicTarget = new Map(
      rows
        .filter((row) => row.priceVersion.scope === 'PUBLIC')
        .map((row) => [row.modelId, row.targetMarginBps]),
    );
    const discounts = new Map<string | null, number>();
    const limits: PriceLimit[] = [];
    for (const row of rows) {
      const { scope, scopeWorkspaceId: workspaceId } = row.priceVersion;
      const discounted = scope === 'WORKSPACE' ? workspaceId : null;
      const discountBps =
        discounts.get(discounted) ?? (await this.discounts.largestFor(discounted));
      discounts.set(discounted, discountBps);
      const targetMarginBps = row.targetMarginBps ?? publicTarget.get(row.modelId) ?? fallback;
      const prices = discountedPrices(toUnitPrices(row), discountBps);
      const raised = targetMarginBps + marginWarningBps;
      const warningBps = raised > 9_999 ? 9_999 : raised;
      limits.push({
        modelId: row.modelId,
        scope,
        workspaceId,
        targetMarginBps,
        discountBps,
        maxLandedUnitCosts: maxLandedUnitCosts(prices, targetMarginBps),
        ...(marginWarningBps > 0
          ? {
              warningUnitCosts: maxLandedUnitCosts(prices, warningBps),
            }
          : {}),
      });
    }
    return limits;
  }
}
