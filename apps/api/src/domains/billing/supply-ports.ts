// What billing and supply economics ask of each other. Neither imports the other's services, and
// each looks the other up on use, so either works without the other.
import type { FinancialReportDto, NanoUsd, UnitPrices } from '@muxai/contracts';

/** Provided by billing. */
export const PRICE_LIMITS_PORT = Symbol.for('muxai.billing.PriceLimitsPort');
/** Provided by supply economics. */
export const SUPPLY_FINANCIALS_PORT = Symbol.for('muxai.supply.SupplyFinancialsPort');

/** Provided by supply economics: tells operators which supply sources a price change made too dear. */
export const MARGIN_WATCH_PORT = Symbol.for('muxai.supply.MarginWatchPort');

/** One price in force, with what a source may cost to be used for it. */
export interface PriceLimit {
  modelId: string;
  scope: 'PUBLIC' | 'RESELLER' | 'WORKSPACE';
  workspaceId: string | null;
  targetMarginBps: number;
  /** Largest volume discount that can apply; already taken off `maxLandedUnitCosts`. */
  discountBps: number;
  maxLandedUnitCosts: UnitPrices;
  /** The same at the target plus the warning margin of the settings. Absent = no warnings. */
  warningUnitCosts?: UnitPrices;
}

export interface PriceLimitsPort {
  defaultTargetMarginBps(): Promise<number>;
  /** Every list that has a price for the models. Omitted: every priced model, and now. */
  limits(modelIds?: string[], at?: Date): Promise<PriceLimit[]>;
}

export interface MarginWatchPort {
  /**
   * Runs a change of prices, discounts or margin settings, then announces the sources that are in
   * breach or in the warning margin after it and were better before. `modelIds` and `at` (when the
   * change takes effect) narrow the comparison. A failing comparison never fails the change.
   */
  announceAfter<T>(
    change: () => Promise<T>,
    scope?: { modelIds?: string[]; at?: Date | undefined },
  ): Promise<T>;
}

export interface SupplyFixedCost {
  fixed: NanoUsd;
  invoicedFees: NanoUsd;
  accounts: NonNullable<FinancialReportDto['supply']>['accounts'];
}
export interface SupplyFinancialsPort {
  /** Cost of fixed-price supply recognized in [from, to), outside the requests. */
  costBetween(from: Date, to: Date): Promise<SupplyFixedCost>;
}
